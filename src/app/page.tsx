"use client";

import { useCallback, useMemo, useRef, useState } from "react";
import { Board } from "@/components/board/Board";
import { useSpeech } from "@/hooks/useSpeech";
import { analyzeChunk, groupSentences, transcribeFile } from "@/lib/api";
import { MAX_AUDIO_BYTES, RELATION_COLORS, RELATION_LABELS, type Card, type Link } from "@/lib/schema";

const CHUNK_MS = 30_000; // 何秒ごとに区切ってAIに送るか（あとで調整）

type TranscriptLine = { from: "mic" | "file" | "typed"; text: string };

/**
 * 3人の部品（音声・ボード・API）をつなぐページ
 * 流れ：
 *   マイク   → useSpeech が区切る ─┐
 *   録音ファイル → /api/transcribe ─┴→ /api/analyze（順番に1つずつ）→ 付箋と矢印を追加 → Board
 */
export default function Home() {
  const [cards, setCards] = useState<Card[]>([]);
  const [links, setLinks] = useState<Link[]>([]);
  const [pending, setPending] = useState(0);
  const [apiError, setApiError] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [fileLines, setFileLines] = useState<TranscriptLine[]>([]);
  const [fileStatus, setFileStatus] = useState<string | null>(null);
  const [fileBusy, setFileBusy] = useState(false);
  const [tab, setTab] = useState<"transcript" | "relations">("transcript");
  const cardsRef = useRef<Card[]>([]);
  const queueRef = useRef<Promise<void>>(Promise.resolve());

  /** 区切った文をAIに送る。前の結果を踏まえて関係を判断できるよう、1つずつ順番に処理する */
  const handleChunk = useCallback((text: string) => {
    setPending((n) => n + 1);
    const job = queueRef.current.then(async () => {
      setApiError(null);
      try {
        const recentCards = cardsRef.current.slice(-15).map((c) => ({ id: c.id, text: c.text }));
        const res = await analyzeChunk({ chunk: text.slice(0, 5000), recentCards });
        cardsRef.current = [...cardsRef.current, ...res.cards];
        setCards(cardsRef.current);
        setLinks((prev) => [...prev, ...res.links]);
      } catch (e) {
        setApiError(e instanceof Error ? e.message : String(e));
      } finally {
        setPending((n) => n - 1);
      }
    });
    queueRef.current = job;
    return job;
  }, []);

  const speech = useSpeech({ chunkMs: CHUNK_MS, onChunk: handleChunk });

  /** 録音ファイルを文字起こしして、数文ずつAIに送る */
  const handleFile = useCallback(
    async (file: File) => {
      if (file.size > MAX_AUDIO_BYTES) {
        setApiError("ファイルが大きすぎます（100MBまで）");
        return;
      }
      setApiError(null);
      setFileBusy(true);
      setFileStatus(`「${file.name}」を文字起こし中…（長い録音は数分かかります）`);
      try {
        const { sentences } = await transcribeFile(file);
        if (!sentences.length) {
          setFileStatus(`「${file.name}」から話し声を聞き取れませんでした`);
          return;
        }
        setFileLines((prev) => [...prev, ...sentences.map((text) => ({ from: "file" as const, text }))]);
        const chunks = groupSentences(sentences);
        for (const [i, chunk] of chunks.entries()) {
          setFileStatus(`「${file.name}」の文脈を分析中… ${i + 1} / ${chunks.length}`);
          await handleChunk(chunk);
        }
        setFileStatus(`「${file.name}」の分析が終わりました（${sentences.length}文）`);
      } catch (e) {
        setFileStatus(null);
        setApiError(e instanceof Error ? e.message : String(e));
      } finally {
        setFileBusy(false);
      }
    },
    [handleChunk],
  );

  const transcript = useMemo<TranscriptLine[]>(
    () => [...fileLines, ...speech.lines.map((text) => ({ from: "mic" as const, text }))],
    [fileLines, speech.lines],
  );

  return (
    <main className="flex h-screen flex-col">
      <header className="flex flex-wrap items-center gap-3 border-b border-gray-200 px-4 py-3 dark:border-gray-700">
        <h1 className="text-lg font-bold">聞きながら付箋マップ</h1>
        {speech.listening ? (
          <button onClick={speech.stop} className="rounded bg-red-600 px-4 py-2 font-bold text-white">
            ■ 停止
          </button>
        ) : (
          <button
            onClick={speech.start}
            disabled={!speech.supported}
            className="rounded bg-blue-600 px-4 py-2 font-bold text-white disabled:opacity-50"
          >
            ● 録音開始
          </button>
        )}
        <button
          onClick={speech.flush}
          disabled={!speech.listening}
          className="rounded border border-gray-300 px-4 py-2 disabled:opacity-50 dark:border-gray-600"
        >
          今すぐ区切る
        </button>
        <label className="cursor-pointer rounded border border-gray-300 px-4 py-2 dark:border-gray-600">
          録音ファイルを読み込む
          <input
            disabled={fileBusy}
            type="file"
            accept="audio/*,video/*"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file) void handleFile(file);
            }}
          />
        </label>
        <span className="text-sm text-gray-500">
          {CHUNK_MS / 1000}秒ごとに区切ってAIに送信
          {pending > 0 && ` ・ AIが処理中…（残り${pending}）`}
        </span>
      </header>

      {!speech.supported && (
        <p className="bg-yellow-100 px-4 py-2 text-sm text-black">
          このブラウザはマイクの文字起こしに対応していません。Chromeで開いてください（録音ファイルの読み込みは使えます）。
        </p>
      )}
      {fileStatus && (
        <p className={`px-4 py-2 text-sm text-black ${fileBusy ? "bg-blue-50" : "bg-green-50"}`}>{fileStatus}</p>
      )}
      {(speech.error || apiError) && (
        <p className="bg-red-100 px-4 py-2 text-sm text-red-800">{speech.error ?? apiError}</p>
      )}

      <div className="grid min-h-0 flex-1 grid-cols-1 md:grid-cols-[1fr_340px]">
        <section className="min-h-[400px]">
          <Board cards={cards} links={links} />
        </section>

        <aside className="flex min-h-0 flex-col border-l border-gray-200 dark:border-gray-700">
          <div className="flex gap-1 px-3 pt-3" role="tablist">
            {(
              [
                ["transcript", `文字起こし（${transcript.length}）`],
                ["relations", `関係（${links.length}）`],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                role="tab"
                aria-selected={tab === key}
                onClick={() => setTab(key)}
                className={`rounded-t px-3 py-1 text-sm font-bold ${
                  tab === key ? "bg-gray-200 dark:bg-gray-700" : "text-gray-500"
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          {tab === "transcript" ? (
            <ol className="flex-1 overflow-auto border-t border-gray-200 px-4 py-2 text-sm dark:border-gray-700">
              {transcript.map((line, i) => (
                <li key={i} className="py-1">
                  {line.from !== "mic" && (
                    <span className="mr-1 text-xs text-gray-400">{line.from === "file" ? "[録音]" : "[入力]"}</span>
                  )}
                  {line.text}
                </li>
              ))}
              {speech.interim && <li className="py-1 text-gray-400">{speech.interim}</li>}
            </ol>
          ) : (
            <RelationList cards={cards} links={links} />
          )}

          <form
            onSubmit={(e) => {
              e.preventDefault();
              const t = draft.trim();
              if (!t) return;
              setFileLines((prev) => [...prev, { from: "typed", text: t }]);
              void handleChunk(t);
              setDraft("");
            }}
            className="flex gap-2 border-t border-gray-200 p-3 dark:border-gray-700"
          >
            <input
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              placeholder="マイクなしでテスト入力"
              className="flex-1 rounded border border-gray-300 px-2 py-2 text-base dark:border-gray-600 dark:bg-gray-900"
            />
            <button className="rounded bg-gray-800 px-3 py-2 text-white">送る</button>
          </form>
        </aside>
      </div>
    </main>
  );
}

/** 矢印を文章で読めるようにした一覧 */
function RelationList({ cards, links }: { cards: Card[]; links: Link[] }) {
  const text = useMemo(() => new Map(cards.map((c) => [c.id, c.text])), [cards]);
  if (!links.length) {
    return <p className="flex-1 border-t border-gray-200 px-4 py-3 text-sm text-gray-500 dark:border-gray-700">まだ関係はありません</p>;
  }
  return (
    <ol className="flex-1 space-y-2 overflow-auto border-t border-gray-200 px-4 py-3 text-sm dark:border-gray-700">
      {links.map((l) => {
        const from = text.get(l.from) ?? "？";
        const to = text.get(l.to) ?? "？";
        const sentence = {
          cause: [from, "→ だから →", to],
          parallel: [from, "／", to],
          example: [to, "の例：", from],
          supplement: [to, "の補足：", from],
          contrast: [from, "⇔", to],
        }[l.type];
        return (
          <li key={l.id} className="rounded border border-gray-200 p-2 dark:border-gray-700">
            <span
              className="mr-2 rounded px-1.5 py-0.5 text-xs font-bold text-white"
              style={{ background: RELATION_COLORS[l.type] }}
            >
              {RELATION_LABELS[l.type]}
            </span>
            {sentence[0]}
            <span className="mx-1 font-bold" style={{ color: RELATION_COLORS[l.type] }}>
              {sentence[1]}
            </span>
            {sentence[2]}
          </li>
        );
      })}
    </ol>
  );
}
