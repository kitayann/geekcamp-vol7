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
 * - switchDevice() で、録音を止めずにマイクだけ差し替えられる（音声認識に渡したトラックはそのまま）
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

/** 録音中にマイクを替えるとき、新しいマイクが開くのをこれだけ待つ */
const SWITCH_TIMEOUT_MS = 8000;

const release = (stream: MediaStream) => stream.getTracks().forEach((track) => track.stop());

/** マイクを開くときの設定 */
const audioConstraints = (deviceId?: string): MediaTrackConstraints => ({
  deviceId: deviceId ? { exact: deviceId } : undefined,
  // エコー除去・ノイズ除去はオフにする。
  // オンだと、パソコンのスピーカーから流れている音（講義動画など）を「エコー」として消してしまい、
  // 人の耳には聞こえているのに文字起こしされない。
  echoCancellation: false,
  noiseSuppression: false,
  autoGainControl: true,
});

type Capture = {
  stream?: MediaStream;
  source?: MediaStreamAudioSourceNode; // マイクの入口（切り替えるときはここだけ差し替える）
  context?: AudioContext;
  output?: MediaStreamTrack;
  meter?: AudioWorkletNode;
};

export function useMicCapture({ sensitivity, deviceId }: Options) {
  const [active, setActive] = useState(false);
  const [level, setLevel] = useState(0);
  const [speaking, setSpeaking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);

  const captureRef = useRef<Capture | null>(null);
  const gainRef = useRef<GainNode | null>(null);
  const opts = useRef({ sensitivity });
  useEffect(() => {
    opts.current = { sensitivity };
    gainRef.current?.gain.setTargetAtTime(gainOf(sensitivity), gainRef.current.context.currentTime, 0.05);
  }, [sensitivity]);

  /** 使えるマイクの一覧（名前はマイクの許可が出たあとでないと取れない） */
  const refreshDevices = useCallback(async () => {
    const all = await navigator.mediaDevices?.enumerateDevices().catch(() => []) ?? [];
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
    const capture = captureRef.current;
    captureRef.current = null;
    if (capture?.meter) {
      capture.meter.port.onmessage = null;
      capture.meter.port.close();
    }
    capture?.output?.stop();
    capture?.stream?.getTracks().forEach((t) => t.stop());
    void capture?.context?.close().catch(() => {});
    gainRef.current = null;
    setActive(false);
    setLevel(0);
    setSpeaking(false);
  }, []);

  /** マイクを開き、処理した音のトラックを返す（失敗したら null） */
  const start = useCallback(async (): Promise<MediaStreamTrack | null> => {
    if (captureRef.current) return null;
    const capture: Capture = {};
    captureRef.current = capture;
    setError(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints(deviceId) });
      if (captureRef.current !== capture) {
        stream.getTracks().forEach((track) => track.stop());
        return null;
      }
      capture.stream = stream;
      const ctx = new AudioContext();
      capture.context = ctx;
      const url = URL.createObjectURL(new Blob([WORKLET], { type: "text/javascript" }));
      try {
        await ctx.audioWorklet.addModule(url);
      } finally {
        URL.revokeObjectURL(url);
      }
      if (captureRef.current !== capture) return null;

      const source = ctx.createMediaStreamSource(stream);
      capture.source = source;
      const gain = ctx.createGain();
      gain.gain.value = gainOf(opts.current.sensitivity);
      // 持ち上げすぎて音が割れないように、大きい音は抑える
      const limiter = ctx.createDynamicsCompressor();
      limiter.threshold.value = -6;
      limiter.ratio.value = 20;
      limiter.attack.value = 0.003;
      limiter.release.value = 0.1;
      const dest = ctx.createMediaStreamDestination();
      const track = dest.stream.getAudioTracks()[0];
      if (!track) throw new Error("音声トラックを作成できませんでした");
      capture.output = track;
      const node = new AudioWorkletNode(ctx, "pcm-capture");
      capture.meter = node;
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
        const now = performance.now();
        if (now - lastUi > 80) {
          lastUi = now;
          setLevel(Math.min(1, Math.sqrt(smooth / 0.2)));
          setSpeaking(rms >= VOICE_THRESHOLD);
        }
      };
      setActive(true);
      void refreshDevices();
      return track;
    } catch {
      if (captureRef.current === capture) {
        stop();
        setError(capture.stream
          ? "マイクの音声処理を開始できませんでした"
          : "マイクが使えません。ブラウザと端末のマイクの許可を確認してください");
      }
      return null;
    }
  }, [deviceId, refreshDevices, stop]);

  /**
   * 録音中にマイクを替える。新しいマイクを開けてから入口だけ差し替えるので、音声認識は止まらない
   * 失敗した・時間がかかりすぎたときは、前のマイクのまま続け、false を返す（開いた新しいマイクは必ず閉じる）
   */
  const switchSeqRef = useRef(0);
  const switchDevice = useCallback(async (nextDeviceId: string) => {
    const capture = captureRef.current;
    const gain = gainRef.current;
    if (!capture?.context || !capture.source || !gain) return false;
    const seq = ++switchSeqRef.current;
    setError(null); // 前の切り替えのエラーは消す
    const current = () => captureRef.current === capture && seq === switchSeqRef.current;
    const fail = (message: string) => {
      if (current()) setError(message);
      return false;
    };

    // マイクが開くのを待つ。時間がかかりすぎたらあきらめ、あとから開いたマイクはすぐ閉じる
    const request = navigator.mediaDevices.getUserMedia({ audio: audioConstraints(nextDeviceId) });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), SWITCH_TIMEOUT_MS); });
    let stream: MediaStream | null;
    try {
      stream = await Promise.race([request, timedOut]);
    } catch {
      return fail("マイクを切り替えられませんでした。前のマイクのまま録音を続けます");
    } finally {
      clearTimeout(timer);
    }
    if (!stream) {
      request.then(release, () => {});
      return fail("新しいマイクの準備に時間がかかったため、切り替えをやめました。前のマイクのまま録音を続けます");
    }
    // 待っている間に録音が止まった・もっと新しい切り替えが始まったときは使わない
    if (!current() || !capture.context) {
      release(stream);
      return false;
    }

    // 新しいマイクをつなぎ終えるまで、前のマイクはつないだままにしておく
    let source: MediaStreamAudioSourceNode | undefined;
    try {
      source = capture.context.createMediaStreamSource(stream);
      source.connect(gain);
    } catch {
      source?.disconnect();
      release(stream);
      return fail("マイクを切り替えられませんでした。前のマイクのまま録音を続けます");
    }
    capture.source?.disconnect();
    if (capture.stream) release(capture.stream);
    capture.stream = stream;
    capture.source = source;
    setError(null);
    return true;
  }, []);

  useEffect(() => stop, [stop]);

  return { active, level, speaking, threshold: VOICE_THRESHOLD, devices, error, start, stop, switchDevice };
}
