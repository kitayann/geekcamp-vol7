"use client";

import Image from "next/image";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import {
  Board, sectionIndexOf, sectionLabel, type BoardLayout, type BoardSection,
} from "@/components/board/Board";
import { BoardHistory } from "@/components/history/BoardHistory";
import { useMicCapture } from "@/hooks/useMicCapture";
import { useSpeech } from "@/hooks/useSpeech";
import { analyzeChunk, groupSentences, splitAnalyzeLine, transcribeFile, withPeriod } from "@/lib/api";
import { deleteBoard, listBoards, loadBoard, saveBoard, saveSummary, type BoardSummary } from "@/lib/boardStore";
import {
  MAX_AUDIO_BYTES, MAX_CARD_TEXT_LENGTH, RELATION_COLORS, RELATION_LABELS, RelationType, type Card, type Link,
} from "@/lib/schema";

type TranscriptLine = {
  id: string;
  from: "mic" | "file" | "typed";
  text: string;
  original?: string;
  suggestion?: string;
};

type FailedChunk = {
  text: string;
  lineIds: string[];
  mic: boolean;
  retrying?: boolean;
};

type FailedRebuild = { lineIds: string[]; message: string };
type FileAnalysis = { name: string; sentenceCount: number; failedIds: string[] };
type BoardCard = Card & { lineIds: string[]; order: number };
type CardAction = { card: Card; kind: "edit" | "delete"; error?: string };
/** 矢印の修正：既存の矢印を直すか、ドラッグでつないだ新しい矢印の種類を選ぶ */
type LinkAction = { id: string } | { from: string; to: string };
const REBUILD_INTERVAL_MS = 60_000;
const MAX_PARALLEL_MIC_CHUNKS = 3;

const linkPair = (from: string, to: string) => JSON.stringify([from, to].sort());
const SAVE_DELAY_MS = 400; // 変更がこれだけ落ち着いたらブラウザに保存する
const LAST_BOARD_KEY = "nodify:last-board";

/** ブラウザに保存するボード1枚分 */
type SavedBoard = {
  version: 1;
  cards: BoardCard[];
  links: Link[];
  lines: TranscriptLine[];
  manualCards: BoardCard[]; // 手を加えた付箋（再構築で作り直さない）
  manualLinkPairs?: string[]; // 手で直した矢印の2枚の組（AIに上書きさせない。古い保存には無い）
  layout: BoardLayout;
  sections?: BoardSection[]; // 「ここから新しく始める」の区切り（古い保存には無い）
  /** AIの分析に失敗した区間と、再構築の失敗（開き直しても再分析できるように。古い保存には無い） */
  failedChunks?: Record<string, FailedChunk>;
  failedRebuild?: FailedRebuild | null;
};

function parseSaved(value: unknown): SavedBoard | undefined {
  const data = value as Partial<SavedBoard> | undefined;
  if (data?.version !== 1) return undefined;
  if (![data.cards, data.links, data.lines, data.manualCards].every(Array.isArray) || !data.layout) return undefined;
  return data as SavedBoard;
}

/** 一覧に出す名前：いちばん初めの付箋、なければ初めの文 */
function autoTitle(data: SavedBoard) {
  const text = data.cards[0]?.text ?? data.lines[0]?.text ?? "";
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine ? oneLine.slice(0, 40) : "無題のボード";
}

/** 文の番号（「line-12」なら 12）。区切りは、この番号で前後を決める */
const lineNumber = (id: string) => Number(id.slice("line-".length));

/** 「line-12」のような連番のIDから、次に使う番号を出す */
function nextSeq(ids: string[], prefix: string) {
  return ids.reduce((next, id) => {
    const n = id.startsWith(prefix) ? Number(id.slice(prefix.length)) : NaN;
    return Number.isInteger(n) ? Math.max(next, n + 1) : next;
  }, 0);
}

