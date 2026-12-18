import { AnalyzeRequest, AnalyzeResponse, ConnectSectionsRequest, ReviewLinksRequest, analysisTimeoutMs } from "@/lib/schema";
import { mockAnalyze, mockConnectSections, mockReviewLinks } from "@/lib/mockAnalyze";
import {
  analyzeWithGemini, connectSectionsWithGemini, geminiErrorMessage, getGemini,
  resolveReviewedLinks, resolveSectionLinks, reviewLinksWithGemini,
} from "@/lib/gemini";

export const maxDuration = 60;
const RequestBody = AnalyzeRequest.or(ReviewLinksRequest).or(ConnectSectionsRequest);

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
  const input = parsed.data;
  const timeout = AbortSignal.timeout(analysisTimeoutMs(input.mode));
  const signal = AbortSignal.any([request.signal, timeout]);
  try {
    const headers = { "x-analyzer": ai ? "gemini" : "mock" };
    if (input.mode === "review-links") {
      const links = ai
        ? await reviewLinksWithGemini(ai, input, signal)
        : resolveReviewedLinks(input, mockReviewLinks(input));
      return Response.json(AnalyzeResponse.parse({ cards: [], links }), { headers });
    }
    if (input.mode === "connect-sections") {
      const proposed = ai ? await connectSectionsWithGemini(ai, input, signal) : mockConnectSections(input);
      return Response.json(AnalyzeResponse.parse({ cards: [], links: resolveSectionLinks(input, proposed) }), { headers });
    }
    const result = ai ? await analyzeWithGemini(ai, input, signal) : mockAnalyze(input);
    return Response.json(AnalyzeResponse.parse(result), { headers });
  } catch (e) {
    if (timeout.aborted) {
      return Response.json({ error: "AI分析が時間内に完了しませんでした。もう一度お試しください" }, { status: 504 });
    }
    console.error("[analyze] Geminiの処理に失敗", e);
    return Response.json({ error: geminiErrorMessage(e, "AIの処理に失敗しました") }, { status: 502 });
  }
}
