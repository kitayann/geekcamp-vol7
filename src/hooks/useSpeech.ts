"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";

/**
 * 音声認識（Web Speech API）のフック
 * 担当：音声処理
 *
 * - Chromeのマイクで日本語をリアルタイムに文字起こしする
 * - 確定した文をためておき、話の切れ目（数秒の間）か、文が数個たまったら onChunk に渡す
 * - それでも送られないまま chunkMs たったら、念のため送る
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
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(track?: MediaStreamTrack): void;
  stop(): void;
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
const MIN_SENTENCE_CHARS = 5; // これ以下の短い切れ端（つなぎ言葉など）は、次の文とまとめる

type Options = {
  chunkMs?: number; // 切れ目が来なくても、最長この時間で送る
  onChunk: (text: string, sentences: string[]) => void; // 区切った文（つなげたもの・文ごと）を受け取る
  onLine?: (text: string) => void; // 確定した文を1つずつ受け取る（画面の文字起こし欄用）
};

export function useSpeech({ chunkMs = 30_000, onChunk, onLine }: Options) {
  const supported = useSyncExternalStore(
    noopSubscribe,
    () => getRecognitionCtor() !== null,
    () => true,
  );
  const [listening, setListening] = useState(false);
  const [interim, setInterim] = useState(""); // 話している途中の文
  const [lines, setLines] = useState<string[]>([]); // 確定した文
  const [error, setError] = useState<string | null>(null);
  /** どこまで動いているか（うまく文字起こしされないときの切り分け用） */
  const [status, setStatus] = useState<"idle" | "starting" | "started" | "audio" | "speech">("idle");

  const recRef = useRef<Recognition | null>(null);
  const wantListeningRef = useRef(false);
  const bufferRef = useRef("");
  const bufferLinesRef = useRef<string[]>([]);
  const interimRef = useRef(""); // まだ確定していない途中の文（止まったときに拾う）
  const sentenceCountRef = useRef(0);
  const pauseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const usesTrackRef = useRef<boolean | null>(null); // 処理した音を渡せたか（null=まだ試していない）
  const onChunkRef = useRef(onChunk);
  const onLineRef = useRef(onLine);
  useEffect(() => {
    onChunkRef.current = onChunk;
    onLineRef.current = onLine;
  }, [onChunk, onLine]);

  /** たまっている文をすぐに送る */
  const flush = useCallback(() => {
    if (pauseTimerRef.current) clearTimeout(pauseTimerRef.current);
    pauseTimerRef.current = null;
    const text = bufferRef.current.trim();
    const sentences = bufferLinesRef.current;
    bufferRef.current = "";
    bufferLinesRef.current = [];
    sentenceCountRef.current = 0;
    if (text) onChunkRef.current(text, sentences);
  }, []);

  /**
   * 確定した文を記録して、送る分にためる
   * Chromeは句読点を付けず、話の間を空白にして返すので、空白で文に分ける
   */
  const commit = useCallback((t: string) => {
    const pieces = t
      .split(/[\s　]+|(?<=[。！？])/)
      .map((x) => x.trim())
      .filter(Boolean);
    // 「その結果」「また」のような短い切れ端は、次の文の頭につなげる
    const sentences: string[] = [];
    let head = "";
    for (const piece of pieces) {
      if (piece.length <= MIN_SENTENCE_CHARS && !/[。！？]$/.test(piece)) {
        head += `${piece}、`;
        continue;
      }
      sentences.push(head + piece);
      head = "";
    }
    if (head) sentences.push(head.replace(/、$/, ""));
    for (const text of sentences) {
      bufferRef.current += /[。！？]$/.test(text) ? text : `${text}。`;
      bufferLinesRef.current.push(text);
      setLines((prev) => [...prev, text]);
      onLineRef.current?.(text);
      sentenceCountRef.current += 1;
      if (sentenceCountRef.current >= MAX_SENTENCES) flush();
    }
    if (!bufferRef.current) return;
    if (pauseTimerRef.current) clearTimeout(pauseTimerRef.current);
    pauseTimerRef.current = setTimeout(flush, PAUSE_MS);
  }, [flush]);

  /** 途中の文が残っていれば確定扱いにする */
  const commitInterim = useCallback(() => {
    commit(interimRef.current);
    interimRef.current = "";
    setInterim("");
  }, [commit]);

  /**
   * 開始する。track を渡すと、Chromeが既定のマイクを直接聞く代わりに、その音（音量の持ち上げ済み）を認識する。
   * track を受け付けない古いブラウザでは、これまでどおり既定のマイクを使う。
   */
  const start = useCallback((track?: MediaStreamTrack | null) => {
    const Ctor = getRecognitionCtor();
    if (!Ctor) {
      setError("このブラウザは音声認識に対応していません（Chromeを使ってください）");
      return;
    }
    const rec = new Ctor();
    rec.lang = "ja-JP";
    rec.continuous = true;
    rec.interimResults = true;

    rec.onstart = () => setStatus((s) => (s === "starting" || s === "idle" ? "started" : s));
    rec.onaudiostart = () => setStatus((s) => (s === "speech" ? s : "audio"));
    rec.onspeechstart = () => setStatus("speech");
    rec.onresult = (e) => {
      let temp = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        const t = r[0].transcript.trim();
        if (!t) continue;
        if (r.isFinal) commit(t);
        else temp += t;
      }
      interimRef.current = temp;
      setInterim(temp);
    };
    rec.onerror = (e) => {
      if (e.error === "no-speech" || e.error === "aborted") return; // よくある・問題ないエラー
      if (e.error === "not-allowed" || e.error === "service-not-allowed") {
        wantListeningRef.current = false;
        setError("マイクが使えません。ブラウザのマイクの許可を確認してください（Chromeで開いてください）");
        return;
      }
      if (e.error === "network") {
        setError("音声認識サーバーにつながりません。ネットにつながったChromeで開いてください");
        return;
      }
      setError(`音声認識エラー: ${e.error}`);
    };
    rec.onend = () => {
      commitInterim(); // 止まる直前に話していた分を取りこぼさない
      if (wantListeningRef.current) {
        try {
          begin(); // 勝手に止まったので再開
        } catch {
          // すでに開始中なら何もしない
        }
      } else {
        setListening(false);
        setStatus("idle");
        flush(); // 停止後に届いた最後の文もAIに送る
      }
    };

    /** 渡された音があればそれを、受け付けなければ既定のマイクを聞く */
    const begin = () => {
      if (track && track.readyState === "live" && usesTrackRef.current !== false) {
        try {
          rec.start(track);
          usesTrackRef.current = true;
          return;
        } catch (err) {
          if (err instanceof DOMException && err.name === "InvalidStateError") return; // すでに開始中
          usesTrackRef.current = false; // このブラウザはトラックを受け付けない
        }
      }
      rec.start();
    };

    recRef.current = rec;
    wantListeningRef.current = true;
    setError(null);
    setStatus("starting");
    begin();
    setListening(true);
  }, [commit, commitInterim, flush]);

  /** 停止。最後の文は onend で確定してから送る */
  const stop = useCallback(() => {
    wantListeningRef.current = false;
    recRef.current?.stop();
  }, []);

  // 録音中は chunkMs ごとに区切って送る
  useEffect(() => {
    if (!listening) return;
    const id = setInterval(flush, chunkMs);
    return () => clearInterval(id);
  }, [listening, chunkMs, flush]);

  // 画面を離れたら止める
  useEffect(() => {
    return () => {
      wantListeningRef.current = false;
      recRef.current?.stop();
    };
  }, []);

  return { supported, listening, status, interim, lines, error, start, stop, flush };
}
