const PADDING = 28;
const MAX_SIDE = 8192;
const MAX_PIXELS = 16_000_000;

type Rect = { x: number; y: number; width: number; height: number };
type Point = { x: number; y: number };

function readTextLines(text: HTMLElement, toBoard: (rect: DOMRect) => Rect) {
  const content = text.firstChild;
  const lines: { x: number; y: number; text: string }[] = [];
  if (!(content instanceof Text)) return lines;

  // Read the browser's wrapped lines so Japanese and edited multiline text match the board.
  const range = document.createRange();
  let offset = 0;
  for (const character of content.data) {
    range.setStart(content, offset);
    offset += character.length;
    range.setEnd(content, offset);
    if (character === "\n" || character === "\r") continue;
    const rect = toBoard(range.getBoundingClientRect());
    const last = lines.at(-1);
    if (last && Math.abs(last.y - rect.y - rect.height / 2) < 0.5) {
      last.text += character;
    } else {
      lines.push({ x: rect.x, y: rect.y + rect.height / 2, text: character });
    }
  }
  return lines;
}

function drawArrow(context: CanvasRenderingContext2D, tip: Point, base: Point) {
  const angle = Math.atan2(tip.y - base.y, tip.x - base.x);
  context.save();
  context.translate(tip.x, tip.y);
  context.rotate(angle);
  context.beginPath();
  context.moveTo(0, 0);
  context.lineTo(-10, -4.5);
  context.lineTo(-10, 4.5);
  context.closePath();
  context.fill();
  context.restore();
}

