import {
  ApiError,
  createPartFromBase64,
  createPartFromUri,
  FileState,
  GoogleGenAI,
  ThinkingLevel,
  type GenerateContentParameters,
} from "@google/genai";
import { z } from "zod";
import {
  Link,
  RelationType,
  TranscribeResponse,
  type AnalyzeRequest,
  type AnalyzeResponse,
  type Card,
  type ConnectSectionsRequest,
  type ReviewLinksRequest,
} from "./schema";

/**
 * Gemini を使う処理（サーバー側専用。APIキーは画面側に渡さない）
 * 担当：バックエンド・AI
 *
 * - GEMINI_API_KEY が無いときは null を返し、呼び出し側でダミー処理に切り替える
 * - モデルは GEMINI_MODEL で変えられる
 * - 混み合っている（503）・回数制限（429）のときは少し待って再試行し、それでも駄目なら予備のモデルに切り替える
 */
// 聞きながら使うので速さ優先（試したところ、文脈理解・補正の結果は上位モデルと同等で、応答は約1秒）
const MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
const FALLBACK_MODEL = process.env.GEMINI_FALLBACK_MODEL || "gemini-3.8-flash";

/**
 * 録音ファイルの書き起こしで、1回の問い合わせを待つ時間。混み合っているとき、返事をしないまま止まることがある
 * （付箋の分析は、呼び出し元が渡す abortSignal で全体の時間を区切る）
 */
const TRANSCRIBE_TIMEOUT_MS = 10 * 60_000; // 長い録音の書き起こしは時間がかかる

/** 決めた時間のうちに返事が無かった */
class GeminiTimeoutError extends Error {
  constructor(model: string, ms: number) {
    super(`${model} から ${ms / 1000} 秒たっても返事がありません`);
  }
}

/** 一時的なエラーかどうか（待てば通る可能性がある） */
const isTemporary = (e: unknown) =>
  e instanceof GeminiTimeoutError || (e instanceof ApiError && [429, 500, 503, 504].includes(e.status));

/**
 * Geminiを呼ぶ。一時的なエラーや時間切れなら予備のモデル、最後にもう一度元のモデルで試す
 * attemptTimeoutMs を渡すと、1回ごとにその時間で打ち切って次を試す。
 * config.abortSignal（呼び出し元の打ち切り）が来たら、再試行せずにやめる
 */
async function generate(ai: GoogleGenAI, params: Omit<GenerateContentParameters, "model">, attemptTimeoutMs?: number) {
  const attempts = [MODEL, FALLBACK_MODEL, MODEL];
  const outer = params.config?.abortSignal;
  let lastError: unknown;
  for (const [i, model] of attempts.entries()) {
    outer?.throwIfAborted();
    const attempt = attemptTimeoutMs ? AbortSignal.timeout(attemptTimeoutMs) : undefined;
    const abortSignal = outer && attempt ? AbortSignal.any([outer, attempt]) : outer ?? attempt;
    try {
      // 予備のモデルは考える量の設定に対応していないことがあるので外す
      const config = model === MODEL ? params.config : { ...params.config, thinkingConfig: undefined };
      return await ai.models.generateContent({ ...params, config: { ...config, abortSignal }, model });
    } catch (e) {
      const error = attempt?.aborted && !outer?.aborted ? new GeminiTimeoutError(model, attemptTimeoutMs!) : e;
      lastError = error;
      if (!isTemporary(error)) throw error;
      const reason = error instanceof ApiError ? error.status : "時間切れ";
      console.warn(`[gemini] ${model} が一時的に使えません（${reason}）。再試行します (${i + 1}/${attempts.length})`);
      if (i < attempts.length - 1) await new Promise((r) => setTimeout(r, 800 * (i + 1)));
    }
  }
  throw lastError;
}

/** 画面に出すエラーの文言 */
export function geminiErrorMessage(e: unknown, fallback: string) {
  if (e instanceof ApiError && e.status === 429) return "Geminiの利用回数の上限に達しました。少し待ってから試してください";
  if (e instanceof GeminiTimeoutError) return "Geminiから返事がありません。少し待ってから試してください";
  if (isTemporary(e)) return "Geminiが混み合っています。少し待ってから試してください";
  if (e instanceof ApiError && (e.status === 400 || e.status === 403)) return "GeminiのAPIキーかモデル名が正しくないようです（.env.local を確認）";
  return fallback;
}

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
- sourceLineIndexes には、付箋の根拠になった lines の番号（0番から）だけを入れる。
- 雑談やあいさつだけで中身がない部分は付箋にしない（何もなければ cards は空でよい）。
- 新しい付箋の id は "n1", "n2", ... と順につける。

