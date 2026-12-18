import { AnalyzeRequest, AnalyzeResponse, ReviewLinksRequest } from "@/lib/schema";
import { mockAnalyze, mockReviewLinks } from "@/lib/mockAnalyze";
import { analyzeWithGemini, geminiErrorMessage, getGemini, resolveReviewedLinks, reviewLinksWithGemini } from "@/lib/gemini";

export const maxDuration = 60;
const RequestBody = AnalyzeRequest.or(ReviewLinksRequest);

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

  const parsed = RequestBody.safeParse(body);
  if (!parsed.success) {
    return Response.json(
      { error: "リクエストの形式が正しくありません", issues: parsed.error.issues },
      { status: 400 },
    );
  }

  const ai = getGemini();
  try {
    const input = parsed.data;
    const headers = { "x-analyzer": ai ? "gemini" : "mock" };
    if (input.mode === "review-links") {
      const links = ai
        ? await reviewLinksWithGemini(ai, input)
        : resolveReviewedLinks(input, mockReviewLinks(input));
      return Response.json(AnalyzeResponse.parse({ cards: [], links }), { headers });
    }
    const result = AnalyzeResponse.parse(ai ? await analyzeWithGemini(ai, input) : mockAnalyze(input));
    // 「付箋が出ない」ときに、AIが0枚で返したのか、画面側で消えたのかを見分けるための記録
    const sentenceCount = input.mode === "rebuild" ? input.lines.length : input.lines?.length ?? 1;
    console.info(
      `[analyze] ${input.mode ?? "chunk"}（${headers["x-analyzer"]}）: ${sentenceCount}文 → 付箋${result.cards.length}枚・矢印${result.links.length}本`,
    );
    return Response.json(result, { headers });
  } catch (e) {
    console.error("[analyze] Geminiの処理に失敗", e);
    return Response.json({ error: geminiErrorMessage(e, "AIの処理に失敗しました") }, { status: 502 });
  }
}
