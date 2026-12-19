import { MAX_AUDIO_BYTES, MAX_AUDIO_MB, TranscribeResponse } from "@/lib/schema";
import { geminiErrorMessage, getGemini, transcribeWithGemini } from "@/lib/gemini";

export const maxDuration = 300;

/**
 * POST /api/transcribe
 * 録音ファイル（multipart/form-data の "audio"）を Gemini で文字起こしする
 * 担当：音声処理・バックエンド
 */
export async function POST(request: Request) {
  const ai = getGemini();
  if (!ai) {
    return Response.json(
      { error: "録音ファイルの文字起こしには GEMINI_API_KEY の設定が必要です（.env.local）" },
      { status: 501 },
    );
  }

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return Response.json({ error: "ファイルを読み取れませんでした" }, { status: 400 });
  }
  const file = form.get("audio");
  if (!(file instanceof File) || file.size === 0) {
    return Response.json({ error: "音声ファイルを選んでください" }, { status: 400 });
  }
  if (file.size > MAX_AUDIO_BYTES) {
    return Response.json({ error: `ファイルが大きすぎます（${MAX_AUDIO_MB}MBまで）` }, { status: 413 });
  }
  if (file.type && !file.type.startsWith("audio/") && !file.type.startsWith("video/")) {
    return Response.json({ error: "音声または動画のファイルを選んでください" }, { status: 415 });
  }

  try {
    const result = await transcribeWithGemini(ai, file);
    return Response.json(TranscribeResponse.parse(result));
  } catch (e) {
    console.error("[transcribe] Geminiの処理に失敗", e);
    return Response.json({ error: geminiErrorMessage(e, "文字起こしに失敗しました") }, { status: 502 });
  }
}