# 関係（links）
新しい付箋どうし、または新しい付箋と既存の付箋（recentCards）の間に、はっきりした関係があるときだけ矢印を引く。
- cause: 因果。from が原因・理由、to が結果・結論。「〜だから」「その結果」「なぜなら」など。
- example: 具体例。from が一般論、to がその具体例。
- supplement: 補足。from が to を詳しくする・条件を付け足す。
- contrast: 対比。from と to が反対・比較の関係（「しかし」「一方で」）。
- 各矢印の reading には、from と to の付箋の内容で関係を一文にしたものを書く（向きの確認用）。
  cause なら「（from の内容）だから（to の内容）」、example なら「（to）は（from）の例」、
  supplement なら「（from）は（to）の補足」、contrast なら「（from）に対して（to）」。一文が不自然なら from と to を入れ替える。
- 根拠のある関係は残す。特に一つの一般論を支える具体例が複数あれば、各例へ矢印を引く。迷うものは引かない。
- 既存の付箋を指すときは recentCards の id をそのまま使う。

# 聞き間違いの補正（corrections）
lines は音声認識で文字にした文のならび（0番から）。音声認識は同音異義語や似た音の言葉をよく間違える。
- 前後の文や recentCards の話題から見て、明らかに聞き間違いだと分かる文だけを直し、{ index, text } で返す。
  例：話題がプログラミングなのに「変数を観戦する」→「変数を宣言する」
- 直すのは聞き間違えた言葉だけ。言い回しを整えたり、要約したり、内容を足したりしない。
- 確信が持てないものは直さない。直すものが無ければ corrections は空でよい。
- 否定・肯定や数値などの意味を変えない。補正は確認用の候補として返し、付箋と矢印は元の発言から判断する。`;

/** Gemini に返してもらう形（idはまだ仮） */
const GeminiAnalysis = z.object({
  cards: z.array(z.object({ id: z.string(), text: z.string(), sourceLineIndexes: z.array(z.number().int()) })),
  links: z.array(z.object({ reading: z.string(), from: z.string(), to: z.string(), type: RelationType })),
  corrections: z.array(z.object({ index: z.number().int(), text: z.string() })),
});

/** Zod の形を Gemini に渡す JSON Schema にする（Gemini が使わない "$schema" は外す） */
function jsonSchema(schema: z.ZodType) {
  const json: Record<string, unknown> = { ...z.toJSONSchema(schema) };
  delete json.$schema;
  return json;
}

const ANALYSIS_JSON_SCHEMA = jsonSchema(GeminiAnalysis);

export async function analyzeWithGemini(ai: GoogleGenAI, req: AnalyzeRequest, signal: AbortSignal): Promise<AnalyzeResponse> {
  const rebuilding = req.mode === "rebuild";
  const response = await generate(ai, {
    contents: JSON.stringify({
      recentCards: req.recentCards,
      lines: linesOf(req),
      chunk: rebuilding ? undefined : req.chunk,
      manuallyHandled: rebuilding ? req.manuallyHandled : undefined,
    }),
    config: {
      abortSignal: signal,
      systemInstruction: rebuilding
        ? `${ANALYZE_INSTRUCTION}

# 再構築モード
- lines の全文を読み、新しい付箋を作り直す。上記の chunk 当たり5枚という上限は適用しない。
- 繰り返しは統合し、主張・理由・結果・反対意見・条件・決定事項・未決事項を残す。
- 異なる具体例は一つずつ独立した付箋にし、それぞれ一般論からつなぐ。
- recentCards はそのまま残る過去の付箋。新旧にまたがる明確な関係も探す。
- manuallyHandled の付箋の要点は、既に手で編集または削除された内容。同じ要点を新規の付箋として作り直さない。同じ発言の別の要点は残す。
- 聞き間違いはこの処理では補正せず、corrections は空配列にする。`
        : ANALYZE_INSTRUCTION,
      responseMimeType: "application/json",
      responseJsonSchema: ANALYSIS_JSON_SCHEMA,
      temperature: 0.2,
      thinkingConfig: { thinkingLevel: ThinkingLevel.LOW }, // 考えすぎると遅いので控えめに（聞きながら使うため）
    },
  });
  const raw = GeminiAnalysis.parse(JSON.parse(response.text ?? "{}"));
  return toResponse(raw, req);
}

/** chunk を文に分けたもの（画面から lines が来ていればそれを使う） */
function linesOf(req: AnalyzeRequest): string[] {
  if (req.mode === "rebuild") return req.lines;
  return req.lines ?? req.chunk.match(/[^。！？!?]+[。！？!?]?/g)?.map((s) => s.trim()).filter(Boolean) ?? [req.chunk];
}

const ReviewedLinks = z.object({ links: z.array(Link.pick({ from: true, to: true, type: true })) });
const REVIEW_LINKS_JSON_SCHEMA = jsonSchema(ReviewedLinks);

export async function reviewLinksWithGemini(ai: GoogleGenAI, req: ReviewLinksRequest, signal: AbortSignal): Promise<Link[]> {
  const response = await generate(ai, {
    contents: JSON.stringify(req),
    config: {
      abortSignal: signal,
      systemInstruction: `編集後の card と neighbors の内容を読み、既存の links を見直す。
