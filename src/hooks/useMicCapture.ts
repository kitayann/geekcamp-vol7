"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/**
 * マイクの音を直接取り込むフック
 * 担当：音声処理
 *
 * - 選んだマイクの音に、自動音量調整・音量の持ち上げ（感度）をかけた音を作る（スピーカーの音も消さずに拾う）
 *   → start() が返すトラックを、ブラウザの音声認識にそのまま渡す（Chromeの「既定のマイクをそのまま聞く」より拾える範囲が広い）
 * - level: 持ち上げたあとの音の大きさ（0〜1）。音量メーターに使う
 * - sensitivity（0〜1）を上げるほど、音を大きく持ち上げる（1倍〜16倍）
 */

const WORKLET = `class PcmCapture extends AudioWorkletProcessor {
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) this.port.postMessage(ch.slice(0));
    return true;
  }
}
registerProcessor("pcm-capture", PcmCapture);`;

type Options = {
  sensitivity: number;
  deviceId?: string; // 使うマイク（空なら既定のマイク）
};

/** 持ち上げたあとの音がこれより大きければ「話している」と見なす（RMS） */
const VOICE_THRESHOLD = 0.01;
/** 感度（0〜1）を、音を持ち上げる倍率（1〜16倍）に直す */
const gainOf = (sensitivity: number) => Math.pow(16, sensitivity);

export function useMicCapture({ sensitivity, deviceId }: Options) {
  const [active, setActive] = useState(false);
  const [level, setLevel] = useState(0);
  const [speaking, setSpeaking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);

  const ctxRef = useRef<AudioContext | null>(null);
  const gainRef = useRef<GainNode | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const opts = useRef({ sensitivity });
  useEffect(() => {
    opts.current = { sensitivity };
    gainRef.current?.gain.setTargetAtTime(gainOf(sensitivity), gainRef.current.context.currentTime, 0.05);
  }, [sensitivity]);

  /** 使えるマイクの一覧（名前はマイクの許可が出たあとでないと取れない） */
  const refreshDevices = useCallback(async () => {
    const all = await navigator.mediaDevices.enumerateDevices().catch(() => []);
    setDevices(all.filter((d) => d.kind === "audioinput" && d.deviceId !== "default" && d.deviceId !== "communications"));
  }, []);
  useEffect(() => {
    const id = setTimeout(refreshDevices, 0); // 画面が出たあとに一覧を取る
    navigator.mediaDevices?.addEventListener("devicechange", refreshDevices);
    return () => {
      clearTimeout(id);
      navigator.mediaDevices?.removeEventListener("devicechange", refreshDevices);
    };
  }, [refreshDevices]);

  const stop = useCallback(() => {
    void ctxRef.current?.close();
    streamRef.current?.getTracks().forEach((t) => t.stop());
    ctxRef.current = null;
    gainRef.current = null;
    streamRef.current = null;
    setActive(false);
    setLevel(0);
    setSpeaking(false);
  }, []);

  /** マイクを開き、処理した音のトラックを返す（失敗したら null） */
  const start = useCallback(async (): Promise<MediaStreamTrack | null> => {
    if (ctxRef.current) return null;
    setError(null);
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          deviceId: deviceId ? { exact: deviceId } : undefined,
          // エコー除去・ノイズ除去はオフにする。
          // オンだと、パソコンのスピーカーから流れている音（講義動画など）を「エコー」として消してしまい、
          // 人の耳には聞こえているのに文字起こしされない。
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: true,
        },
      });
    } catch {
      setError("マイクが使えません。ブラウザとMacのマイクの許可を確認してください");
      return null;
    }
    void refreshDevices();
    const ctx = new AudioContext();
    const url = URL.createObjectURL(new Blob([WORKLET], { type: "text/javascript" }));
    await ctx.audioWorklet.addModule(url);
    URL.revokeObjectURL(url);
    const source = ctx.createMediaStreamSource(stream);
    const gain = ctx.createGain();
    gain.gain.value = gainOf(opts.current.sensitivity);
    // 持ち上げすぎて音が割れないように、大きい音は抑える
    const limiter = ctx.createDynamicsCompressor();
    limiter.threshold.value = -6;
    limiter.ratio.value = 20;
    limiter.attack.value = 0.003;
    limiter.release.value = 0.1;
    const dest = ctx.createMediaStreamDestination();
    const node = new AudioWorkletNode(ctx, "pcm-capture");
    source.connect(gain).connect(limiter);
    limiter.connect(dest);
    limiter.connect(node);
    gainRef.current = gain;

    let lastUi = 0;
    let smooth = 0;

    node.port.onmessage = (e: MessageEvent<Float32Array>) => {
      const frame = e.data;
      let sum = 0;
      for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i];
      const rms = Math.sqrt(sum / frame.length);
      smooth = Math.max(rms, smooth * 0.95);
      const voiced = rms >= VOICE_THRESHOLD;

      const now = performance.now();
      if (now - lastUi > 80) {
        lastUi = now;
        setLevel(Math.min(1, Math.sqrt(smooth / 0.2))); // 小さい音も見えるように平方根で
        setSpeaking(voiced);
      }
    };

    ctxRef.current = ctx;
    streamRef.current = stream;
    setActive(true);
    return dest.stream.getAudioTracks()[0] ?? null;
  }, [deviceId, refreshDevices]);

  useEffect(() => stop, [stop]);

  return { active, level, speaking, threshold: VOICE_THRESHOLD, devices, error, start, stop };
}
