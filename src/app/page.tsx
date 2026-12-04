"use client";

import { useCallback, useRef, useState } from "react";
import { Board } from "@/components/board/Board";
import { useSpeech } from "@/hooks/useSpeech";
import { analyzeChunk } from "@/lib/api";
import type { Card, Link } from "@/lib/schema";

const CHUNK_MS = 30_000; // 何秒ごとに区切ってAIに送るか（あとで調整）

/**
 * 3人の部品（音声・ボード・API）をつなぐページ
 * 流れ：話す → useSpeech が区切る → /api/analyze → 付箋と矢印を追加 → Board に表示
 */
export default function Home() {
  const [cards, setCards] = useState<Card[]>([]);
  const [links, setLinks] = useState<Link[]>([]);
  const [pending, setPending] = useState(0);
  const [apiError, setApiError] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const cardsRef = useRef<Card[]>([]);

  const handleChunk = useCallback(async (text: string) => {
    setPending((n) => n + 1);
    setApiError(null);
    try {
      const recentCards = cardsRef.current.slice(-10).map((c) => ({ id: c.id, text: c.text }));
      const res = await analyzeChunk({ chunk: text, recentCards });
      cardsRef.current = [...cardsRef.current, ...res.cards];
      setCards(cardsRef.current);
      setLinks((prev) => [...prev, ...res.links]);
    } catch (e) {
      setApiError(e instanceof Error ? e.message : String(e));
    } finally {
      setPending((n) => n - 1);
    }
  }, []);

  const speech = useSpeech({ chunkMs: CHUNK_MS, onChunk: handleChunk });

  return (
    <main className="flex h-screen flex-col">
      <header className="flex flex-wrap items-center gap-3 border-b border-gray-200 px-4 py-3 dark:border-gray-700">
        <h1 className="text-lg font-bold">聞きながら付箋マップ（土台）</h1>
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
        <span className="text-sm text-gray-500">
          {CHUNK_MS / 1000}秒ごとに区切ってAIに送信
          {pending > 0 && " ・ AIが処理中…"}
        </span>
      </header>

      {!speech.supported && (
        <p className="bg-yellow-100 px-4 py-2 text-sm text-black">
          このブラウザは音声認識に対応していません。Chromeで開いてください。
        </p>
      )}
      {(speech.error || apiError) && (
        <p className="bg-red-100 px-4 py-2 text-sm text-red-800">{speech.error ?? apiError}</p>
      )}

      <div className="grid min-h-0 flex-1 grid-cols-1 md:grid-cols-[1fr_320px]">
        <section className="min-h-[400px]">
          <Board cards={cards} links={links} />
        </section>

        <aside className="flex min-h-0 flex-col border-l border-gray-200 dark:border-gray-700">
          <h2 className="px-4 pt-3 font-bold">文字起こし</h2>
          <ol className="flex-1 overflow-auto px-4 py-2 text-sm">
            {speech.lines.map((line, i) => (
              <li key={i} className="py-1">
                {line}
              </li>
            ))}
            {speech.interim && <li className="py-1 text-gray-400">{speech.interim}</li>}
          </ol>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const t = draft.trim();
              if (!t) return;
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
