import { connection } from "next/server";

/** GET /api/transcribe/status … Geminiでの文字起こしが使えるか（キーの中身は返さない） */
export async function GET() {
  await connection(); // ビルド時ではなく、毎回その時点の設定を見る
  return Response.json({ available: Boolean(process.env.GEMINI_API_KEY) });
}