export async function saveBoardImage(board: HTMLElement) {
  const viewport = board.querySelector<HTMLElement>(".react-flow__viewport");
  if (!viewport) throw new Error("Board viewport is missing");
  const origin = viewport.getBoundingClientRect();
  const transform = getComputedStyle(viewport).transform;
  const zoom = transform === "none" ? 1 : new DOMMatrixReadOnly(transform).a;
  const toBoard = (rect: DOMRect): Rect => ({
    x: (rect.left - origin.left) / zoom,
    y: (rect.top - origin.top) / zoom,
    width: rect.width / zoom,
    height: rect.height / zoom,
  });
  const cards = Array.from(viewport.querySelectorAll<HTMLElement>("[data-image-card]"));
  if (!cards.length) throw new Error("Board is empty");
  const notes = cards.map((card) => {
    const text = card.querySelector<HTMLElement>("[data-image-card-text]")!;
    const textStyle = getComputedStyle(text);
    const tape = card.querySelector<HTMLElement>("[data-image-tape]");
    return {
      // 傾きを除いた位置と大きさ（傾きは画像では省く）
      rect: (() => {
        const box = toBoard(card.getBoundingClientRect());
        const width = card.offsetWidth;
        const height = card.offsetHeight;
        return { x: box.x + (box.width - width) / 2, y: box.y + (box.height - height) / 2, width, height };
      })(),
      lines: readTextLines(text, toBoard),
      font: `${textStyle.fontWeight} ${textStyle.fontSize} ${textStyle.fontFamily}`,
      color: textStyle.color,
      paper: card.dataset.paper ?? "#ffe79a",
      curl: card.dataset.curl ?? "#f3cf63",
      curlSize: Number(card.dataset.curlSize ?? 22),
      tape: tape ? { color: card.dataset.tape ?? "#f4b740", rect: toBoard(tape.getBoundingClientRect()) } : null,
    };
  });
  const edges = Array.from(viewport.querySelectorAll<SVGGElement>("[data-image-edge]")).flatMap((group) => {
    const path = group.querySelector<SVGPathElement>(".react-flow__edge-path");
    const d = path?.getAttribute("d");
    if (!path || !d) return [];
    const style = getComputedStyle(path);
    const length = path.getTotalLength();
    const offset = Math.min(8, length);
    return [{
      path: new Path2D(d),
      rect: path.getBBox(),
      color: style.stroke,
      dash: style.strokeDasharray === "none" ? [] : style.strokeDasharray.split(/[ ,]+/).map(parseFloat),
      start: group.hasAttribute("data-arrow-start") ? path.getPointAtLength(0) : null,
      afterStart: path.getPointAtLength(offset),
      end: path.getPointAtLength(length),
      beforeEnd: path.getPointAtLength(length - offset),
      label: group.dataset.label,
      labelX: Number(group.dataset.labelX),
      labelY: Number(group.dataset.labelY),
    }];
  });

  // 「ここから新しく始める」の区切り線
  const dividers = Array.from(viewport.querySelectorAll<HTMLElement>("[data-image-divider]")).map((divider) => ({
    rect: toBoard(divider.getBoundingClientRect()),
    label: divider.dataset.label ?? "",
  }));

  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const { rect } of [...notes, ...edges, ...dividers]) {
    left = Math.min(left, rect.x);
    top = Math.min(top, rect.y);
    right = Math.max(right, rect.x + rect.width);
    bottom = Math.max(bottom, rect.y + rect.height);
  }
  for (const edge of edges) {
    if (!edge.label) continue;
    left = Math.min(left, edge.labelX - 34);
    right = Math.max(right, edge.labelX + 34);
    top = Math.min(top, edge.labelY - 12);
    bottom = Math.max(bottom, edge.labelY + 12);
  }
  const width = right - left + PADDING * 2;
  const height = bottom - top + PADDING * 2;
  const scale = Math.min(2, MAX_SIDE / width, MAX_SIDE / height, Math.sqrt(MAX_PIXELS / (width * height)));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.floor(width * scale));
  canvas.height = Math.max(1, Math.floor(height * scale));
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Canvas is unavailable");
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.scale(scale, scale);
  context.translate(PADDING - left, PADDING - top);
  context.textBaseline = "middle";

  for (const divider of dividers) {
    const { x, y, width, height } = divider.rect;
    const middle = y + height / 2;
    context.font = "700 12px sans-serif";
    context.textAlign = "left";
    const labelWidth = context.measureText(divider.label).width + 24;
    context.strokeStyle = "#9ca3af";
    context.lineWidth = 2;
    context.setLineDash([6, 5]);
    context.beginPath();
    context.moveTo(x + labelWidth + 8, middle);
    context.lineTo(x + width, middle);
    context.stroke();
    context.setLineDash([]);
    context.fillStyle = "#f3f4f6";
    context.beginPath();
    context.roundRect(x, middle - 11, labelWidth, 22, 11);
    context.fill();
    context.fillStyle = "#374151";
    context.fillText(divider.label, x + 12, middle);
  }

  for (const edge of edges) {
    context.strokeStyle = edge.color;
    context.lineWidth = 2;
    context.setLineDash(edge.dash);
    context.stroke(edge.path);
    context.fillStyle = edge.color;
    if (edge.start) drawArrow(context, edge.start, edge.afterStart);
    drawArrow(context, edge.end, edge.beforeEnd);
  }
  context.setLineDash([]);
  context.font = "700 10px sans-serif";
  context.textAlign = "center";
  for (const edge of edges) {
    if (!edge.label) continue;
    const width = context.measureText(edge.label).width + 8;
    context.fillStyle = "#ffffff";
    context.fillRect(edge.labelX - width / 2, edge.labelY - 8, width, 16);
    context.fillStyle = edge.color;
    context.fillText(edge.label, edge.labelX, edge.labelY);
  }

  context.textAlign = "left";
  for (const note of notes) {
    const { x, y, width, height } = note.rect;
    const curl = note.curlSize;
    // 紙（右下を切り落とす）
    context.save();
    context.shadowColor = "rgba(60, 40, 0, 0.18)";
    context.shadowBlur = 8;
    context.shadowOffsetY = 3;
    context.beginPath();
    context.moveTo(x, y);
    context.lineTo(x + width, y);
    context.lineTo(x + width, y + height - curl);
    context.lineTo(x + width - curl, y + height);
    context.lineTo(x, y + height);
    context.closePath();
    context.fillStyle = note.paper;
    context.fill();
    context.restore();
    // めくれた角
    context.beginPath();
    context.moveTo(x + width - curl, y + height - curl);
    context.lineTo(x + width, y + height - curl);
    context.lineTo(x + width - curl, y + height);
    context.closePath();
    context.fillStyle = note.curl;
    context.fill();
    // テープ
    if (note.tape) {
      const { rect } = note.tape;
      context.globalAlpha = 0.9;
      context.fillStyle = note.tape.color;
      context.fillRect(rect.x + 2, rect.y + 2, rect.width - 4, rect.height - 4);
      context.globalAlpha = 1;
    }
    context.fillStyle = note.color;
    context.font = note.font;
    for (const line of note.lines) context.fillText(line.text, line.x, line.y);
  }

  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((image) => image ? resolve(image) : reject(new Error("PNG encoding failed")), "image/png");
  });
  const url = URL.createObjectURL(blob);
  const download = document.createElement("a");
  download.href = url;
  download.download = "sticky-board.png";
  document.body.append(download);
  download.click();
  download.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
