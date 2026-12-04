import { AnalyzeResponse, type AnalyzeRequest } from "./schema";

/** 画面側から /api/analyze を呼ぶ */
export async function analyzeChunk(req: AnalyzeRequest): Promise<AnalyzeResponse> {
  const res = await fetch("/api/analyze", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(req),
  });
  if (!res.ok) throw new Error(`AIの処理に失敗しました（${res.status}）`);
  return AnalyzeResponse.parse(await res.json());
}
