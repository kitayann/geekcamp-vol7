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
    const style = getComputedStyle(card);
    return {
      rect: toBoard(card.getBoundingClientRect()),
      lines: readTextLines(text, toBoard),
      font: `${textStyle.fontWeight} ${textStyle.fontSize} ${textStyle.fontFamily}`,
      color: textStyle.color,
      background: style.backgroundColor,
      border: style.borderTopColor,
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

  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const { rect } of [...notes, ...edges]) {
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
  context.lineWidth = 1;
  for (const note of notes) {
    const { x, y, width, height } = note.rect;
    context.beginPath();
    context.roundRect(x, y, width, height, 4);
    context.fillStyle = note.background;
    context.fill();
    context.strokeStyle = note.border;
    context.stroke();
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