const newBoardId = () => `board-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

function rememberBoard(id: string | null) {
  try {
    if (id) localStorage.setItem(LAST_BOARD_KEY, id);
    else localStorage.removeItem(LAST_BOARD_KEY);
  } catch {
    // 保存できなくても、次に開いたとき新しいボードになるだけ
  }
}

/**
 * 保存したボードの一覧（左）と、開いているボード（右）
 * ボードを切り替えると Workspace を作り直すので、録音やAIの処理は切り替えのたびに初めからになる
 */
export default function Home() {
  const [boards, setBoards] = useState<BoardSummary[] | null>(null);
  const [current, setCurrent] = useState<{ id: string; saved?: SavedBoard } | null>(null);
  const [busy, setBusy] = useState(false);
  const [storageError, setStorageError] = useState<string | null>(null);
  const boardsRef = useRef<BoardSummary[]>([]);
  const deletedRef = useRef(new Set<string>());
  const currentIdRef = useRef<string | null>(null); // いま開いているボード（保存の待ち時間中に切り替わっても正しく判定する）
  const loadSeqRef = useRef(0); // ボードの読み込みの番号（最後に選んだボードの結果だけ使う）
  const flushSaveRef = useRef<() => void>(() => {}); // 開いているボードの、待っている保存をすぐ書く

  /** ボードを切り替える。前のボードの待っている保存は、切り替える前に書く */
  const show = useCallback((next: { id: string; saved?: SavedBoard }) => {
    flushSaveRef.current();
    currentIdRef.current = next.id;
    setCurrent(next);
    rememberBoard(next.saved ? next.id : null);
  }, []);

  const updateBoards = useCallback((update: (list: BoardSummary[]) => BoardSummary[]) => {
    boardsRef.current = update(boardsRef.current);
    setBoards(boardsRef.current);
  }, []);

  // 前回開いていたボードを開く（なければ新しいボード）
  useEffect(() => {
    let cancelled = false;
    (async () => {
      let list: BoardSummary[] = [];
      let opened: { id: string; saved?: SavedBoard } = { id: newBoardId() };
      try {
        list = await listBoards();
        const last = localStorage.getItem(LAST_BOARD_KEY);
        const saved = list.some(({ id }) => id === last) ? parseSaved(await loadBoard(last!)) : undefined;
        if (saved) opened = { id: last!, saved };
      } catch {
        if (!cancelled) setStorageError("保存したボードを読み込めませんでした");
      }
      if (cancelled) return;
      updateBoards(() => list);
      currentIdRef.current = opened.id;
      setCurrent(opened);
    })();
    return () => { cancelled = true; };
  }, [updateBoards]);

  const save = useCallback((id: string, data: SavedBoard) => {
    if (deletedRef.current.has(id)) return;
    const existing = boardsRef.current.find((board) => board.id === id);
    if (!existing && !data.lines.length && !data.cards.length) return; // 空のボードは一覧に増やさない
    const now = Date.now();
    const summary: BoardSummary = {
      id,
      title: existing?.titleEdited ? existing.title : autoTitle(data),
      titleEdited: existing?.titleEdited ?? false,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    updateBoards((list) => [summary, ...list.filter((board) => board.id !== id)]);
    // 切り替えたあとに前のボードの保存が走っても、「最後に開いたボード」は今のボードのままにする
    if (id === currentIdRef.current) rememberBoard(id);
    saveBoard(summary, data).then(
      () => setStorageError(null),
      () => setStorageError("ボードを保存できませんでした（ブラウザの保存領域がいっぱいかもしれません）"),
    );
  }, [updateBoards]);

  const openBoard = async (id: string) => {
    if (busy || id === current?.id) return;
    const seq = ++loadSeqRef.current;
    try {
      const saved = parseSaved(await loadBoard(id));
      if (seq !== loadSeqRef.current) return; // 読み込み中に、別のボードが選ばれた
      if (!saved) throw new Error("broken");
      show({ id, saved });
    } catch {
      if (seq === loadSeqRef.current) setStorageError("ボードを開けませんでした");
    }
  };

  const newBoard = () => {
    if (busy || !boardsRef.current.some(({ id }) => id === currentIdRef.current)) return; // すでに新しいボードを開いている
    loadSeqRef.current++;
    show({ id: newBoardId() });
  };

  const renameBoard = (id: string, title: string) => {
    const board = boardsRef.current.find((item) => item.id === id);
    if (!board || board.title === title) return;
    const next = { ...board, title, titleEdited: true };
    updateBoards((list) => list.map((item) => item.id === id ? next : item));
    saveSummary(next).catch(() => setStorageError("名前を保存できませんでした"));
  };

  const removeBoard = (id: string) => {
    if (busy && id === current?.id) return;
    deletedRef.current.add(id);
    updateBoards((list) => list.filter((board) => board.id !== id));
    deleteBoard(id).catch(() => setStorageError("ボードを削除できませんでした"));
    if (id === current?.id) {
      loadSeqRef.current++;
      show({ id: newBoardId() });
    }
  };

  if (!boards || !current) {
    return <div className="flex h-screen items-center justify-center text-sm text-gray-500">読み込み中…</div>;
  }
  const currentId = current.id;
  return (
    <div className="flex h-screen">
      <BoardHistory
        boards={boards}
        currentId={currentId}
        busy={busy}
        error={storageError}
        onOpen={(id) => void openBoard(id)}
        onNew={newBoard}
        onRename={renameBoard}
        onDelete={removeBoard}
      />
      <Workspace
        key={currentId}
        saved={current.saved}
        onSave={(data) => save(currentId, data)}
        onBusyChange={setBusy}
        flushSaveRef={flushSaveRef}
      />
    </div>
  );
}

function associateCards(cards: Card[], lineIds: string[]): BoardCard[] {
  return cards.map((card) => {
    const sourceId = lineIds[card.sourceLineIndex ?? 0] ?? lineIds[0];
    return { ...card, lineIds, order: sourceId ? Number(sourceId.slice("line-".length)) : Infinity };
  });
}

/**
 * 3人の部品（音声・ボード・API）をつなぐページ
 * 流れ：
 *   マイク → useMicCapture（マイク選択・音量の持ち上げ）
 *          → useSpeech（ブラウザの音声認識）が話の切れ目で区切る ─┐
 *   録音ファイル → /api/transcribe（Gemini）──────────────────┴→ /api/analyze（Geminiで文脈理解）→ Board
 */
function Workspace({ saved, onSave, onBusyChange, flushSaveRef }: {
  saved?: SavedBoard;
  /** 中身が変わったとき（少し待ってまとめて呼ぶ） */
  onSave: (data: SavedBoard) => void;
  /** 録音中・AIの処理中か（その間はほかのボードに切り替えない） */
  onBusyChange: (busy: boolean) => void;
  /** 待っている保存をすぐ書く関数を、ここに入れる（ボードを切り替える前に呼ばれる） */
  flushSaveRef: RefObject<() => void>;
}) {
  const [initial] = useState(() => ({
    cards: saved?.cards ?? [], links: saved?.links ?? [], lines: saved?.lines ?? [], sections: saved?.sections ?? [],
    failedChunks: saved?.failedChunks ?? {}, failedRebuild: saved?.failedRebuild ?? null,
  }));
  const [cards, setCards] = useState<BoardCard[]>(initial.cards);
  const [links, setLinks] = useState<Link[]>(initial.links);
  const [cardAction, setCardAction] = useState<CardAction | null>(null);
  const [linkAction, setLinkAction] = useState<LinkAction | null>(null);
  const [pending, setPending] = useState(0);
  const [cardJobs, setCardJobs] = useState(0); // pending のうち、付箋を作る分析（矢印だけの見直しは含めない）
  const [apiError, setApiError] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [lines, setLines] = useState<TranscriptLine[]>(initial.lines);
  const [sections, setSections] = useState<BoardSection[]>(initial.sections);
  const [fileStatus, setFileStatus] = useState<string | FileAnalysis | null>(null);
  const [fileBusy, setFileBusy] = useState(false);
  const [failedChunks, setFailedChunks] = useState<Record<string, FailedChunk>>(initial.failedChunks);
  const [failedRebuild, setFailedRebuild] = useState<FailedRebuild | null>(initial.failedRebuild);
  const [failedRelations, setFailedRelations] = useState<Record<string, { cardIds: string[]; message: string; retry: () => void }>>({});
  const [tab, setTab] = useState<"transcript" | "relations">("transcript");
  const [copyStatus, setCopyStatus] = useState("");
  const [geminiAvailable, setGeminiAvailable] = useState<boolean | null>(null);
  const [sensitivity, setSensitivity] = useState(0.5);
  const [micId, setMicId] = useState(""); // 空なら既定のマイク
  const [micStarting, setMicStarting] = useState(false);
  const [micSwitching, setMicSwitching] = useState(false);
  const [micNotice, setMicNotice] = useState<string | null>(null);
  const micStartingRef = useRef(false);
  const cardsRef = useRef<BoardCard[]>(initial.cards);
  const openCardIdRef = useRef<string | null>(null);
  const linksRef = useRef<Link[]>(initial.links);
  const manualCardsRef = useRef(new Map<string, BoardCard>(saved?.manualCards.map((card) => [card.id, card])));
  const manualLinkPairsRef = useRef(new Set<string>(saved?.manualLinkPairs));
  const rebuiltLinesRef = useRef(new Set<string>());
  const queueRef = useRef<Promise<unknown>>(Promise.resolve());
  const rebuildBarrierRef = useRef<Promise<unknown>>(Promise.resolve());
  const activeMicChunksRef = useRef(new Map<string, { lineIds: string[]; job: Promise<boolean> }>());
  const runningMicChunksRef = useRef(new Set<Promise<boolean>>());
  const linesRef = useRef<TranscriptLine[]>(initial.lines);
  const lineSeqRef = useRef(nextSeq(initial.lines.map(({ id }) => id), "line-"));
  const linkSeqRef = useRef(nextSeq(initial.links.map(({ id }) => id), "link-manual-"));
  const analysisScopeRef = useRef<AbortController | null>(null);
  const layoutRef = useRef<BoardLayout>(saved?.layout ?? { positions: {}, colors: {} });
  const sectionsRef = useRef<BoardSection[]>(initial.sections);

  /* ---------- ブラウザへの保存 ---------- */
  const onSaveRef = useRef(onSave);
  useEffect(() => { onSaveRef.current = onSave; }, [onSave]);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const failuresRef = useRef({ chunks: initial.failedChunks, rebuild: initial.failedRebuild });
  const saveNow = useCallback(() => {
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = null;
    onSaveRef.current({
      version: 1,
      cards: cardsRef.current,
      links: linksRef.current,
      lines: linesRef.current,
      manualCards: [...manualCardsRef.current.values()],
      manualLinkPairs: [...manualLinkPairsRef.current],
      layout: layoutRef.current,
      sections: sectionsRef.current,
      // 再分析の途中だった区間も、失敗したままの区間として残す
      failedChunks: Object.fromEntries(Object.entries(failuresRef.current.chunks)
        .map(([id, { text, lineIds, mic }]) => [id, { text, lineIds, mic }])),
      failedRebuild: failuresRef.current.rebuild,
    });
  }, []);
  const scheduleSave = useCallback(() => {
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(saveNow, SAVE_DELAY_MS);
  }, [saveNow]);
  useEffect(() => {
    failuresRef.current = { chunks: failedChunks, rebuild: failedRebuild };
    const unchanged = cards === initial.cards && links === initial.links && lines === initial.lines
      && sections === initial.sections && failedChunks === initial.failedChunks && failedRebuild === initial.failedRebuild;
    if (unchanged) return; // 開いただけでは保存しない
    scheduleSave();
  }, [cards, links, lines, sections, failedChunks, failedRebuild, initial, scheduleSave]);
  // 待っている保存は、ページを閉じる・ほかのボードに切り替えるときにすぐ書く
  useEffect(() => {
    const flushPending = () => { if (saveTimerRef.current) saveNow(); };
    flushSaveRef.current = flushPending;
    window.addEventListener("pagehide", flushPending);
    return () => {
      window.removeEventListener("pagehide", flushPending);
      flushPending();
      flushSaveRef.current = () => {};
    };
  }, [saveNow, flushSaveRef]);
  const changeLayout = useCallback((layout: BoardLayout) => {
    layoutRef.current = layout;
    scheduleSave();
  }, [scheduleSave]);

  const updateCards = useCallback((next: BoardCard[]) => {
    cardsRef.current = next.sort((a, b) => a.order - b.order);
    setCards(cardsRef.current);
  }, []);
  const updateLinks = useCallback((next: Link[]) => {
    const liveIds = new Set(cardsRef.current.map(({ id }) => id));
    linksRef.current = next.filter(({ from, to }) => liveIds.has(from) && liveIds.has(to));
    setLinks(linksRef.current);
  }, []);

  const clearRelationFailure = useCallback((id: string) => {
    setFailedRelations((previous) => {
      if (!(id in previous)) return previous;
      const next = { ...previous };
      delete next[id];
      return next;
    });
  }, []);

  const copyTranscript = async () => {
    const text = linesRef.current.map((line) => line.text).join("\n");
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopyStatus("全文をコピーしました");
    } catch {
      setCopyStatus("コピーできませんでした");
    }
  };

  useEffect(() => {
    const scope = new AbortController();
    analysisScopeRef.current = scope;
    return () => scope.abort();
  }, []);

  const connectSection = useCallback(async function connectSection(sectionIds: string[]) {
    const signal = analysisScopeRef.current?.signal;
    if (!signal || signal.aborted) return;
    const key = `section-${sectionIds[0]}`;
    clearRelationFailure(key);
    await rebuildBarrierRef.current;
    if (signal.aborted) return;

    const ids = new Set(sectionIds);
    const board = cardsRef.current;
    const first = board.findIndex(({ id }) => ids.has(id));
    if (first === -1) return;
    const section = board.filter(({ id }) => ids.has(id));
    const before = board.slice(0, first).slice(-15);
    const after = board.slice(first + 1).filter(({ id }) => !ids.has(id)).slice(0, 15);
    if (!before.length && !after.length) return;
    const snapshot = new Map([...section, ...before, ...after].map((card) => [card.id, card]));
    const forRequest = ({ id, text }: Card) => ({ id, text });

    setPending((n) => n + 1);
    try {
      const { links } = await analyzeChunk({
        mode: "connect-sections", sectionCards: section.map(forRequest), before: before.map(forRequest), after: after.map(forRequest),
      }, signal);
      if (signal.aborted) return;
      const live = new Map(cardsRef.current.map((card) => [card.id, card]));
      const used = new Set(linksRef.current.map(({ from, to }) => linkPair(from, to)));
      const added = links.filter(({ from, to }) => {
        const pair = linkPair(from, to);
        if (used.has(pair) || manualLinkPairsRef.current.has(pair)) return false;
        if (live.get(from) !== snapshot.get(from) || live.get(to) !== snapshot.get(to)) return false;
        used.add(pair);
        return true;
      });
      if (added.length) updateLinks([...linksRef.current, ...added]);
    } catch {
      if (!signal.aborted && cardsRef.current.some(({ id }) => ids.has(id))) {
        setFailedRelations((previous) => ({ ...previous, [key]: {
          cardIds: sectionIds,
          message: "録音区間をつなぐ矢印の分析に失敗しました。",
          retry: () => void connectSection(sectionIds),
        } }));
      }
    } finally {
      if (!signal.aborted) setPending((n) => n - 1);
    }
  }, [clearRelationFailure, updateLinks]);

  /** 文字起こし欄に文を足し、それぞれのidを返す */
  const addLines = useCallback((from: TranscriptLine["from"], texts: string[]) => {
    const added = texts.map((text) => ({ id: `line-${lineSeqRef.current++}`, from, text }));
    linesRef.current = [...linesRef.current, ...added];
    setLines(linesRef.current);
    return added.map((l) => l.id);
  }, []);

  // Geminiのキーがあるか（文脈理解と録音ファイルの文字起こしに使う）
  useEffect(() => {
    fetch("/api/transcribe/status")
      .then((r) => r.json())
      .then(({ available }: { available: boolean }) => setGeminiAvailable(available))
      .catch(() => setGeminiAvailable(false));
  }, []);

  /**
   * 区切った文をAIに送る。前の結果を踏まえて関係を判断できるよう、1つずつ順番に処理する
   * lineIds は Gemini の補正候補を元の文字起こし行に対応させる
   */
  const handleChunk = useCallback((text: string, lineIds: string[], mic = false, retry = false) => {
    const signal = analysisScopeRef.current?.signal;
    if (!signal || signal.aborted) return Promise.resolve(false);
    const id = lineIds[0];
    const active = mic ? activeMicChunksRef.current.get(id) : undefined;
    if (active) return active.job;
    if (retry) setFailedChunks((prev) => ({ ...prev, [id]: { text, lineIds, mic, retrying: true } }));
    setPending((n) => n + 1);
    setCardJobs((n) => n + 1);
    const analyze = async () => {
      if (signal.aborted) return false;
      try {
        if (lineIds.length && lineIds.every((lineId) => rebuiltLinesRef.current.has(lineId))) return true;
        setApiError(null);
        const recent = mic ? [] : cardsRef.current.slice(-15);
        const recentCards = recent.map(({ id, text }) => ({ id, text }));
        const ids = lineIds.slice(0, 30);
        const byId = new Map(linesRef.current.map((l) => [l.id, l]));
        const lineTexts = ids.map((id) => byId.get(id)?.text ?? "").filter(Boolean);
        const res = await analyzeChunk({
          chunk: text,
          lines: lineTexts.length === ids.length && ids.length ? lineTexts : undefined,
          recentCards,
        }, signal);
        if (signal.aborted) return false;
        const generated = associateCards(res.cards, lineIds);
        const staleIds = new Set(recent.filter((card) => !cardsRef.current.includes(card)).map(({ id }) => id));
        updateCards([...cardsRef.current, ...generated]);
        updateLinks([...linksRef.current, ...res.links.filter(({ from, to }) => !staleIds.has(from) && !staleIds.has(to))]);
        if (mic && generated.length) void connectSection(generated.map(({ id }) => id));
        if (res.corrections.length && lineTexts.length === ids.length) {
          const fixes = new Map(res.corrections.map((c) => [ids[c.index], c.text]));
          linesRef.current = linesRef.current.map((l) =>
            fixes.has(l.id) ? { ...l, suggestion: fixes.get(l.id) } : l,
          );
          setLines(linesRef.current);
        }
        if (retry) {
          setFailedChunks((prev) => {
            const next = { ...prev };
            delete next[id];
            return next;
          });
        }
        return true;
      } catch (e) {
        if (signal.aborted) return false;
        setApiError(e instanceof Error ? e.message : String(e));
        if (id) setFailedChunks((prev) => ({ ...prev, [id]: { text, lineIds, mic } }));
        return false;
      } finally {
        if (!signal.aborted) {
          setPending((n) => n - 1);
          setCardJobs((n) => n - 1);
        }
      }
    };
    if (!mic) {
      const job = queueRef.current.then(analyze);
      queueRef.current = job;
      return job;
    }

    const running = runningMicChunksRef.current;
    const chunks = activeMicChunksRef.current;
    const job = (async () => {
      while (running.size >= MAX_PARALLEL_MIC_CHUNKS) await Promise.race(running);
      const request = analyze();
      running.add(request);
      try {
        return await request;
      } finally {
        running.delete(request);
        chunks.delete(id);
      }
    })();
    chunks.set(id, { lineIds, job });
    return job;
  }, [connectSection, updateCards, updateLinks]);

  const rebuild = useCallback((lineIds: string[]) => {
    const signal = analysisScopeRef.current?.signal;
    if (!lineIds.length || !signal || signal.aborted) return;
    const selected = new Set(lineIds);
    const overlaps = (ids: string[]) => ids.some((id) => selected.has(id));
    const summaries = [...activeMicChunksRef.current.values()].filter(({ lineIds }) => overlaps(lineIds));
    setPending((n) => n + 1);
    setCardJobs((n) => n + 1);
    const job = queueRef.current.then(async () => {
      try {
        await Promise.all(summaries.map(({ job }) => job));
        const manual = manualCardsRef.current;
        while (!signal.aborted) {
          const byId = new Map(linesRef.current.map((line) => [line.id, line.text]));
          const lines = lineIds.map((id) => byId.get(id)!);
          const openCard = cardsRef.current.find(({ id }) => id === openCardIdRef.current);
          const handled = [...manual.values()].filter((card) => overlaps(card.lineIds));
          if (openCard && !manual.has(openCard.id) && overlaps(openCard.lineIds)) handled.push(openCard);
          const handledIds = new Set(handled.map(({ id }) => id));
          const keep = (card: BoardCard) => manual.has(card.id) || card.id === openCard?.id || !overlaps(card.lineIds);
          const retained = cardsRef.current.filter(keep).slice(-5000);
          const res = await analyzeChunk({
            mode: "rebuild",
            lines,
            recentCards: retained.map(({ id, text }) => ({ id, text })),
            manuallyHandled: handled.map(({ text, source }) => ({ text, source })),
          }, signal);
          if (signal.aborted) return;
          // 分析中に操作を始めた付箋も、再構築の指示に渡す。
          const wasOmitted = (card: BoardCard) => overlaps(card.lineIds) && !handledIds.has(card.id);
          if ([...manual.values()].some(wasOmitted) ||
              cardsRef.current.some((card) => card.id === openCardIdRef.current && wasOmitted(card))) continue;

          const generated = associateCards(res.cards, lineIds).filter((card) =>
            !handled.some((prior) => prior.text === card.text && (prior.order === card.order || prior.source === card.source)),
          );
          const kept = cardsRef.current.filter(keep);
          const keptIds = new Set(kept.map(({ id }) => id));
          const staleIds = new Set(retained.filter((card) => !kept.includes(card)).map(({ id }) => id));
          updateCards([...kept, ...generated]);
          updateLinks([
            ...linksRef.current.filter((link) => keptIds.has(link.from) && keptIds.has(link.to)),
            ...res.links.filter(({ from, to }) => !staleIds.has(from) && !staleIds.has(to)),
          ]);
          lineIds.forEach((id) => rebuiltLinesRef.current.add(id));
          setFailedChunks((previous) => Object.fromEntries(
            Object.entries(previous).filter(([, chunk]) => !chunk.lineIds.every((id) => selected.has(id))),
          ));
          setFailedRebuild((previous) => previous?.lineIds.every((id) => selected.has(id)) ? null : previous);
          return;
        }
      } catch (e) {
        if (signal.aborted) return;
        setFailedRebuild({ lineIds, message: e instanceof Error ? e.message : String(e) });
      } finally {
        if (!signal.aborted) {
          setPending((n) => n - 1);
          setCardJobs((n) => n - 1);
        }
      }
    });
    queueRef.current = job;
    rebuildBarrierRef.current = job;
  }, [updateCards, updateLinks]);

  /** 区切りをまたいで付箋が混ざらないよう、区切りごとに分けて作り直す */
  const rebuildBySection = useCallback((lineIds: string[]) => {
    const parts = new Map<number, string[]>();
    for (const id of lineIds) {
      const index = sectionIndexOf(sectionsRef.current, lineNumber(id));
      parts.set(index, [...(parts.get(index) ?? []), id]);
    }
    for (const part of parts.values()) rebuild(part);
  }, [rebuild]);

  const openCardAction = useCallback((id: string, kind: CardAction["kind"]) => {
    const card = cardsRef.current.find((item) => item.id === id);
    if (card) {
      openCardIdRef.current = id;
      setCardAction({ card, kind });
    }
  }, []);

  const closeCardAction = () => {
    openCardIdRef.current = null;
    setCardAction(null);
  };

  /** 手を加えた付箋は、録音後の再構築でAIに作り直されないようにする */
  const markManual = useCallback((ids: string[]) => {
    for (const id of ids) {
      const card = cardsRef.current.find((item) => item.id === id);
      if (card && !manualCardsRef.current.has(id)) manualCardsRef.current.set(id, card);
    }
  }, []);

  const connectCards = useCallback((from: string, to: string) => {
    const existing = linksRef.current.find((link) =>
      (link.from === from && link.to === to) || (link.from === to && link.to === from));
    setLinkAction(existing ? { id: existing.id } : { from, to });
  }, []);

  /** 矢印を保存する（type が null なら削除）。手で直した矢印は確定（実線）にする */
  const saveLink = (action: LinkAction, from: string, to: string, type: RelationType | null) => {
    manualLinkPairsRef.current.add(linkPair(from, to));
    const others = linksRef.current.filter((link) => !("id" in action) || link.id !== action.id);
    if (type) {
      // 同じ2枚の間の矢印は1本にまとめる
      const rest = others.filter((link) =>
        !((link.from === from && link.to === to) || (link.from === to && link.to === from)));
      const id = "id" in action ? action.id : `link-manual-${linkSeqRef.current++}`;
      updateLinks([...rest, { id, from, to, type, status: "confirmed" }]);
    } else {
      updateLinks(others);
    }
    markManual([from, to]);
    setLinkAction(null);
  };

  const reviewCardLinks = async (card: BoardCard, previousText: string) => {
    const signal = analysisScopeRef.current?.signal;
    if (!signal || signal.aborted || !cardsRef.current.includes(card)) return;
    const { id, text } = card;
    const key = `card-${id}`;
    clearRelationFailure(key);
    const incident = linksRef.current.filter((link) => link.from === id || link.to === id);
    const neighborIds = new Set(incident.map((link) => link.from === id ? link.to : link.from));
    const neighbors = cardsRef.current.filter((item) => neighborIds.has(item.id));
    if (!neighbors.length) return;

    setPending((n) => n + 1);
    try {
      const { links } = await analyzeChunk({
        mode: "review-links", card: { id, text }, previousText,
        neighbors: neighbors.map(({ id, text }) => ({ id, text })), links: incident,
      }, signal);
      if (signal.aborted || !cardsRef.current.includes(card)) return;
      const currentLinks = linksRef.current;
      const replaceable = new Set<string>();
      for (const neighbor of neighbors) {
        if (!cardsRef.current.includes(neighbor)) continue;
        const pair = linkPair(id, neighbor.id);
        const before = incident.filter(({ from, to }) => linkPair(from, to) === pair);
        const current = currentLinks.filter(({ from, to }) => linkPair(from, to) === pair);
        if (before.length === current.length && before.every((link) => current.includes(link))) replaceable.add(pair);
      }
      updateLinks([
        ...currentLinks.filter(({ from, to }) => !replaceable.has(linkPair(from, to))),
        ...links.filter(({ from, to }) => replaceable.has(linkPair(from, to))),
      ]);
    } catch {
      if (!signal.aborted && cardsRef.current.includes(card)) {
        setFailedRelations((previous) => ({ ...previous, [key]: {
          cardIds: [id],
          message: "編集した付箋の矢印を見直せませんでした。",
          retry: () => void reviewCardLinks(card, previousText),
        } }));
      }
    } finally {
      if (!signal.aborted) setPending((n) => n - 1);
    }
  };

  const applyCardAction = (action: CardAction, text: string) => {
    const id = action.card.id;
    const card = cardsRef.current.find((item) => item.id === id);
    if (!card) {
      setCardAction({ ...action, error: "再構築で付箋が入れ替わりました。ボードから選び直してください。" });
      return;
    }
    if (action.kind === "edit" && (!text || text.length > MAX_CARD_TEXT_LENGTH)) {
      setCardAction({ ...action, error: `付箋の内容を1〜${MAX_CARD_TEXT_LENGTH}文字で入力してください。` });
      return;
    }
    closeCardAction();
    if (action.kind === "edit" && text === card.text) return;
    markManual([id]);
    if (action.kind === "delete") {
      clearRelationFailure(`card-${id}`);
      updateCards(cardsRef.current.filter((item) => item.id !== id));
      updateLinks(linksRef.current);
      return;
    }
    const edited = { ...card, text };
    updateCards(cardsRef.current.map((item) => item.id === id ? edited : item));
    void reviewCardLinks(edited, card.text);
  };

  const reviewSuggestion = (id: string, apply: boolean) => {
    linesRef.current = linesRef.current.map((line) => {
      if (line.id !== id || !line.suggestion) return line;
      if (!apply) return { ...line, suggestion: undefined };
      return { ...line, text: line.suggestion, original: line.original ?? line.text, suggestion: undefined };
    });
    setLines(linesRef.current);
  };

  /* ---------- マイク（ブラウザの音声認識） ---------- */
  // 文字起こし欄に出した文のidを、AIに送るまで順にためておく
  const micLineIdsRef = useRef<string[]>([]);
  const sessionRef = useRef<{ lineIds: string[]; windowStart: number } | null>(null);
  const speech = useSpeech({
    onLine: (text) => {
      const ids = addLines("mic", [text]);
      micLineIdsRef.current.push(...ids);
      sessionRef.current?.lineIds.push(...ids);
    },
    onChunk: (text, sentences) => void handleChunk(text, micLineIdsRef.current.splice(0, sentences.length), true),
    onFinish: () => {
      const session = sessionRef.current;
      sessionRef.current = null;
      if (session) rebuildBySection(session.lineIds);
    },
  });
  const { flush } = speech;

  /* ---------- マイクの音の処理（マイク選択・音量の持ち上げ・音量メーター） ---------- */
  const mic = useMicCapture({ sensitivity, deviceId: micId });
  const { stop: stopMic } = mic;

  const recording = speech.listening;
  const busy = recording || micStarting || fileBusy || pending > 0;
  useEffect(() => onBusyChange(busy), [busy, onBusyChange]);
  const startRecording = async () => {
    if (micStartingRef.current || recording) return;
    micStartingRef.current = true;
    setMicStarting(true);
    setApiError(null);
    try {
      const track = await mic.start();
      if (track && track.readyState === "live") {
        sessionRef.current = { lineIds: [], windowStart: 0 };
        if (!speech.start(track)) stopMic();
      }
    } finally {
      micStartingRef.current = false;
      setMicStarting(false);
    }
  };
  /** マイクを選ぶ。録音中なら、録音を止めずにその場で差し替える */
  const changeMic = async (id: string) => {
    if (!recording) {
      setMicId(id);
      return;
    }
    setMicNotice(null); // 前の切り替えのお知らせは消す
    setMicSwitching(true);
    let switched = false;
    try {
      switched = await mic.switchDevice(id);
    } finally {
      setMicSwitching(false); // 失敗・時間切れでも、マイクの選択欄をまた使えるようにする
    }
    if (!switched) return;
    setMicId(id);
    const index = mic.devices.findIndex((d) => d.deviceId === id);
    const name = id ? mic.devices[index]?.label || `マイク ${index + 1}` : "既定のマイク";
    setMicNotice(`マイクを「${name}」に切り替えました。切り替えた瞬間の発言は、文字にならないことがあります。`);
  };
  useEffect(() => {
    if (!micNotice) return;
    const timer = setTimeout(() => setMicNotice(null), 8000);
    return () => clearTimeout(timer);
  }, [micNotice]);

  // エラーなどで音声認識が止まったら、マイクも閉じる
  const wasListening = useRef(false);
  useEffect(() => {
    if (wasListening.current && !speech.listening) stopMic();
    wasListening.current = speech.listening;
  }, [speech.listening, stopMic]);

  useEffect(() => {
    if (!recording) return;
    const timer = setInterval(() => {
      const session = sessionRef.current;
      if (!session) return;
      flush();
      rebuildBySection(session.lineIds.slice(session.windowStart));
      session.windowStart = session.lineIds.length;
    }, REBUILD_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [recording, flush, rebuildBySection]);

  /* ---------- 「ここから新しく始める」の区切り ---------- */
  const updateSections = useCallback((next: BoardSection[]) => {
    sectionsRef.current = next;
    setSections(next);
  }, []);
  const lastLine = lines.at(-1);
  // 前の区切りから1文も無いうちは、もう一度区切れない
  const canStartSection = !!lastLine && lineNumber(lastLine.id) >= (sections.at(-1)?.start ?? 0);
  const startSection = () => {
    if (!canStartSection) return;
    if (recording) {
      // ここまでに話した分を先にAIへ送り、前の区切りの付箋として作り終える
      flush();
      const session = sessionRef.current;
      if (session) {
        rebuildBySection(session.lineIds.slice(session.windowStart));
        session.windowStart = session.lineIds.length;
      }
    }
    const now = Date.now();
    updateSections([...sectionsRef.current, { id: `section-${now.toString(36)}`, start: lineSeqRef.current, createdAt: now }]);
  };
  const removeSection = useCallback((id: string) => {
    updateSections(sectionsRef.current.filter((section) => section.id !== id));
  }, [updateSections]);
  const cardSections = useMemo(() => new Map(cards.map((card) => {
    const number = Number.isFinite(card.order) ? card.order : lineNumber(card.lineIds[0] ?? "");
    return [card.id, Number.isFinite(number) ? sectionIndexOf(sections, number) : sections.length];
  })), [cards, sections]);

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
        const segments = sentences.flatMap(splitAnalyzeLine).map((s) => s.trim()).filter(Boolean);
        const ids = addLines("file", segments);
        const groups = groupSentences(segments);
        const failedIds: string[] = [];
        for (const [i, group] of groups.entries()) {
          setFileStatus(`「${file.name}」の文脈を分析中… ${i + 1} / ${groups.length}`);
          const lineIds = group.map((n) => ids[n]);
          const succeeded = await handleChunk(group.map((n) => withPeriod(segments[n])).join(""), lineIds);
          if (!succeeded) failedIds.push(lineIds[0]);
        }
        setFileStatus({ name: file.name, sentenceCount: sentences.length, failedIds });
      } catch (e) {
        setFileStatus(null);
        setApiError(e instanceof Error ? e.message : String(e));
      } finally {
        setFileBusy(false);
      }
    },
    [addLines, handleChunk],
  );

  const interim = speech.interim;
  // 付箋を作っている途中か：文字起こしが始まった（話している途中の文が出た）ところから、
  // 文がAIに送られて付箋になるまで（編集した付箋の矢印の見直しなど、付箋を作らない処理は除く）
  const generating = (recording && (interim !== "" || speech.queued > 0)) || cardJobs > 0;
  const error = speech.error ?? mic.error ?? apiError;
  const failedFileChunks = typeof fileStatus === "object" && fileStatus
    ? fileStatus.failedIds.filter((id) => failedChunks[id]).length
    : 0;
  const fileMessage = typeof fileStatus === "string" || !fileStatus
    ? fileStatus
    : failedFileChunks > 0
      ? `「${fileStatus.name}」で分析に失敗した区間が${failedFileChunks}件あります。文字起こし欄から再分析できます。`
      : `「${fileStatus.name}」の分析が終わりました（${fileStatus.sentenceCount}文）`;

  return (
    <main className="flex h-full min-w-0 flex-1 flex-col">
      <header className="flex flex-wrap items-center gap-3 border-b border-gray-200 px-4 py-3 dark:border-gray-700">
        <div className="flex basis-full flex-wrap items-center gap-x-3 gap-y-1">
          <h1 className="relative h-[42px] w-[116px] shrink-0 overflow-hidden rounded">
            <Image
              src="/nodify-logo.png"
              alt="Nodify"
              width={150}
              height={50}
              loading="eager"
              className="absolute -top-[5px] -left-[17px] max-w-none"
            />
          </h1>
          <span className="text-sm text-gray-500">話の切れ目で自動でAIに送信</span>
          {pending > 0 && <span className="text-sm text-gray-500">AIが処理中…（残り{pending}）</span>}
        </div>
        {recording ? (
          <button onClick={speech.stop} className="rounded bg-red-600 px-4 py-2 font-bold text-white">
            ■ 停止
          </button>
        ) : (
          <button
            onClick={() => void startRecording()}
            disabled={!speech.supported || micStarting}
            className="rounded bg-blue-600 px-4 py-2 font-bold text-white disabled:opacity-50"
          >
            {micStarting ? "マイクを準備中…" : "● 録音開始"}
          </button>
        )}
        <select
          value={micId}
          onChange={(e) => void changeMic(e.target.value)}
          disabled={micStarting || micSwitching}
          title={recording ? "録音中も切り替えられます（切り替えた瞬間の発言は、文字にならないことがあります）" : undefined}
          className="max-w-48 rounded border border-gray-300 px-2 py-2 text-sm dark:border-gray-600 dark:bg-gray-900"
          aria-label="使うマイク"
        >
          <option value="">既定のマイク</option>
          {mic.devices.map((d, i) => (
            <option key={d.deviceId} value={d.deviceId}>
              {d.label || `マイク ${i + 1}`}
            </option>
          ))}
        </select>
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
        <button
          type="button"
          onClick={startSection}
          disabled={!canStartSection}
          title="同じボードのまま、ここから先を新しい話題として分けます"
          className="rounded border border-gray-300 px-3 py-2 text-sm disabled:opacity-50 dark:border-gray-600"
        >
          ⤵ ここから新しく始める
        </button>
        {recording && (
          <MicMeter
            level={mic.level}
            threshold={mic.threshold}
            speaking={mic.speaking}
            sensitivity={sensitivity}
            onSensitivity={setSensitivity}
          />
        )}
        {recording && speech.status !== "audio" && (
          <span className="rounded bg-gray-100 px-2 py-1 text-xs text-gray-700">
            {
              {
                idle: "停止中",
                starting: "音声認識を起動中…",
                started: "音声認識は起動済み・マイクの音を待っています",
                speech: "話し声を検出しました",
                retrying: "通信エラーのため音声認識の再接続を待っています",
              }[speech.status]
            }
          </span>
        )}
      </header>

      {!speech.supported && (
        <p className="bg-yellow-100 px-4 py-2 text-sm text-black">
          このブラウザはマイクの文字起こしに対応していません。Chromeで開いてください（録音ファイルの読み込みは使えます）。
        </p>
      )}
      {geminiAvailable === false && (
        <p className="bg-yellow-50 px-4 py-2 text-sm text-black">
          .env.local に GEMINI_API_KEY が無いため、文脈の理解は簡易版（つなぎ言葉で判定）で動いています。録音ファイルの読み込みにもキーが必要です。
        </p>
      )}
      <div role="status">
        {fileMessage && (
          <p className={`px-4 py-2 text-sm text-black ${fileBusy ? "bg-blue-50" : failedFileChunks ? "bg-amber-100" : "bg-green-50"}`}>
            {fileMessage}
          </p>
        )}
      </div>
      {(micSwitching || micNotice) && (
        <p role="status" className="bg-amber-50 px-4 py-2 text-sm text-amber-900">
          {micSwitching ? "マイクを切り替えています…（この間の発言は、文字にならないことがあります）" : micNotice}
        </p>
      )}
      {error && <p className="bg-red-100 px-4 py-2 text-sm text-red-800">{error}</p>}
      {Object.entries(failedRelations).map(([key, failure]) =>
        failure.cardIds.some((id) => cards.some((card) => card.id === id)) && (
          <div key={key} role="status" className="flex items-center gap-3 bg-amber-100 px-4 py-2 text-sm text-amber-900">
            {failure.message}
            <button type="button" className="rounded border px-2 py-1" onClick={failure.retry}>再試行</button>
          </div>
        ))}
      {failedRebuild && (
        <div className="flex items-center gap-3 bg-amber-100 px-4 py-2 text-sm text-amber-900">
          付箋の再構築に失敗しました。{failedRebuild.message}
          <button
            type="button"
            className="rounded border px-2 py-1 disabled:opacity-50"
            disabled={pending > 0}
            onClick={() => rebuild(failedRebuild.lineIds)}
          >
            再試行
          </button>
        </div>
      )}

      <div className="grid min-h-0 flex-1 grid-cols-1 md:grid-cols-[1fr_340px]">
        <section className="min-h-[400px]">
          <Board
            cards={cards}
            links={links}
            onManageCard={openCardAction}
            onSelectLink={(id) => setLinkAction({ id })}
            onConnectCards={connectCards}
            onMoveCard={(id) => markManual([id])}
            initialLayout={saved?.layout}
            onLayoutChange={changeLayout}
            sections={sections}
            cardSections={cardSections}
            onRemoveSection={removeSection}
            generating={generating}
          />
        </section>

        <aside className="flex min-h-0 flex-col border-l border-gray-200 dark:border-gray-700">
          <div className="flex flex-wrap items-end justify-between gap-1 px-3 pt-3">
            <div className="flex gap-1" role="tablist">
              {(
                [
                  ["transcript", `文字起こし（${lines.length}）`],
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
            {tab === "transcript" && (
              <button
                type="button"
                disabled={!lines.length}
                onClick={() => void copyTranscript()}
                className="mb-1 rounded border border-gray-300 px-2 py-1 text-xs dark:border-gray-600 disabled:opacity-50"
              >
                全文コピー
              </button>
            )}
          </div>
          <p role="status" className={copyStatus && tab === "transcript" ? "px-3 pb-1 text-xs text-gray-500" : "sr-only"}>
            {tab === "transcript" ? copyStatus : ""}
          </p>

          {tab === "transcript" ? (
            <ol className="flex-1 overflow-auto border-t border-gray-200 px-4 py-2 text-sm dark:border-gray-700">
              {lines.map((line, i) => {
                const failed = failedChunks[line.id];
                const section = sectionIndexOf(sections, lineNumber(line.id));
                const startsSection = section > 0
                  && (i === 0 || sectionIndexOf(sections, lineNumber(lines[i - 1].id)) !== section);
                return (
                  <Fragment key={line.id}>
                  {startsSection && (
                    <li aria-label="区切り" className="my-2 flex items-center gap-2 text-xs font-bold text-gray-500">
                      <span className="h-px flex-1 bg-gray-300 dark:bg-gray-600" />
                      {sectionLabel(sections[section - 1], section - 1)}
                      <span className="h-px flex-1 bg-gray-300 dark:bg-gray-600" />
                    </li>
                  )}
                  <li className="py-1">
                    {line.from !== "mic" && (
                      <span className="mr-1 text-xs text-gray-400">{line.from === "file" ? "[録音]" : "[入力]"}</span>
                    )}
                    {line.text}
                    {line.original && (
                      <span className="mt-0.5 block text-xs text-gray-500">
                        <span className="mr-1 rounded bg-amber-100 px-1 text-amber-800">補正</span>
                        元：<s>{line.original}</s>
                      </span>
                    )}
                    {line.suggestion && (
                      <div className="mt-1 grid gap-1 rounded border border-amber-500 p-2 text-xs">
                        <p>補正候補：{line.suggestion}</p>
                        <div className="flex gap-2">
                          <button type="button" className="rounded border px-2 py-1" onClick={() => reviewSuggestion(line.id, true)}>
                            適用
                          </button>
                          <button type="button" className="rounded border px-2 py-1" onClick={() => reviewSuggestion(line.id, false)}>
                            却下
                          </button>
                        </div>
                      </div>
                    )}
                    {failed && (
                      <button
                        type="button"
                        disabled={failed.retrying}
                        onClick={() => void handleChunk(failed.text, failed.lineIds, failed.mic, true)}
                        className="mt-1 block rounded border border-amber-600 px-2 py-1 text-xs disabled:opacity-50"
                      >
                        {failed.retrying ? "再分析中…" : "分析に失敗した区間を再分析"}
                      </button>
                    )}
                  </li>
                  </Fragment>
                );
              })}
              {sections.length > 0 && !(lastLine && lineNumber(lastLine.id) >= sections.at(-1)!.start) && (
                // 区切ったばかりで、まだ1文も無いとき
                <li aria-label="区切り" className="my-2 flex items-center gap-2 text-xs font-bold text-gray-500">
                  <span className="h-px flex-1 bg-gray-300 dark:bg-gray-600" />
                  {sectionLabel(sections.at(-1)!, sections.length - 1)}
                  <span className="h-px flex-1 bg-gray-300 dark:bg-gray-600" />
                </li>
              )}
              {interim && <li className="py-1 text-gray-400">{interim}</li>}
            </ol>
          ) : (
            <RelationList cards={cards} links={links} onSelect={(id) => setLinkAction({ id })} />
          )}

          <form
            onSubmit={(e) => {
              e.preventDefault();
              const t = draft.trim();
              if (!t) return;
              const segments = t.split(/(?<=[。！？!?])(?![。！？!?])/).flatMap(splitAnalyzeLine)
                .map((s) => s.trim()).filter(Boolean);
              const ids = addLines("typed", segments);
              rebuild(ids);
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
      {cardAction && (
        <CardActionDialog
          key={cardAction.card.id}
          action={cardAction}
          onCancel={closeCardAction}
          onSubmit={(text) => applyCardAction(cardAction, text)}
        />
      )}
      {linkAction && (() => {
        const link = "id" in linkAction ? links.find((item) => item.id === linkAction.id) : undefined;
        const from = link?.from ?? ("from" in linkAction ? linkAction.from : "");
        const to = link?.to ?? ("to" in linkAction ? linkAction.to : "");
        const text = (id: string) => cards.find((card) => card.id === id)?.text;
        if ((("id" in linkAction) && !link) || !text(from) || !text(to)) return null;
        return (
          <LinkDialog
            key={"id" in linkAction ? linkAction.id : `${from}-${to}`}
            isNew={!link}
            from={{ id: from, text: text(from)! }}
            to={{ id: to, text: text(to)! }}
            type={link?.type ?? "cause"}
            onCancel={() => setLinkAction(null)}
            onSave={(nextFrom, nextTo, type) => saveLink(linkAction, nextFrom, nextTo, type)}
          />
        );
      })()}
    </main>
  );
}

function CardActionDialog({
  action, onCancel, onSubmit,
}: {
  action: CardAction;
  onCancel: () => void;
  onSubmit: (text: string) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const editing = action.kind === "edit";
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);
  return (
    <dialog
      ref={ref}
      aria-labelledby="card-action-title"
      onCancel={(e) => { e.preventDefault(); onCancel(); }}
      className="m-auto w-11/12 max-w-md rounded-lg border border-gray-300 bg-white p-5 text-gray-900 shadow-xl backdrop:bg-black/40 dark:border-gray-600 dark:bg-gray-900 dark:text-gray-100"
    >
      <form onSubmit={(e) => {
        e.preventDefault();
        onSubmit(String(new FormData(e.currentTarget).get("text") ?? "").trim());
      }} className="space-y-4">
        <h2 id="card-action-title" className="font-bold">{editing ? "付箋を編集" : "付箋を削除"}</h2>
        {editing ? (
          <textarea
            name="text" aria-label="付箋の内容" defaultValue={action.card.text}
            required maxLength={MAX_CARD_TEXT_LENGTH} rows={4}
            className="w-full rounded border border-gray-400 p-2"
          />
        ) : (
          <p className="wrap-anywhere text-sm">「{action.card.text}」と、つながっている矢印を削除します。</p>
        )}
        {action.error && <p role="alert" className="text-sm text-red-600 dark:text-red-400">{action.error}</p>}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onCancel} className="rounded border px-3 py-1.5">
            キャンセル
          </button>
          <button type="submit" className={`rounded px-3 py-1.5 text-white ${editing ? "bg-blue-700" : "bg-red-700"}`}>
            {editing ? "保存" : "削除"}
          </button>
        </div>
      </form>
    </dialog>
  );
}

/** 矢印の種類・向きの修正、削除。新しくつないだ矢印は種類を選んで追加する */
function LinkDialog({
  isNew, from, to, type, onCancel, onSave,
}: {
  isNew: boolean;
  from: { id: string; text: string };
  to: { id: string; text: string };
  type: RelationType;
  onCancel: () => void;
  onSave: (from: string, to: string, type: RelationType | null) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [selected, setSelected] = useState<RelationType>(type);
  const [reversed, setReversed] = useState(false);
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);
  const [a, b] = reversed ? [to, from] : [from, to];
  const reading = {
    cause: `「${a.text}」だから「${b.text}」`,
    example: `「${b.text}」は「${a.text}」の例`,
    supplement: `「${a.text}」は「${b.text}」の補足`,
    contrast: `「${a.text}」に対して「${b.text}」`,
  }[selected];
  return (
    <dialog
      ref={ref}
      aria-labelledby="link-action-title"
      onCancel={(e) => { e.preventDefault(); onCancel(); }}
      className="m-auto w-11/12 max-w-md rounded-lg border border-gray-300 bg-white p-5 text-gray-900 shadow-xl backdrop:bg-black/40 dark:border-gray-600 dark:bg-gray-900 dark:text-gray-100"
    >
      <form onSubmit={(e) => { e.preventDefault(); onSave(a.id, b.id, selected); }} className="space-y-4">
        <h2 id="link-action-title" className="font-bold">{isNew ? "矢印をつなぐ" : "矢印を修正"}</h2>
        <fieldset className="grid grid-cols-2 gap-2">
          <legend className="mb-1 text-sm text-gray-600 dark:text-gray-300">関係の種類</legend>
          {RelationType.options.map((option) => (
            <label key={option}
              className={`flex cursor-pointer items-center gap-2 rounded border px-2 py-1.5 text-sm ${
                selected === option ? "border-2" : "border-gray-300 dark:border-gray-600"
              }`}
              style={selected === option ? { borderColor: RELATION_COLORS[option] } : undefined}
            >
              <input type="radio" name="type" value={option} checked={selected === option}
                onChange={() => setSelected(option)} />
              <span className="font-bold" style={{ color: RELATION_COLORS[option] }}>
                {option === "contrast" ? "↔" : "→"} {RELATION_LABELS[option]}
              </span>
            </label>
          ))}
        </fieldset>
        <div className="space-y-2 rounded bg-gray-50 p-3 text-sm dark:bg-gray-800">
          <p className="wrap-anywhere">{reading}</p>
          {selected !== "contrast" && (
            <button type="button" onClick={() => setReversed(!reversed)} className="rounded border px-2 py-1 text-xs">
              ⇄ 向きを逆にする
            </button>
          )}
        </div>
        <div className="flex items-center justify-between gap-2">
          {isNew ? <span /> : (
            <button type="button" onClick={() => onSave(a.id, b.id, null)}
              className="rounded border border-red-300 px-3 py-1.5 text-red-700 dark:text-red-400">
              矢印を削除
            </button>
          )}
          <div className="flex gap-2">
            <button type="button" onClick={onCancel} className="rounded border px-3 py-1.5">キャンセル</button>
            <button type="submit" className="rounded bg-blue-700 px-3 py-1.5 text-white">{isNew ? "つなぐ" : "保存"}</button>
          </div>
        </div>
      </form>
    </dialog>
  );
}

/** 矢印を文章で読めるようにした一覧 */
function RelationList({ cards, links, onSelect }: { cards: Card[]; links: Link[]; onSelect: (id: string) => void }) {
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
          example: [from, "の例：", to],
          supplement: [to, "の補足：", from],
          contrast: [from, "⇔", to],
        }[l.type];
        return (
          <li key={l.id}>
            <button
              type="button"
              onClick={() => onSelect(l.id)}
              title="クリックで種類・向きを修正"
              className={`w-full rounded border p-2 text-left hover:bg-gray-50 dark:hover:bg-gray-800 ${
                l.status === "proposed" ? "border-dashed border-gray-300 dark:border-gray-600" : "border-gray-200 dark:border-gray-700"
              }`}
            >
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
            </button>
          </li>
        );
      })}
    </ol>
  );
}

/** マイクの音量メーターと感度 */
function MicMeter(props: {
  level: number;
  threshold: number;
  speaking: boolean;
  sensitivity: number;
  onSensitivity: (v: number) => void;
}) {
  const mark = Math.min(1, Math.sqrt(props.threshold / 0.2)) * 100;
  return (
    <div className="flex items-center gap-2 text-xs text-gray-600">
      <span className={`inline-block h-2 w-2 rounded-full ${props.speaking ? "bg-green-500" : "bg-gray-300"}`} />
      <div className="relative h-2 w-28 overflow-hidden rounded bg-gray-200" title="マイクの音量（縦線より右で「話している」と判定）">
        <div className="h-full bg-green-500 transition-[width] duration-75" style={{ width: `${props.level * 100}%` }} />
        <div className="absolute top-0 h-full w-0.5 bg-gray-700" style={{ left: `${mark}%` }} />
      </div>
      {(
        <label className="flex items-center gap-1" title="上げるほど小さい声も拾う（音を最大16倍まで持ち上げる）">
          感度
          <input
            type="range"
            min={0}
            max={1}
            step={0.05}
            value={props.sensitivity}
            onChange={(e) => props.onSensitivity(Number(e.target.value))}
            className="w-20"
          />
        </label>
      )}
    </div>
  );
}
