"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";

/**
 * 音声認識（Web Speech API）のフック
 * 担当：音声処理
 *
 * - Chromeのマイクで日本語をリアルタイムに文字起こしする
 * - 確定した文をためておき、chunkMs ごとに onChunk に渡す
 * - Chromeは無音が続くと勝手に止まるので、録音中なら自動で再開する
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
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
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

type Options = {
  chunkMs?: number; // 何ミリ秒ごとに区切るか
  onChunk: (text: string) => void; // 区切った文を受け取る
};

export function useSpeech({ chunkMs = 30_000, onChunk }: Options) {
  const supported = useSyncExternalStore(
    noopSubscribe,
    () => getRecognitionCtor() !== null,
    () => true,
  );
  const [listening, setListening] = useState(false);
  const [interim, setInterim] = useState(""); // 話している途中の文
  const [lines, setLines] = useState<string[]>([]); // 確定した文
  const [error, setError] = useState<string | null>(null);

  const recRef = useRef<Recognition | null>(null);
  const wantListeningRef = useRef(false);
  const bufferRef = useRef("");
  const onChunkRef = useRef(onChunk);
  useEffect(() => {
    onChunkRef.current = onChunk;
  }, [onChunk]);

  /** たまっている文をすぐに送る */
  const flush = useCallback(() => {
    const text = bufferRef.current.trim();
    bufferRef.current = "";
    if (text) onChunkRef.current(text);
  }, []);

  const start = useCallback(() => {
    const Ctor = getRecognitionCtor();
    if (!Ctor) {
      setError("このブラウザは音声認識に対応していません（Chromeを使ってください）");
      return;
    }
    const rec = new Ctor();
    rec.lang = "ja-JP";
    rec.continuous = true;
    rec.interimResults = true;

    rec.onresult = (e) => {
      let temp = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        const t = r[0].transcript.trim();
        if (!t) continue;
        if (r.isFinal) {
          bufferRef.current += /[。！？]$/.test(t) ? t : `${t}。`;
          setLines((prev) => [...prev, t]);
        } else {
          temp += t;
        }
      }
      setInterim(temp);
    };
    rec.onerror = (e) => {
      if (e.error === "no-speech" || e.error === "aborted") return; // よくある・問題ないエラー
      if (e.error === "not-allowed") wantListeningRef.current = false;
      setError(`音声認識エラー: ${e.error}`);
    };
    rec.onend = () => {
      if (wantListeningRef.current) {
        try {
          rec.start(); // 勝手に止まったので再開
        } catch {
          // すでに開始中なら何もしない
        }
      } else {
        setListening(false);
        setInterim("");
      }
    };

    recRef.current = rec;
    wantListeningRef.current = true;
    setError(null);
    rec.start();
    setListening(true);
  }, []);

  const stop = useCallback(() => {
    wantListeningRef.current = false;
    recRef.current?.stop();
    flush();
  }, [flush]);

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

  return { supported, listening, interim, lines, error, start, stop, flush };
}