card と、その付箋が元からつながっていた相手との関係だけを調べる。neighbors 同士には矢印を作らない。
根拠が残る関係は維持し、関係の種類や向きが変われば変更し、根拠がなくなったものは省く。
同じ話題に触れているだけでは関係と見なさない。付箋のIDをそのまま使う。
cause は原因から結果、example は一般論から具体例、supplement は補足する付箋から補足される付箋。
contrast は対比で、向きは問わず一組につき一つだけ。維持・変更後の矢印をすべて links に返す。`,
      responseMimeType: "application/json",
      responseJsonSchema: REVIEW_LINKS_JSON_SCHEMA,
      temperature: 0.2,
      thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
    },
  });
  return resolveReviewedLinks(req, ReviewedLinks.parse(JSON.parse(response.text ?? "{}")).links);
}

export async function connectSectionsWithGemini(ai: GoogleGenAI, req: ConnectSectionsRequest, signal: AbortSignal) {
  const response = await generate(ai, {
    contents: JSON.stringify(req),
    config: {
      abortSignal: signal,
      systemInstruction: `録音の異なる区間にある付箋同士の関係を判定してください。
sectionCards が今回の区間、before と after がその前後の区間です。
必ず片方を sectionCards、もう片方を before または after から選び、付箋の id をそのまま使います。
cause は原因から結果、example は一般論から具体例、supplement は補足する側から補足される側、contrast は対比です。
明確な関係だけを links に返し、共通の話題に触れているだけなら矢印を作らないでください。`,
      responseMimeType: "application/json",
      responseJsonSchema: REVIEW_LINKS_JSON_SCHEMA,
      temperature: 0.2,
      thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
    },
  });
  return ReviewedLinks.parse(JSON.parse(response.text ?? "{}")).links;
}

export function resolveSectionLinks(req: ConnectSectionsRequest, links: z.infer<typeof ReviewedLinks>["links"]): Link[] {
  const section = new Set(req.sectionCards.map(({ id }) => id));
  const context = new Set([...req.before, ...req.after].map(({ id }) => id).filter((id) => !section.has(id)));
  return resolveProposedLinks(links.filter(({ from, to }) =>
    (section.has(from) && context.has(to)) || (section.has(to) && context.has(from))));
}

export function resolveReviewedLinks(req: ReviewLinksRequest, links: z.infer<typeof ReviewedLinks>["links"]): Link[] {
  const id = req.card.id;
  const neighborIds = new Set(req.neighbors.map((card) => card.id));
  const priorNeighbors = new Set(req.links.flatMap(({ from, to }) => from === id ? [to] : to === id ? [from] : []));
  const keyOf = ({ from, to, type }: z.infer<typeof ReviewedLinks>["links"][number]) =>
    JSON.stringify([type, ...(type === "contrast" ? [from, to].sort() : [from, to])]);
  const previous = new Map(req.links.map((link) => [keyOf(link), link]));
  const seen = new Set<string>();
  return links.flatMap((link) => {
    const other = link.from === id ? link.to : link.to === id ? link.from : null;
    if (!other || other === id || !priorNeighbors.has(other) || !neighborIds.has(other)) return [];
    const key = keyOf(link);
    if (seen.has(key)) return [];
    seen.add(key);
    return [previous.get(key) ?? { ...link, id: `link-${link.from}-${link.to}-${link.type}`, status: "proposed" }];
  });
}

/**
 * 補正のうち、使ってよいものだけ残す
 * - 範囲外の番号・元と同じ文・長さが大きく変わるもの（書き換えすぎ）は捨てる
 */
function acceptCorrections(raw: { index: number; text: string }[], lines: string[]) {
  const seen = new Set<number>();
  return raw.flatMap(({ index, text }) => {
    const original = lines[index];
    const fixed = text.trim();
    if (original === undefined || !fixed || seen.has(index)) return [];
    if (fixed.replace(/[。、！？\s]/g, "") === original.replace(/[。、！？\s]/g, "")) return [];
    if (fixed.length > original.length * 1.6 + 6 || fixed.length < original.length * 0.5) return [];
    seen.add(index);
    return [{ index, text: fixed }];
  });
}

/** 仮のidを本物のidに置き換え、つながらない矢印・重複・自分への矢印を捨てる */
function toResponse(raw: z.infer<typeof GeminiAnalysis>, req: AnalyzeRequest): AnalyzeResponse {
  const now = Date.now();
  const base = `card-${now}-${Math.random().toString(36).slice(2, 7)}`;
  const lines = linesOf(req);
  const idMap = new Map<string, string>();
  const cards: Card[] = [];
  raw.cards.forEach((c, i) => {
    const text = c.text.trim();
    if (!text || idMap.has(c.id)) return;
    // 番号が範囲外でも付箋ごと捨てず、正しい番号だけ残す。
    // 1つも正しくなければ、関係ない文に結びつけず「元の発言がわからない付箋」にする（source は空）
    const indexes = [...new Set(c.sourceLineIndexes)]
      .filter((index) => index >= 0 && index < lines.length)
      .sort((a, b) => a - b);
    const id = `${base}-${i}`;
    idMap.set(c.id, id);
    const source = indexes.map((index) => lines[index]).join("\n");
    cards.push({ id, text, source, createdAt: now + i, ...(indexes.length ? { sourceLineIndex: indexes[0] } : {}) });
  });

  const known = new Set(req.recentCards.map((c) => c.id));
  const resolve = (id: string) => idMap.get(id) ?? (known.has(id) ? id : null);
  const links: z.infer<typeof ReviewedLinks>["links"] = [];
  for (const l of raw.links) {
    const from = resolve(l.from);
    const to = resolve(l.to);
    if (!from || !to || from === to) continue;
    if (!idMap.has(l.from) && !idMap.has(l.to)) continue; // 既存どうしの矢印は今回は作らない
    links.push({ from, to, type: l.type });
  }
  return { cards, links: resolveProposedLinks(links), corrections: acceptCorrections(raw.corrections, lines) };
}

function resolveProposedLinks(links: z.infer<typeof ReviewedLinks>["links"]): Link[] {
  const causalPairs = new Set(links.filter((link) => link.type === "cause").map(({ from, to }) => JSON.stringify([from, to])));
  const seen = new Set<string>();
  return links.filter(({ from, to, type }) => {
    if (type === "cause" && causalPairs.has(JSON.stringify([to, from]))) return false;
    const endpoints = type === "contrast" ? [from, to].sort() : [from, to];
    const key = JSON.stringify([type, ...endpoints]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).map(({ from, to, type }) => ({ id: `link-${from}-${to}-${type}`, from, to, type, status: "proposed" }));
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
  let uploadedName: string | undefined;

  try {
    let audioPart;
    if (file.size <= INLINE_LIMIT) {
      const base64 = Buffer.from(await file.arrayBuffer()).toString("base64");
      audioPart = createPartFromBase64(base64, mimeType);
    } else {
      let uploaded = await ai.files.upload({ file, config: { mimeType } });
      uploadedName = uploaded.name;
      if (!uploadedName) throw new Error("音声ファイルの準備に失敗しました");

      // 大きいファイルは処理が終わるまで待つ
      for (let i = 0; uploaded.state === FileState.PROCESSING && i < 60; i++) {
        await new Promise((r) => setTimeout(r, 2000));
        uploaded = await ai.files.get({ name: uploadedName });
      }
      if (uploaded.state !== FileState.ACTIVE || !uploaded.uri) {
        throw new Error("音声ファイルの準備に失敗しました");
      }
      audioPart = createPartFromUri(uploaded.uri, uploaded.mimeType ?? mimeType);
    }

    const response = await generate(ai, {
      contents: [{ role: "user", parts: [audioPart, { text: TRANSCRIBE_PROMPT }] }],
      config: {
        responseMimeType: "application/json",
        responseJsonSchema: jsonSchema(TranscribeResponse),
        temperature: 0,
        thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL }, // 書き起こしに考える必要はない
      },
    }, TRANSCRIBE_TIMEOUT_MS);
    const parsed = TranscribeResponse.parse(JSON.parse(response.text ?? "{}"));
    return { sentences: parsed.sentences.map((s) => s.trim()).filter(Boolean) };
  } finally {
    if (uploadedName) await ai.files.delete({ name: uploadedName }).catch(() => {});
  }
}
