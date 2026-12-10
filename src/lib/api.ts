import { AnalyzeResponse, TranscribeResponse, type AnalyzeRequest } from "./schema";

/** エラーの返り値から、画面に出すメッセージを取り出す */
async function errorMessage(res: Response, fallback: string) {
  const body = (await res.json().catch(() => null)) as { error?: string } | null;
  return body?.error ?? `${fallback}（${res.status}）`;
}

/** 画面側から /api/analyze を呼ぶ */
export async function analyzeChunk(req: AnalyzeRequest): Promise<AnalyzeResponse> {
  const res = await fetch("/api/analyze", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(req),
  });
  if (!res.ok) throw new Error(await errorMessage(res, "AIの処理に失敗しました"));
  return AnalyzeResponse.parse(await res.json());
}

/** 画面側から /api/transcribe を呼ぶ（録音ファイルの文字起こし） */
export async function transcribeFile(file: File): Promise<TranscribeResponse> {
  const form = new FormData();
  form.append("audio", file);
  const res = await fetch("/api/transcribe", { method: "POST", body: form });
  if (!res.ok) throw new Error(await errorMessage(res, "文字起こしに失敗しました"));
  return TranscribeResponse.parse(await res.json());
}

/** 文の終わりに句点を付ける */
export const withPeriod = (s: string) => (/[。！？!?]$/.test(s) ? s : `${s}。`);

/** 文のならびを、AIに送る区切り（数文ずつ）にまとめる。返すのは各区切りの「文の番号」 */
export function groupSentences(sentences: string[], maxChars = 300, maxSentences = 6): number[][] {
  const groups: number[][] = [];
  let current: number[] = [];
  let length = 0;
  sentences.forEach((raw, i) => {
    const s = withPeriod(raw);
    if (current.length && (length + s.length > maxChars || current.length >= maxSentences)) {
      groups.push(current);
      current = [];
      length = 0;
    }
    current.push(i);
    length += s.length;
  });
  if (current.length) groups.push(current);
  return groups;
}
