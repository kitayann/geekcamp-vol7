import { AnalyzeRequest, AnalyzeResponse } from "@/lib/schema";
import { mockAnalyze } from "@/lib/mockAnalyze";
import { analyzeWithGemini, geminiErrorMessage, getGemini } from "@/lib/gemini";

export const maxDuration = 60;

/**
 * POST /api/analyze
 * 区切った文字起こしを受け取り、新しい付箋と矢印を返す
 *
 * - GEMINI_API_KEY があれば Gemini で要約・関係分析する
 * - 無ければダミー処理（キーワードで判定）で返す
 * - どちらの結果も AnalyzeResponse.parse() で検証してから返す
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

  const ai = getGemini();
  if (!ai) {
    return Response.json(AnalyzeResponse.parse(mockAnalyze(parsed.data)), {
      headers: { "x-analyzer": "mock" },
    });
  }

  try {
    const result = await analyzeWithGemini(ai, parsed.data);
    return Response.json(AnalyzeResponse.parse(result), { headers: { "x-analyzer": "gemini" } });
  } catch (e) {
    console.error("[analyze] Geminiの処理に失敗", e);
    return Response.json({ error: geminiErrorMessage(e, "AIの処理に失敗しました") }, { status: 502 });
  }
}
