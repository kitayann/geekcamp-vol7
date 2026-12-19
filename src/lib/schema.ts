import { z } from "zod";

/**
 * 全員共通のデータの形（フロント・音声・バックエンドで共有）
 * ここを変えるときは、Discordで全員に相談してから！
 */

/** 矢印の種類（関係性）。AIにはこの中から選ばせる */
export const RelationType = z.enum(["cause", "example", "supplement", "contrast"]);
export type RelationType = z.infer<typeof RelationType>;

/** 画面に出す名前（cause は from=原因 → to=結果 の向きで「原因・結果」を表す） */
export const RELATION_LABELS: Record<RelationType, string> = {
  cause: "因果",
  example: "具体例",
  supplement: "補足",
  contrast: "対比",
};

export const RELATION_COLORS: Record<RelationType, string> = {
  cause: "#1f6feb",
  example: "#f08c00",
  supplement: "#2f9e44",
  contrast: "#e03131",
};

/** 付箋 */
export const Card = z.object({
  id: z.string(),
  sourceLineIndex: z.number().int().nonnegative().optional(),
  text: z.string().min(1), // AIが要約した内容（付箋に表示する文）
  source: z.string(), // 元の文字起こし
  createdAt: z.number(), // 作られた時刻（ミリ秒）
});
export type Card = z.infer<typeof Card>;

/** 矢印 */
export const Link = z.object({
  id: z.string(),
  from: z.string(), // 矢印の根元の付箋ID
  to: z.string(), // 矢印の先の付箋ID
  type: RelationType,
  status: z.enum(["proposed", "confirmed"]), // proposed=AIの提案（点線） / confirmed=確定（実線）
});
export type Link = z.infer<typeof Link>;

/** POST /api/analyze に送るもの */
export const MAX_ANALYZE_LINE_LENGTH = 1000;
export const MAX_CARD_TEXT_LENGTH = 1000;
export const ReviewLinksRequest = z.object({
  mode: z.literal("review-links"),
  card: Card.pick({ id: true, text: true }).extend({ text: z.string().trim().min(1).max(MAX_CARD_TEXT_LENGTH) }),
  previousText: z.string().min(1),
  neighbors: z.array(Card.pick({ id: true, text: true })).max(5000),
  links: z.array(Link).max(10_000),
});
export type ReviewLinksRequest = z.infer<typeof ReviewLinksRequest>;
const SectionCard = Card.pick({ id: true, text: true });
export const ConnectSectionsRequest = z.object({
  mode: z.literal("connect-sections"),
  sectionCards: z.array(SectionCard).min(1).max(20),
  before: z.array(SectionCard).max(15),
  after: z.array(SectionCard).max(15),
});
export type ConnectSectionsRequest = z.infer<typeof ConnectSectionsRequest>;
const ChunkRequest = z.object({
  mode: z.literal("chunk").optional(),
  chunk: z.string().min(1).max(5000), // 区切った文字起こし
  lines: z.array(z.string().min(1).max(MAX_ANALYZE_LINE_LENGTH)).max(30).optional(), // chunk を文ごとに分けたもの（聞き間違いの補正に使う）
  recentCards: z.array(Card.pick({ id: true, text: true })).max(20), // 関係を判断するための既存の付箋
});
export const AnalyzeRequest = z.union([
  ChunkRequest,
  z.object({
    mode: z.literal("rebuild"),
    lines: z.array(z.string().min(1).max(MAX_ANALYZE_LINE_LENGTH)).min(1).max(5000)
      .refine((lines) => lines.reduce((length, line) => length + line.length, 0) <= 250_000),
    recentCards: z.array(Card.pick({ id: true, text: true })).max(5000),
    manuallyHandled: z.array(Card.pick({ text: true, source: true })).max(5000).optional(),
  }),
]);
export type AnalyzeRequest = z.infer<typeof AnalyzeRequest>;

export type BoardAnalysisRequest = AnalyzeRequest | ReviewLinksRequest | ConnectSectionsRequest;

export const analysisTimeoutMs = (mode: BoardAnalysisRequest["mode"]) => mode === "rebuild" ? 55_000 : 25_000;

/** 聞き間違いの補正（lines の index 番目の文を text に直す） */
export const Correction = z.object({
  index: z.number().int().min(0),
  text: z.string().min(1),
});
export type Correction = z.infer<typeof Correction>;

/** POST /api/analyze から返ってくるもの */
export const AnalyzeResponse = z.object({
  cards: z.array(Card), // 新しい付箋
  links: z.array(Link), // 新しい矢印（既存の付箋とつないでもOK）
  corrections: z.array(Correction).default([]), // 明らかな聞き間違いを直した文（無ければ空）
});
export type AnalyzeResponse = z.infer<typeof AnalyzeResponse>;

/** POST /api/transcribe から返ってくるもの（録音ファイルの文字起こし） */
export const TranscribeResponse = z.object({
  sentences: z.array(z.string().min(1)), // 句読点付きの文のならび
});
export type TranscribeResponse = z.infer<typeof TranscribeResponse>;

/**
 * 文字起こしできるファイルの上限（MB）
 * Cloud Run は1リクエスト32MiBまでなので、フォームの付加分も含めて収まるように少し下げてある
 */
export const MAX_AUDIO_MB = 30;
export const MAX_AUDIO_BYTES = MAX_AUDIO_MB * 1024 * 1024;
