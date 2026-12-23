"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { splitAnalyzeLine } from "@/lib/api";

/**
 * 音声認識（Web Speech API）のフック
 * 担当：音声処理
 *
 * - Chromeのマイクで日本語をリアルタイムに文字起こしする
 * - 確定した文をためておき、話の切れ目（数秒の間）か、文が数個たまったら onChunk に渡す
 * - それでも送られないまま chunkMs たったら、念のため送る
 * - 録音を始めて最初の1文だけは、待たずにすぐ送る（最初の付箋を早く出すため）
 * - Chromeは無音が続くと勝手に止まるので、録音中なら自動で再開する
 * - 勝手に止まったときや停止したときに、確定していない途中の文も取りこぼさずに残す
 *
 * TODO(音声処理担当): MediaRecorder での録音、区切り方の改善（文の数・無音で区切る など）
 */

// TypeScriptに型がないので、使う部分だけ自分で定義
type RecognitionResult = { isFinal: boolean; 0: { transcript: string } };
type RecognitionEvent = { resultIndex: number; results: ArrayLike<RecognitionResult> };
type Recognition = {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((e: RecognitionEvent) => void) | null;
  onstart: (() => void) | null;
  onaudiostart: (() => void) | null;
  onspeechstart: (() => void) | null;
  onspeechend: (() => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(track?: MediaStreamTrack): void;
  stop(): void;
  abort(): void;
};
type RecognitionCtor = new () => Recognition;

function getRecognitionCtor(): RecognitionCtor | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    SpeechRecognition?: RecognitionCtor;
    webkitSpeechRecognition?: RecognitionCtor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

const noopSubscribe = () => () => {};

const PAUSE_MS = 2500; // これだけ新しい文が来なければ「話の切れ目」として送る
const MAX_SENTENCES = 4; // これだけ文がたまったら、間を待たずに送る
const MIN_SENTENCE_CHARS = 5; // これ以下の短い切れ端（「その結果」「また」など）は、話が続けば次の文とまとめる
const END_MARK = /[。！？!?]$/;
/**
 * Chromeは句読点を付けず、話の間を空白にして返す。
 * 日本語どうしの間の空白と、句読点のあとで文に分ける。英単語のまわりの空白（「Web Speech API を」）では分けない。
 */
const SENTENCE_BREAK = /(?<=[^\x00-\x7F])[\s　]+(?=[^\x00-\x7F])|(?<=[。！？!?])(?![。！？!?])/;
const NETWORK_RETRY_DELAYS = [1000, 2000, 4000];

/**
 * 短い切れ端をつなげるときの区切り。
 * 日本語どうしの境目は区切りなしでつなげ、英単語がからむ境目だけ空白を残す。
 */
function joinFragment(head: string, piece: string): string {
  if (!head) return piece;
  const needsSpace = /[\x00-\x7F]$/.test(head) || /^[\x00-\x7F]/.test(piece);
  return needsSpace ? `${head} ${piece}` : `${head}${piece}`;
}

function detachRecognition(rec: Recognition) {
  rec.onstart = null;
  rec.onaudiostart = null;
  rec.onspeechstart = null;
  rec.onspeechend = null;
  rec.onresult = null;
  rec.onerror = null;
  rec.onend = null;
}

type Options = {
  chunkMs?: number; // 切れ目が来なくても、最長この時間で送る
  onChunk: (text: string, sentences: string[]) => void; // 区切った文（つなげたもの・文ごと）を受け取る
  onLine?: (text: string) => void; // 確定した文を1つずつ受け取る（画面の文字起こし欄用）
  onFinish?: () => void;
};

export function useSpeech({ chunkMs = 10_000, onChunk, onLine, onFinish }: Options) {
  const supported = useSyncExternalStore(
    noopSubscribe,
    () => getRecognitionCtor() !== null,
    () => true,
  );
  const [listening, setListening] = useState(false);
  const [interim, setInterim] = useState(""); // 話している途中の文
  const [lines, setLines] = useState<string[]>([]); // 確定した文
  const [error, setError] = useState<string | null>(null);
  const [queued, setQueued] = useState(0); // 確定したが、まだ送っていない文の数（「作成中」の表示に使う）
  /** どこまで動いているか（うまく文字起こしされないときの切り分け用） */
  const [status, setStatus] = useState<"idle" | "starting" | "started" | "audio" | "speech" | "retrying">("idle");

  const recRef = useRef<Recognition | null>(null);
  const wantListeningRef = useRef(false);
  const bufferRef = useRef("");
  const bufferLinesRef = useRef<string[]>([]);
  const sentAnyRef = useRef(false); // この録音で、もう1度でも送ったか
  const interimRef = useRef(""); // まだ確定していない途中の文（止まったときに拾う）
  const headRef = useRef(""); // 次の文の頭につなぐ短い切れ端（話が途切れたら、それだけで1文にする）
  const speakingRef = useRef(false);
  const pauseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const usesTrackRef = useRef<boolean | null>(null); // 処理した音を渡せたか（null=まだ試していない）
  const onChunkRef = useRef(onChunk);
  const onLineRef = useRef(onLine);
  const onFinishRef = useRef(onFinish);
  useEffect(() => {
    onChunkRef.current = onChunk;
    onLineRef.current = onLine;
    onFinishRef.current = onFinish;
  }, [onChunk, onLine, onFinish]);

  /** たまっている文を送る（短い切れ端は残したまま） */
  const send = useCallback(() => {
    if (pauseTimerRef.current) clearTimeout(pauseTimerRef.current);
    pauseTimerRef.current = null;
    const text = bufferRef.current.trim();
    const sentences = bufferLinesRef.current;
    bufferRef.current = "";
    bufferLinesRef.current = [];
    setQueued(0);
    if (!text) return;
    sentAnyRef.current = true;
    onChunkRef.current(text, sentences);
  }, []);

  /** 1文として記録して、送る分にためる */
  const addSentence = useCallback((sentence: string) => {
    for (const text of splitAnalyzeLine(sentence)) {
      bufferRef.current += END_MARK.test(text) ? text : `${text}。`;
      bufferLinesRef.current.push(text);
      setQueued(bufferLinesRef.current.length);
      setLines((prev) => [...prev, text]);
      onLineRef.current?.(text);
      // 最初の1文はすぐ送り、そのあとは数文ずつまとめて送る
      if (!sentAnyRef.current || bufferLinesRef.current.length >= MAX_SENTENCES) send();
    }
  }, [send]);

  /** 話が途切れた・止めたときに呼ぶ。残っている短い切れ端も1文にして、すぐに送る */
  const flush = useCallback(() => {
    const head = headRef.current.replace(/、$/, "");
    headRef.current = "";
    if (head) {
      addSentence(head);
      setInterim(interimRef.current.trim());
    }
    send();
  }, [addSentence, send]);

  const schedulePause = useCallback(() => {
    if (pauseTimerRef.current) clearTimeout(pauseTimerRef.current);
    const waiting = bufferRef.current || headRef.current;
    pauseTimerRef.current = waiting && !speakingRef.current ? setTimeout(flush, PAUSE_MS) : null;
  }, [flush]);

  /**
   * 確定した認識結果を文に分けて記録する
   * 「その結果」「また」のような短い切れ端は、すぐには文にせず次の文の頭につなげる。
   * 別々の認識結果で届いても、話が続いていればつながる。途切れたら（flush）それだけで1文にする。
   */
  const commit = useCallback((t: string) => {
    const pieces = t
      .split(SENTENCE_BREAK)
      .map((x) => x.replace(/[\s　]+/g, " ").trim())
      .filter(Boolean);
    for (const piece of pieces) {
      if (piece.length <= MIN_SENTENCE_CHARS && !END_MARK.test(piece)) {
        headRef.current = joinFragment(headRef.current, piece);
        continue;
      }
      const sentence = joinFragment(headRef.current, piece);
      headRef.current = "";
      addSentence(sentence);
    }
  }, [addSentence]);

  /** 途中の文が残っていれば確定扱いにする */
  const commitInterim = useCallback(() => {
    commit(interimRef.current);
    interimRef.current = "";
    setInterim(headRef.current.replace(/、$/, ""));
  }, [commit]);

  const finish = useCallback((rec: Recognition) => {
    detachRecognition(rec);
    recRef.current = null;
    wantListeningRef.current = false;
    speakingRef.current = false;
    setListening(false);
    setStatus("idle");
    flush();
    onFinishRef.current?.();
  }, [flush]);

  /**
   * 開始する。track を渡すと、Chromeが既定のマイクを直接聞く代わりに、その音（音量の持ち上げ済み）を認識する。
   * track を受け付けない古いブラウザでは、これまでどおり既定のマイクを使う。
   */
  const start = useCallback((track?: MediaStreamTrack | null) => {
    if (recRef.current) return false;
    const Ctor = getRecognitionCtor();
    if (!Ctor) {
      setError("このブラウザは音声認識に対応していません（Chromeを使ってください）");
      return false;
    }
    const rec = new Ctor();
    sentAnyRef.current = false;
    rec.lang = "ja-JP";
    rec.continuous = true;
    rec.interimResults = true;
    let networkRetries = 0;
    let networkFailed = false;

    rec.onstart = () => setStatus((s) => (s === "starting" || s === "idle" ? "started" : s));
    rec.onaudiostart = () => setStatus((s) => (s === "speech" ? s : "audio"));
    rec.onspeechstart = () => {
      speakingRef.current = true;
      setStatus("speech");
      schedulePause();
    };
    rec.onspeechend = () => {
      speakingRef.current = false;
      schedulePause();
    };
    rec.onresult = (e) => {
      let temp = "";
      for (let i = 0; i < e.results.length; i++) {
        const r = e.results[i];
        if (!r.isFinal) temp += r[0].transcript;
        else if (i >= e.resultIndex) commit(r[0].transcript);
      }
      interimRef.current = temp;
      setInterim((headRef.current + temp).trim());
      networkRetries = 0;
      setError(null);
      schedulePause();
    };
    rec.onerror = (e) => {
      if (e.error === "no-speech") return;
      if (e.error === "network" && wantListeningRef.current && networkRetries < NETWORK_RETRY_DELAYS.length) {
        networkFailed = true;
        return;
      }
      wantListeningRef.current = false;
      if (e.error === "network") setError("音声認識サーバーにつながりません。接続を確認してから録音を開始してください");
      else if (e.error === "not-allowed" || e.error === "service-not-allowed") {
        setError("マイクが使えません。ブラウザのマイクの許可を確認してください（Chromeで開いてください）");
      } else if (e.error !== "aborted") setError(`音声認識エラー: ${e.error}`);
    };
    rec.onend = () => {
      commitInterim(); // 止まる直前に話していた分を取りこぼさない
      speakingRef.current = false;
      if (!wantListeningRef.current) {
        finish(rec);
        return;
      }
      schedulePause();
      if (networkFailed) {
        networkFailed = false;
        setStatus("retrying");
        retryTimerRef.current = setTimeout(() => {
          retryTimerRef.current = null;
          begin();
        }, NETWORK_RETRY_DELAYS[networkRetries++]);
        return;
      }
      begin();
    };

    const begin = () => {
      setStatus("starting");
      try {
        if (track?.readyState === "live" && usesTrackRef.current !== false) {
          try {
            rec.start(track);
            usesTrackRef.current = true;
            return true;
          } catch (error) {
            if (error instanceof DOMException && error.name === "InvalidStateError") throw error;
            usesTrackRef.current = false;
          }
        }
        rec.start();
        return true;
      } catch {
        setError("音声認識を開始できませんでした");
        finish(rec);
        return false;
      }
    };

    recRef.current = rec;
    wantListeningRef.current = true;
    setError(null);
    const started = begin();
    if (started) setListening(true);
    return started;
  }, [commit, commitInterim, finish, schedulePause]);

  /** 停止。最後の文は onend で確定してから送る */
  const stop = useCallback(() => {
    wantListeningRef.current = false;
    const rec = recRef.current;
    if (!rec) return;
    if (retryTimerRef.current) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
      finish(rec);
    } else {
      rec.stop();
    }
  }, [finish]);

  // 話し続けて切れ目が来なくても、chunkMs ごとに送る
  // 文の頭につなぐ短い切れ端（「その結果」など）は、次の文とつなげたいので送らずに残す
  useEffect(() => {
    if (!listening) return;
    const id = setInterval(send, chunkMs);
    return () => clearInterval(id);
  }, [listening, chunkMs, send]);

  // 画面を離れたら止める
  useEffect(() => {
    return () => {
      wantListeningRef.current = false;
      if (pauseTimerRef.current) clearTimeout(pauseTimerRef.current);
      if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
      pauseTimerRef.current = null;
      retryTimerRef.current = null;
      const rec = recRef.current;
      recRef.current = null;
      if (rec) {
        detachRecognition(rec);
        rec.abort();
      }
      bufferRef.current = "";
      bufferLinesRef.current = [];
      interimRef.current = "";
      headRef.current = "";
    };
  }, []);

  return { supported, listening, status, interim, lines, error, queued, start, stop, flush };
}
