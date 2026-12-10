import type { AnalyzeRequest, AnalyzeResponse, Card, Link, RelationType } from "./schema";

/**
 * AIの代わりのダミー処理（GEMINI_API_KEY が無いときに使う）
 * - 区切った文を、文ごとに付箋にする
 * - 直前の付箋と、文頭のつなぎ言葉で矢印をつなぐ
 */
export function mockAnalyze(req: AnalyzeRequest): AnalyzeResponse {
  const now = Date.now();
  const base = `card-${now}-${Math.random().toString(36).slice(2, 7)}`;
  const sentences = req.chunk.match(/[^。！？!?]+[。！？!?]?/g)?.map((s) => s.trim()).filter(Boolean) ?? [];

  const cards: Card[] = sentences.slice(0, 8).map((s, i) => ({
    id: `${base}-${i}`,
    text: s.length > 40 ? `${s.slice(0, 40)}…` : s,
    source: s,
    createdAt: now + i,
  }));

  const links: Link[] = [];
  let prev = req.recentCards.at(-1)?.id;
  for (const card of cards) {
    if (prev) {
      const { type, newIsFrom } = guess(card.source);
      links.push({
        id: `link-${card.id}`,
        from: newIsFrom ? card.id : prev,
        to: newIsFrom ? prev : card.id,
        type,
        status: "proposed",
      });
    }
    prev = card.id;
  }
  return { cards, links, corrections: [] }; // ダミーでは聞き間違いの補正はしない
}

function guess(text: string): { type: RelationType; newIsFrom: boolean } {
  if (/なぜなら|というのも|からです|ためです/.test(text)) return { type: "cause", newIsFrom: true }; // 新しい文が原因
  if (/その結果|だから|そのため|したがって|なので/.test(text)) return { type: "cause", newIsFrom: false }; // 新しい文が結果
  if (/例えば|たとえば|具体的には|実際に/.test(text)) return { type: "example", newIsFrom: true };
  if (/しかし|一方で|でも|逆に|ただし/.test(text)) return { type: "contrast", newIsFrom: true };
  if (/^(また|同様に|次に|さらに|もう一つ|2つ目|二つ目|それから)/.test(text)) return { type: "parallel", newIsFrom: false }; // 先の文 → 新しい文
  return { type: "supplement", newIsFrom: true };
}
