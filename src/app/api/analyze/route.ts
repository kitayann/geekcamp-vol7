import { AnalyzeRequest, AnalyzeResponse } from "@/lib/schema";
import { mockAnalyze } from "@/lib/mockAnalyze";

/**
 * POST /api/analyze
 * 区切った文字起こしを受け取り、新しい付箋と矢印を返す
 *
 * TODO(バックエンド・AI担当):
 *   process.env.GEMINI_API_KEY を使って Gemini で要約・関係分析する。
 *   Geminiの出力は必ず AnalyzeResponse.parse() で検証してから返すこと。
 *   APIキーはここ（サーバー側）だけで使い、画面側には絶対に渡さない。
 */
export async function POST(request: Request) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "JSONの形式が正しくありません" }, { status: 400 });
  }

  const parsed = AnalyzeRequest.safeParse(body);
  if (!parsed.success) {
    return Response.json(
      { error: "リクエストの形式が正しくありません", issues: parsed.error.issues },
      { status: 400 },
    );
  }

  const result = mockAnalyze(parsed.data); // ← ここをGeminiの処理に差し替える
  return Response.json(AnalyzeResponse.parse(result));
}
