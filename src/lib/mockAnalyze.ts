import type { AnalyzeRequest, AnalyzeResponse, Link, RelationType } from "./schema";

/**
 * AIの代わりのダミー処理（Geminiをつなぐまでの仮）
 * - 区切った文をそのまま付箋にする
 * - 直前の付箋とキーワードで矢印をつなぐ
 */
export function mockAnalyze(req: AnalyzeRequest): AnalyzeResponse {
  const now = Date.now();
  const id = `card-${now}-${Math.random().toString(36).slice(2, 7)}`;
  const text = req.chunk.length > 60 ? `${req.chunk.slice(0, 60)}…` : req.chunk;
  const links: Link[] = [];

  const prev = req.recentCards.at(-1);
  if (prev) {
    const { type, newIsFrom } = guess(req.chunk);
    links.push({
      id: `link-${id}`,
      from: newIsFrom ? id : prev.id,
      to: newIsFrom ? prev.id : id,
      type,
      status: "proposed",
    });
  }

  return { cards: [{ id, text, source: req.chunk, createdAt: now }], links };
}

function guess(text: string): { type: RelationType; newIsFrom: boolean } {
  if (/なぜなら|というのも|からです|ためです/.test(text)) return { type: "cause", newIsFrom: true }; // 新しい文が原因
  if (/その結果|だから|そのため|したがって/.test(text)) return { type: "cause", newIsFrom: false }; // 新しい文が結果
  if (/例えば|たとえば|具体的には|実際に/.test(text)) return { type: "example", newIsFrom: true };
  if (/しかし|一方で|でも|逆に|ただし/.test(text)) return { type: "contrast", newIsFrom: true };
  return { type: "supplement", newIsFrom: true };
}
