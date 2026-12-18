import type { AnalyzeRequest, AnalyzeResponse, Card, ConnectSectionsRequest, Link, ReviewLinksRequest } from "./schema";

/**
 * AIの代わりのダミー処理（GEMINI_API_KEY が無いときに使う）
 * - 区切った文を、文ごとに付箋にする
 * - 直前の付箋と、文頭のつなぎ言葉で矢印をつなぐ
 */
export function mockAnalyze(req: AnalyzeRequest): AnalyzeResponse {
  const now = Date.now();
  const base = `card-${now}-${Math.random().toString(36).slice(2, 7)}`;
  const rebuilding = req.mode === "rebuild";
  const sentences = rebuilding
    ? req.lines
    : req.lines ?? req.chunk.match(/[^。！？!?]+[。！？!?]?/g)?.map((s) => s.trim()).filter(Boolean) ?? [];

  const cards: Card[] = (rebuilding ? sentences : sentences.slice(0, 8)).map((s, i) => ({
    id: `${base}-${i}`,
    text: s.length > 40 ? `${s.slice(0, 40)}…` : s,
    source: s,
    createdAt: now + i,
    sourceLineIndex: i,
  }));

  const links: Link[] = [];
  let prev = req.recentCards.at(-1)?.id;
  let general = prev;
  for (const card of cards) {
    const relation = guess(card.source);
    if (prev && relation) {
      const { type, newIsFrom } = relation;
      links.push({
        id: `link-${card.id}`,
        from: type === "example" ? general ?? prev : newIsFrom ? card.id : prev,
        to: newIsFrom ? prev : card.id,
        type,
        status: "proposed",
      });
    }
    if (relation?.type !== "example") general = card.id;
    prev = card.id;
  }
  return { cards, links, corrections: [] }; // ダミーでは聞き間違いの補正はしない
}

function guess(text: string): { type: Link["type"]; newIsFrom: boolean } | null {
  if (/^(なぜなら|というのも)/.test(text)) return { type: "cause", newIsFrom: true };
  if (/^(その結果|だから(?!といって)|そのため|したがって|なので)/.test(text)) return { type: "cause", newIsFrom: false };
  if (/^(例えば|たとえば|具体的には)/.test(text)) return { type: "example", newIsFrom: false };
  if (/^(しかし|一方で|でも[、,\s]|逆に[、,\s]|ただし)/.test(text)) return { type: "contrast", newIsFrom: true };
  if (/^(補足すると|付け加えると|なお[、,\s])/.test(text)) return { type: "supplement", newIsFrom: true };
  return null;
}

export function mockReviewLinks(req: ReviewLinksRequest) {
  const normalize = (text: string) => text.replace(/[。、！？!?\s]/g, "");
  if (normalize(req.previousText) === normalize(req.card.text)) return req.links;
  const relation = guess(req.card.text);
  if (!relation) return [];
  const id = req.card.id;
  return req.neighbors.map((neighbor) => ({
    from: relation.newIsFrom ? id : neighbor.id,
    to: relation.newIsFrom ? neighbor.id : id,
    type: relation.type,
  }));
}

export function mockConnectSections({ sectionCards, before, after }: ConnectSectionsRequest) {
  return [[before.at(-1), sectionCards[0]], [sectionCards.at(-1), after[0]]].flatMap(([earlier, later]) => {
    if (!earlier || !later) return [];
    const relation = guess(later.text);
    if (!relation) return [];
    const { type, newIsFrom } = relation;
    return [{ from: newIsFrom ? later.id : earlier.id, to: newIsFrom ? earlier.id : later.id, type }];
  });
}
