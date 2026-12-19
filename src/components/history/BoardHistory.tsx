"use client";

import { useEffect, useRef, useState } from "react";
import type { BoardSummary } from "@/lib/boardStore";

const DAY = 24 * 60 * 60 * 1000;

/** 最後に更新した日で「今日」「昨日」…に分ける（新しい順のまま） */
function groupByDate(boards: BoardSummary[], now: number) {
  const today = new Date(now);
  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
  const labelOf = (time: number) =>
    time >= start ? "今日"
      : time >= start - DAY ? "昨日"
        : time >= start - 7 * DAY ? "過去7日間"
          : time >= start - 30 * DAY ? "過去30日間"
            : "それ以前";
  const groups: { label: string; boards: BoardSummary[] }[] = [];
  for (const board of boards) {
    const label = labelOf(board.updatedAt);
    if (groups.at(-1)?.label !== label) groups.push({ label, boards: [] });
    groups.at(-1)!.boards.push(board);
  }
  return groups;
}

function PlusIcon() {
  return (
    <svg aria-hidden viewBox="0 0 20 20" className="size-4" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round">
      <path d="M10 4v12M4 10h12" />
    </svg>
  );
}

function PanelIcon() {
  return (
    <svg aria-hidden viewBox="0 0 20 20" className="size-4" fill="none" stroke="currentColor" strokeWidth={1.6}>
      <rect x="2.5" y="3.5" width="15" height="13" rx="2" />
      <path d="M7.5 3.5v13" />
    </svg>
  );
}

/**
 * 保存したボードの一覧（Claude のチャット欄のように、新しいものが上にたまっていく）
 * 録音中・AIの処理中は、ほかのボードを開けない（処理の途中の結果が失われるため）
 */
