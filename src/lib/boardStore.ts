/**
 * ボードをブラウザ（IndexedDB）に保存する
 * - 一覧に出す情報（summaries）と、ボードの中身（boards）を分けて持つ。一覧を出すだけなら中身は読まない
 * - 長い文字起こしも入るよう、localStorage（約5MBまで）ではなく IndexedDB を使う
 */

export type BoardSummary = {
  id: string;
  title: string;
  /** 名前を手で変えたか（変えていなければ、中身に合わせて自動で付け直す） */
  titleEdited: boolean;
  createdAt: number;
  updatedAt: number;
};

const DB_NAME = "nodify";
const DB_VERSION = 1;
const SUMMARIES = "summaries";
const BOARDS = "boards";

let opening: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  opening ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(SUMMARIES)) db.createObjectStore(SUMMARIES, { keyPath: "id" });
      if (!db.objectStoreNames.contains(BOARDS)) db.createObjectStore(BOARDS);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  }).catch((error) => {
    opening = null; // 次の呼び出しでもう一度開けるように
    throw error;
  });
  return opening;
}

/** 1つのトランザクションで読み書きして、終わるまで待つ */
async function run<T>(
  stores: string[], mode: IDBTransactionMode, work: (tx: IDBTransaction) => IDBRequest<T> | void,
): Promise<T | undefined> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(stores, mode);
    const request = work(tx);
    tx.oncomplete = () => resolve(request ? request.result : undefined);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error("保存が中断されました"));
  });
}

export async function listBoards(): Promise<BoardSummary[]> {
  const all = await run<BoardSummary[]>([SUMMARIES], "readonly", (tx) => tx.objectStore(SUMMARIES).getAll());
  return (all ?? []).sort((a, b) => b.updatedAt - a.updatedAt);
}

export function loadBoard(id: string): Promise<unknown> {
  return run<unknown>([BOARDS], "readonly", (tx) => tx.objectStore(BOARDS).get(id));
}

export async function saveBoard(summary: BoardSummary, data: unknown) {
  await run([SUMMARIES, BOARDS], "readwrite", (tx) => {
    tx.objectStore(SUMMARIES).put(summary);
    tx.objectStore(BOARDS).put(data, summary.id);
  });
}

export async function saveSummary(summary: BoardSummary) {
  await run([SUMMARIES], "readwrite", (tx) => {
    tx.objectStore(SUMMARIES).put(summary);
  });
}

export async function deleteBoard(id: string) {
  await run([SUMMARIES, BOARDS], "readwrite", (tx) => {
    tx.objectStore(SUMMARIES).delete(id);
    tx.objectStore(BOARDS).delete(id);
  });
}
