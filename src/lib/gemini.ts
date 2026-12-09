import { createPartFromBase64, createPartFromUri, FileState, GoogleGenAI } from "@google/genai";
import { z } from "zod";
import {
  RelationType,
  TranscribeResponse,
  type AnalyzeRequest,
  type AnalyzeResponse,
  type Card,
  type Link,
} from "./schema";

/**
 * Gemini を使う処理（サーバー側専用。APIキーは画面側に渡さない）
 * 担当：バックエンド・AI
 *
 * - GEMINI_API_KEY が無いときは null を返し、呼び出し側でダミー処理に切り替える
 * - モデルは GEMINI_MODEL で変えられる
 */
const MODEL = process.env.GEMINI_MODEL || "gemini-3.8-flash";

let client: GoogleGenAI | null = null;
export function getGemini(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return null;
  client ??= new GoogleGenAI({ apiKey });
  return client;
}

/* ------------------------------------------------------------------ */
/* 文脈の分析（付箋と矢印）                                              */
/* ------------------------------------------------------------------ */

const ANALYZE_INSTRUCTION = `あなたは講義や会議の聞き取りを手伝うアシスタントです。
文字起こしの一区切り（chunk）を読み、内容を「付箋」に分けて、付箋どうしの関係を判断します。

# 付箋
- chunk の中の、意味のまとまり（主張・理由・例・話題）ごとに1枚。1つの chunk から1〜5枚。
- text は話の要点を40文字以内で。話し言葉の「えー」「あの」や言い直しは取り除く。
- source には、その付箋のもとになった文字起こしの部分をそのまま入れる。
- 雑談やあいさつだけで中身がない部分は付箋にしない（何もなければ cards は空でよい）。
- 新しい付箋の id は "n1", "n2", ... と順につける。

# 関係（links）
新しい付箋どうし、または新しい付箋と既存の付箋（recentCards）の間に、はっきりした関係があるときだけ矢印を引く。
- cause: 因果。from が原因・理由、to が結果・結論。「〜だから」「その結果」「なぜなら」など。
- parallel: 並列。同じ問いに対する答えや、同じ立場で並ぶ項目（「まず/次に」「また」「1つ目/2つ目」「AもBも」）。from は先に出た方。
- example: 具体例。from が具体例、to が説明される一般論。
- supplement: 補足。from が to を詳しくする・条件を付け足す。
- contrast: 対比。from と to が反対・比較の関係（「しかし」「一方で」）。
- 1枚の付箋から出る矢印は多くても2本。迷うものは引かない。
- 既存の付箋を指すときは recentCards の id をそのまま使う。`;

/** Gemini に返してもらう形（idはまだ仮） */
const GeminiAnalysis = z.object({
  cards: z.array(z.object({ id: z.string(), text: z.string(), source: z.string() })),
  links: z.array(z.object({ from: z.string(), to: z.string(), type: RelationType })),
});

/** Zod の形を Gemini に渡す JSON Schema にする（Gemini が使わない "$schema" は外す） */
function jsonSchema(schema: z.ZodType) {
  const json: Record<string, unknown> = { ...z.toJSONSchema(schema) };
  delete json.$schema;
  return json;
}

const ANALYSIS_JSON_SCHEMA = jsonSchema(GeminiAnalysis);

export async function analyzeWithGemini(ai: GoogleGenAI, req: AnalyzeRequest): Promise<AnalyzeResponse> {
  const response = await ai.models.generateContent({
    model: MODEL,
    contents: JSON.stringify({ recentCards: req.recentCards, chunk: req.chunk }, null, 2),
    config: {
      systemInstruction: ANALYZE_INSTRUCTION,
      responseMimeType: "application/json",
      responseJsonSchema: ANALYSIS_JSON_SCHEMA,
      temperature: 0.2,
    },
  });
  const raw = GeminiAnalysis.parse(JSON.parse(response.text ?? "{}"));
  return toResponse(raw, req);
}