export function BoardHistory({
  boards, currentId, busy, error, onOpen, onNew, onRename, onDelete,
}: {
  boards: BoardSummary[];
  currentId: string;
  busy: boolean;
  error: string | null;
  onOpen: (id: string) => void;
  onNew: () => void;
  onRename: (id: string, title: string) => void;
  onDelete: (id: string) => void;
}) {
  const [open, setOpen] = useState(true);
  const [now] = useState(() => Date.now());
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const isEmptyCurrent = !boards.some(({ id }) => id === currentId);

  useEffect(() => {
    if (!menuFor) return;
    function close(event: PointerEvent) {
      if (menuRef.current && !event.composedPath().includes(menuRef.current)) setMenuFor(null);
    }
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [menuFor]);

  if (!open) {
    return (
      <nav aria-label="ボードの履歴" className="flex w-12 shrink-0 flex-col items-center gap-2 border-r border-gray-200 bg-gray-50 py-3 dark:border-gray-700 dark:bg-gray-900">
        <button type="button" onClick={() => setOpen(true)} title="履歴を開く" aria-label="履歴を開く"
          className="rounded p-2 text-gray-600 hover:bg-gray-200 dark:text-gray-300 dark:hover:bg-gray-800">
          <PanelIcon />
        </button>
        <button type="button" onClick={onNew} disabled={busy && !isEmptyCurrent} title="新しいボード" aria-label="新しいボード"
          aria-current={isEmptyCurrent ? "page" : undefined}
          className={`rounded p-2 disabled:opacity-40 ${isEmptyCurrent
            ? "bg-gray-200 text-gray-900 dark:bg-gray-700 dark:text-gray-50"
            : "text-gray-600 hover:bg-gray-200 dark:text-gray-300 dark:hover:bg-gray-800"}`}>
          <PlusIcon />
        </button>
      </nav>
    );
  }

  return (
    <nav aria-label="ボードの履歴" className="flex w-60 shrink-0 flex-col border-r border-gray-200 bg-gray-50 text-sm dark:border-gray-700 dark:bg-gray-900">
      <div className="flex items-center justify-between px-3 pt-3 pb-2">
        <span className="font-bold text-gray-700 dark:text-gray-200">ボード</span>
        <button type="button" onClick={() => setOpen(false)} title="履歴をしまう" aria-label="履歴をしまう"
          className="rounded p-1.5 text-gray-500 hover:bg-gray-200 dark:hover:bg-gray-800">
          <PanelIcon />
        </button>
      </div>
      <div className="px-2">
        {/* 新しいボード（まだ一覧に無いボード）を開いているときは、ほかのボードと同じように灰色にして「いまここ」と分かるようにする */}
        <button type="button" onClick={onNew} disabled={busy && !isEmptyCurrent}
          aria-current={isEmptyCurrent ? "page" : undefined}
          title={isEmptyCurrent ? "いま開いているボードが新しいボードです" : undefined}
          className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-2 font-medium disabled:opacity-50 disabled:hover:bg-transparent ${isEmptyCurrent
            ? "bg-gray-200 text-gray-900 dark:bg-gray-700 dark:text-gray-50"
            : "text-gray-800 hover:bg-gray-200 dark:text-gray-100 dark:hover:bg-gray-800"}`}>
          <PlusIcon />
          新しいボード
        </button>
      </div>
      {busy && (
        <p className="mx-3 mt-2 rounded bg-amber-50 px-2 py-1.5 text-xs text-amber-900">
          録音中・AIの処理中は、ほかのボードを開けません
        </p>
      )}
      {error && <p role="alert" className="mx-3 mt-2 rounded bg-red-50 px-2 py-1.5 text-xs text-red-800">{error}</p>}

      <div className="mt-2 min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        {!boards.length && (
          <p className="px-2.5 py-2 text-xs leading-relaxed text-gray-500">
            話したり入力したりすると、ボードがここに自動で保存されます
          </p>
        )}
        {groupByDate(boards, now).map((group) => (
          <section key={group.label} className="mt-3 first:mt-1">
            <h2 className="px-2.5 pb-1 text-xs font-medium text-gray-500">{group.label}</h2>
            <ul>
              {group.boards.map((board) => {
                const active = board.id === currentId;
                if (renaming === board.id) {
                  return (
                    <li key={board.id}>
                      <input
                        autoFocus
                        defaultValue={board.title}
                        aria-label="ボードの名前"
                        maxLength={80}
                        onFocus={(e) => e.currentTarget.select()}
                        onBlur={(e) => {
                          const title = e.currentTarget.value.trim();
                          if (title) onRename(board.id, title);
                          setRenaming(null);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && !e.nativeEvent.isComposing) e.currentTarget.blur();
                          if (e.key === "Escape") setRenaming(null);
                        }}
                        className="w-full rounded-lg border border-blue-500 bg-white px-2.5 py-1.5 dark:bg-gray-800"
                      />
                    </li>
                  );
                }
                return (
                  <li key={board.id} className="group/item relative">
                    <button
                      type="button"
                      onClick={() => onOpen(board.id)}
                      aria-current={active ? "page" : undefined}
                      disabled={busy && !active}
                      title={board.title}
                      className={`block w-full truncate rounded-lg py-1.5 pr-8 pl-2.5 text-left disabled:cursor-not-allowed disabled:opacity-50 ${
                        active
                          ? "bg-gray-200 font-medium text-gray-900 dark:bg-gray-700 dark:text-gray-50"
                          : "text-gray-700 hover:bg-gray-200/70 dark:text-gray-300 dark:hover:bg-gray-800"
                      }`}
                    >
                      {board.title}
                    </button>
                    <div ref={menuFor === board.id ? menuRef : undefined} className="absolute top-1 right-1">
                      <button
                        type="button"
                        aria-label={`「${board.title}」の操作`}
                        aria-expanded={menuFor === board.id}
                        onClick={() => setMenuFor(menuFor === board.id ? null : board.id)}
                        className={`flex size-6 items-center justify-center rounded text-gray-500 hover:bg-gray-300 focus-visible:opacity-100 dark:hover:bg-gray-600
                          ${menuFor === board.id || active ? "opacity-100" : "opacity-0 group-hover/item:opacity-100"}`}
                      >
                        <span aria-hidden>⋯</span>
                      </button>
                      {menuFor === board.id && (
                        <div className="absolute top-full right-0 z-20 mt-1 w-32 rounded-lg border border-gray-200 bg-white p-1 text-xs text-gray-900 shadow-lg dark:border-gray-600 dark:bg-gray-800 dark:text-gray-100">
                          <button type="button" className="block w-full rounded px-2 py-1.5 text-left hover:bg-gray-100 dark:hover:bg-gray-700"
                            onClick={() => { setMenuFor(null); setRenaming(board.id); }}>
                            名前を変更
                          </button>
                          <button type="button" disabled={busy && active}
                            className="block w-full rounded px-2 py-1.5 text-left text-red-700 hover:bg-red-50 disabled:opacity-50 dark:text-red-400 dark:hover:bg-gray-700"
                            onClick={() => {
                              setMenuFor(null);
                              if (window.confirm(`「${board.title}」を削除しますか？\n付箋・矢印・文字起こしが消え、元に戻せません。`)) onDelete(board.id);
                            }}>
                            削除
                          </button>
                        </div>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          </section>
        ))}
      </div>
    </nav>
  );
}
