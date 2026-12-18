import { useCallback, useSyncExternalStore } from "react";

/**
 * 付箋の色。文字は濃い色（NOTE_TEXT）で書くので、紙の色は明るめにして読みやすさを保つ
 * tape は上に貼ったテープ、curl はめくれた角の色
 */
export const NOTE_COLORS = {
  yellow: { label: "きいろ", paper: "#ffe79a", tape: "#f4b740", curl: "#f3cf63" },
  pink: { label: "ピンク", paper: "#ffc2c6", tape: "#ec5b67", curl: "#f79aa1" },
  green: { label: "みどり", paper: "#dcefa0", tape: "#9fcd4f", curl: "#c1e07a" },
  blue: { label: "みずいろ", paper: "#bfe3f4", tape: "#5aaed3", curl: "#93cbe6" },
  purple: { label: "むらさき", paper: "#e0d3f7", tape: "#a184e0", curl: "#c6b2ef" },
} as const;
export type NoteColor = keyof typeof NOTE_COLORS;
export const NOTE_COLOR_KEYS = Object.keys(NOTE_COLORS) as NoteColor[];
export const NOTE_TEXT = "#2d2620";

const STORAGE_KEY = "sticky-board:default-note-color";
const FALLBACK: NoteColor = "yellow";
const listeners = new Set<() => void>();

const isNoteColor = (value: unknown): value is NoteColor =>
  typeof value === "string" && value in NOTE_COLORS;

function read(): NoteColor {
  try {
    const value = localStorage.getItem(STORAGE_KEY);
    return isNoteColor(value) ? value : FALLBACK;
  } catch {
    return FALLBACK;
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  window.addEventListener("storage", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
}

/** 新しい付箋の既定の色（ブラウザに覚えておく） */
export function useDefaultNoteColor() {
  const color = useSyncExternalStore(subscribe, read, () => FALLBACK);
  const setColor = useCallback((next: NoteColor) => {
    try {
      localStorage.setItem(STORAGE_KEY, next);
    } catch {
      // 保存できない環境（プライベートモードなど）では既定の色のまま
    }
    listeners.forEach((listener) => listener());
  }, []);
  return [color, setColor] as const;
}