/** 仮のidを本物のidに置き換え、つながらない矢印・重複・自分への矢印を捨てる */
function toResponse(raw: z.infer<typeof GeminiAnalysis>, req: AnalyzeRequest): AnalyzeResponse {
  const now = Date.now();
  const base = `card-${now}-${Math.random().toString(36).slice(2, 7)}`;
  const idMap = new Map<string, string>();
  const cards: Card[] = [];
  raw.cards.forEach((c, i) => {
    const text = c.text.trim();
    if (!text || idMap.has(c.id)) return;
    const id = `${base}-${i}`;
    idMap.set(c.id, id);
    cards.push({ id, text, source: c.source.trim() || req.chunk, createdAt: now + i });
  });

  const known = new Set(req.recentCards.map((c) => c.id));
  const resolve = (id: string) => idMap.get(id) ?? (known.has(id) ? id : null);
  const seen = new Set<string>();
  const links: Link[] = [];
  for (const l of raw.links) {
    const from = resolve(l.from);
    const to = resolve(l.to);
    if (!from || !to || from === to) continue;
    if (!idMap.has(l.from) && !idMap.has(l.to)) continue; // 既存どうしの矢印は今回は作らない
    const key = l.type === "parallel" ? [from, to].sort().join("|") : `${from}>${to}`;
    if (seen.has(key)) continue;
    seen.add(key);
    links.push({ id: `link-${from}-${to}-${l.type}`, from, to, type: l.type, status: "proposed" });
  }
  return { cards, links };
}

/* ------------------------------------------------------------------ */
/* 録音ファイルの文字起こし                                              */
/* ------------------------------------------------------------------ */

const TRANSCRIBE_PROMPT = `この音声を日本語で文字起こししてください。
- 話された内容を省略せずに、話された順に書く。
- 句読点を補い、1つの文ごとに sentences の1要素にする。
- 「えー」「あのー」などのつなぎ言葉は取り除いてよいが、内容は要約しない。
- 音声に話し声がなければ sentences は空にする。`;

/** これより大きいファイルは Gemini の Files API にアップロードしてから使う */
const INLINE_LIMIT = 15 * 1024 * 1024;

export async function transcribeWithGemini(ai: GoogleGenAI, file: File): Promise<TranscribeResponse> {
  const mimeType = file.type || "audio/mpeg";
  let audioPart;
  let uploadedName: string | undefined;

  if (file.size <= INLINE_LIMIT) {
    const base64 = Buffer.from(await file.arrayBuffer()).toString("base64");
    audioPart = createPartFromBase64(base64, mimeType);
  } else {
    let uploaded = await ai.files.upload({ file, config: { mimeType } });
    uploadedName = uploaded.name;
    // 大きいファイルは処理が終わるまで待つ
    for (let i = 0; uploaded.state === FileState.PROCESSING && i < 60; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      uploaded = await ai.files.get({ name: uploaded.name! });
    }
    if (uploaded.state !== FileState.ACTIVE || !uploaded.uri) {
      throw new Error("音声ファイルの準備に失敗しました");
    }
    audioPart = createPartFromUri(uploaded.uri, uploaded.mimeType ?? mimeType);
  }

  try {
    const response = await ai.models.generateContent({
      model: MODEL,
      contents: [{ role: "user", parts: [audioPart, { text: TRANSCRIBE_PROMPT }] }],
      config: {
        responseMimeType: "application/json",
        responseJsonSchema: jsonSchema(TranscribeResponse),
        temperature: 0,
      },
    });
    const parsed = TranscribeResponse.parse(JSON.parse(response.text ?? "{}"));
    return { sentences: parsed.sentences.map((s) => s.trim()).filter(Boolean) };
  } finally {
    if (uploadedName) await ai.files.delete({ name: uploadedName }).catch(() => {});
  }
}
