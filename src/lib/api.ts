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

/** 文のならびを、AIに送る区切り（数文ずつ）にまとめる */
export function groupSentences(sentences: string[], maxChars = 300, maxSentences = 6): string[] {
  const chunks: string[] = [];
  let current: string[] = [];
  let length = 0;
  for (const raw of sentences) {
    const s = /[。！？!?]$/.test(raw) ? raw : `${raw}。`;
    if (current.length && (length + s.length > maxChars || current.length >= maxSentences)) {
      chunks.push(current.join(""));
      current = [];
      length = 0;
    }
    current.push(s);
    length += s.length;
  }
  if (current.length) chunks.push(current.join(""));
  return chunks;
}
