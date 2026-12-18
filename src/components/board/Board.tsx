"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Background,
  BaseEdge,
  Controls,
  Handle,
  MarkerType,
  Panel,
  Position,
  ReactFlow,
  getSmoothStepPath,
  useConnection,
  useUpdateNodeInternals,
  type Connection,
  type Edge,
  type EdgeProps,
  type Node,
  type NodeProps,
  type OnNodesChange,
  type XYPosition,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { RELATION_COLORS, RELATION_LABELS, RelationType, type Card, type Link } from "@/lib/schema";
import { saveBoardImage } from "./exportImage";
import { NOTE_COLOR_KEYS, NOTE_COLORS, NOTE_TEXT, useDefaultNoteColor, type NoteColor } from "./noteColors";

/** 付箋は正方形。文字が多いときだけ縦にのびる */
const CARD_WIDTH = 124;
const NOTE_PADDING = 12;
const NOTE_LINE = 19;
const NOTE_CHARS_PER_LINE = 8;
const CURL = 16;
const COLUMN_GAP = 58;
const ROW_GAP = 50; // テープが上に少しはみ出すぶん、少し広め
const BOARD_MARGIN = 24;
const DIVIDER_HEIGHT = 28;
const DIVIDER_INSET = 12; // 区切り線は付箋の列より少しだけ左右にはみ出させる
const cardHeight = (text: string) => Math.max(CARD_WIDTH, NOTE_PADDING * 2 + 6 + text.split("\n").reduce(
  (height, line) => height + Math.max(1, Math.ceil(line.length / NOTE_CHARS_PER_LINE)) * NOTE_LINE, 0,
));

type Port = { id: string; side: Position; offset: number; type: "source" | "target" };
type ManageCard = (id: string, kind: "edit" | "delete") => void;
type SetCardColor = (id: string, color: NoteColor) => void;
type CardNode = Node<{
  text: string;
  source: string;
  ports: Port[];
  color: NoteColor;
  onManageCard: ManageCard;
  onColor: SetCardColor;
}, "card">;
type DividerNode = Node<{
  label: string;
  width: number;
  onRemove: () => void;
}, "divider">;
type GhostNode = Node<Record<string, never>, "ghost">;
type BoardNode = CardNode | DividerNode | GhostNode;
type RelationEdge = Edge<{
  route: "horizontal" | "vertical" | "diagonal" | "free";
  bend?: { startY: number; endY: number; gutter?: number };
}, "relation">;

function layout(cards: Card[], links: Link[], columns: number) {
  const byId = new Map(cards.map((card) => [card.id, card]));
  const order = new Map(cards.map((card, index) => [card.id, index]));
  const exampleParents = new Map<string, string[]>();
  const branchParents = new Map<string, Set<string>>();
  const contrasts = new Map<string, Set<string>>();
  const causes = new Map<string, Set<string>>();
  for (const link of links) {
    if (!byId.has(link.from) || !byId.has(link.to) || link.from === link.to) continue;
    const [parent, child] = link.type === "supplement" ? [link.to, link.from] : [link.from, link.to];
    if (link.type === "contrast" || link.type === "cause") {
      const [first, second] = order.get(parent)! < order.get(child)! ? [parent, child] : [child, parent];
      const relations = link.type === "contrast" ? contrasts : causes;
      if (!relations.has(second)) relations.set(second, new Set());
      relations.get(second)!.add(first);
      if (link.type === "contrast") continue;
    }
    if (link.type === "example") {
      if (!exampleParents.has(child)) exampleParents.set(child, []);
      exampleParents.get(child)!.push(parent);
    }
    if (link.type === "example" || order.get(parent)! < order.get(child)!) {
      if (!branchParents.has(child)) branchParents.set(child, new Set());
      branchParents.get(child)!.add(parent);
    }
  }

  const positions = new Map<string, { row: number; column: number }>();
  const rows: Card[][] = [];
  const visiting = new Set<string>();
  function place(card: Card) {
    if (positions.has(card.id) || visiting.has(card.id)) return;
    visiting.add(card.id);
    for (const parentId of exampleParents.get(card.id) ?? []) {
      place(byId.get(parentId)!);
    }
    visiting.delete(card.id);

    const currentRow = rows.at(-1);
    const parents = [...(branchParents.get(card.id) ?? [])];
    const sharesParent = parents.some((parent) => currentRow?.every(
      (peer) => branchParents.get(peer.id)?.has(parent),
    ));
    const contrastsWithPrevious = currentRow?.length === 1 && contrasts.get(card.id)?.has(currentRow[0].id);
    const parentOnCurrentRow = parents.some((parent) => positions.get(parent)?.row === rows.length - 1);
    const exampleParentOnCurrentRow = exampleParents.get(card.id)?.some(
      (parent) => positions.get(parent)?.row === rows.length - 1,
    );
    const previous = currentRow?.at(-1);
    const continuesCause = currentRow && currentRow.length < columns && previous
      && causes.get(card.id)?.has(previous.id);
    const sharesRow = !exampleParentOnCurrentRow && (
      continuesCause || (!parentOnCurrentRow && (sharesParent || contrastsWithPrevious))
    );
    const row = sharesRow ? rows.length - 1 : rows.length;
    rows[row] ??= [];
    positions.set(card.id, { row, column: rows[row].length });
    rows[row].push(card);
  }
  cards.forEach(place);
  return rows;
}

function packRows(rows: Card[][], links: Link[], columns: number) {
  const adjacent = new Map<string, Set<string>>();
  const linked = new Set<string>();
  for (const { from, to, type } of links) {
    linked.add(from);
    linked.add(to);
    if (type === "contrast") continue;
    if (!adjacent.has(from)) adjacent.set(from, new Set());
    if (!adjacent.has(to)) adjacent.set(to, new Set());
    adjacent.get(from)!.add(to);
    adjacent.get(to)!.add(from);
  }

  const packed: Card[][] = [];
  let band: Card[][] = [];
  let bandWidth = 0;
  let bandIds = new Set<string>();
  for (let i = 0; i < rows.length; i++) {
    const group = [rows[i]];
    const next = rows[i + 1];
    // Keep a consecutive pair or a branch together when filling the available width.
    if (next && rows[i].length === 1 && next.every((card) => adjacent.get(rows[i][0].id)?.has(card.id))) {
      group.push(next);
      i++;
    }
    const width = Math.max(...group.map((row) => row.length));
    const groupCards = group.flat();
    const connected = groupCards.some(({ id }) => {
      for (const neighbor of adjacent.get(id) ?? []) {
        if (bandIds.has(neighbor)) return true;
      }
      return false;
    });
    const isolated = groupCards.length === 1 && !linked.has(groupCards[0].id);
    if (bandWidth && (bandWidth + width > columns || connected || isolated)) {
      packed.push(...band);
      band = [];
      bandWidth = 0;
      bandIds = new Set();
    }
    if (isolated) {
      packed.push(rows[i]);
      continue;
    }
    group.forEach((row, offset) => {
      band[offset] ??= [];
      row.forEach((card, column) => { band[offset][bandWidth + column] = card; });
    });
    groupCards.forEach(({ id }) => bandIds.add(id));
    bandWidth += width;
  }
  return [...packed, ...band];
}

/** 手で動かした付箋の位置（付箋ID → 位置）。動かした付箋につながる矢印は、位置関係から向きを決めて引く */
type ManualPositions = Record<string, XYPosition>;

/** ボードに保存する見た目（手で動かした位置と、付箋ごとに選んだ色） */
export type BoardLayout = { positions: ManualPositions; colors: Record<string, NoteColor> };

/**
 * 「ここから新しく始める」の区切り。start 番目の文（line-◯◯ の番号）から先が、この区切りに入る
 * 区切りが無い最初の部分は 0 番目、sections[i] から先は i+1 番目として数える
 */
export type BoardSection = { id: string; start: number; createdAt: number };

const sectionTime = new Intl.DateTimeFormat("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
/** 区切りの見出し（index は sections の中の位置） */
export function sectionLabel(section: BoardSection, index: number) {
  return `話題 ${index + 2} ・ ${sectionTime.format(section.createdAt)}`;
}
/** 何番目の文が、どの区切りに入るか（0 = 区切りより前） */
export function sectionIndexOf(sections: BoardSection[], lineNumber: number) {
  return sections.filter(({ start }) => start <= lineNumber).length;
}

type Sections = { list: BoardSection[]; ofCard: Map<string, number>; onRemove: (id: string) => void };

type NoteLook = { colors: Record<string, NoteColor>; fallback: NoteColor; onColor: SetCardColor };

function buildGraph(
  cards: Card[], links: Link[], columns: number, onManageCard: ManageCard, manual: ManualPositions, look: NoteLook,
  sections: Sections, generating: boolean,
) {
  const cardIds = new Set(cards.map(({ id }) => id));
  const validLinks = links.filter(({ from, to }) => from !== to && cardIds.has(from) && cardIds.has(to));
  // 区切りごとに並べて、上から順に積む（区切りをまたぐ矢印は、並べ方には使わず線だけ引く）
  const bands = Array.from({ length: sections.list.length + 1 }, (_, index) => {
    const inBand = cards.filter(({ id }) => (sections.ofCard.get(id) ?? 0) === index);
    const ids = new Set(inBand.map(({ id }) => id));
    const inner = validLinks.filter(({ from, to }) => ids.has(from) && ids.has(to));
    return inBand.length ? packRows(layout(inBand, inner, columns), inner, columns) : [];
  });
  const positions = new Map<string, { row: number; column: number }>();
  const nodes = new Map<string, CardNode>();
  const dividers: DividerNode[] = [];
  const rowBounds: { top: number; bottom: number }[] = [];
  const dividerWidth = Math.max(280, columns * (CARD_WIDTH + COLUMN_GAP) - COLUMN_GAP + DIVIDER_INSET * 2);
  let y = 0;
  let index = 0;
  bands.forEach((rows, band) => {
    const section = sections.list[band - 1];
    if (section) {
      const top = index ? y - ROW_GAP / 2 + 4 : y; // 前の付箋との間に置く
      dividers.push({
        id: `divider-${section.id}`,
        type: "divider",
        position: { x: -DIVIDER_INSET, y: top },
        draggable: false,
        selectable: false,
        data: { label: sectionLabel(section, band - 1), width: dividerWidth, onRemove: () => sections.onRemove(section.id) },
      });
      y = top + DIVIDER_HEIGHT + ROW_GAP / 2 + 8;
    }
    rows.forEach((row) => {
      let height = 0;
      row.forEach((card, column) => {
        positions.set(card.id, { row: index, column });
        nodes.set(card.id, {
          id: card.id,
          type: "card",
          className: "[&:has([data-card-actions-open])]:z-10!",
          position: manual[card.id] ?? { x: column * (CARD_WIDTH + COLUMN_GAP), y },
          data: {
            text: card.text,
            source: card.source,
            ports: [],
            color: look.colors[card.id] ?? look.fallback,
            onManageCard,
            onColor: look.onColor,
          },
        });
        height = Math.max(height, cardHeight(card.text));
      });
      rowBounds.push({ top: y, bottom: y + height });
      y += height + ROW_GAP;
      index++;
    });
  });
  // 作成中は、次の付箋が出るあたり（いちばん下）に仮の付箋を置く
  const ghost: GhostNode[] = generating
    ? [{ id: "generating", type: "ghost", position: { x: 0, y }, draggable: false, selectable: false, data: {} }]
    : [];

  const lanes: { start: number; end: number }[][] = [];
  const exampleCounts = new Map<string, number>();
  for (const link of validLinks) {
    if (link.type === "example") {
      exampleCounts.set(link.from, (exampleCounts.get(link.from) ?? 0) + 1);
    }
  }

  const edges: RelationEdge[] = [];
  const heights = new Map(cards.map((card) => [card.id, cardHeight(card.text)]));
  const center = (id: string) => {
    const { x, y: top } = nodes.get(id)!.position;
    return { x: x + CARD_WIDTH / 2, y: top + heights.get(id)! / 2 };
  };
  for (const link of validLinks) {
    const from = positions.get(link.from)!;
    const to = positions.get(link.to)!;
    const color = RELATION_COLORS[link.type];
    const marker = { type: MarkerType.ArrowClosed, color };
    const sourceHandle = `${link.id}-source`;
    const targetHandle = `${link.id}-target`;
    const edge = {
      id: link.id,
      source: link.from,
      target: link.to,
      sourceHandle,
      targetHandle,
      type: "relation" as const,
      className: "cursor-pointer",
      interactionWidth: 18,
      label: RELATION_LABELS[link.type],
      labelStyle: { fill: color, fontWeight: 700, fontSize: 11 },
      labelBgStyle: { fill: "#ffffff", stroke: color, strokeOpacity: 0.35, strokeWidth: 1 },
      labelBgPadding: [7, 3] as [number, number],
      labelBgBorderRadius: 999,
      style: { stroke: color, strokeWidth: 2, strokeDasharray: link.status === "proposed" ? "6 5" : undefined },
      markerStart: link.type === "contrast" ? marker : undefined,
      markerEnd: marker,
    };

    if (manual[link.from] || manual[link.to]) {
      // 手で動かした付箋：中心どうしの位置関係で、出る辺と入る辺を決める
      const a = center(link.from);
      const b = center(link.to);
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const sideways = Math.abs(dx) * 0.6 > Math.abs(dy);
      const sourceSide = sideways ? (dx > 0 ? Position.Right : Position.Left) : (dy > 0 ? Position.Bottom : Position.Top);
      const targetSide = sideways ? (dx > 0 ? Position.Left : Position.Right) : (dy > 0 ? Position.Top : Position.Bottom);
      nodes.get(link.from)?.data.ports.push({ id: sourceHandle, side: sourceSide, offset: 0, type: "source" });
      nodes.get(link.to)?.data.ports.push({ id: targetHandle, side: targetSide, offset: 0, type: "target" });
      edges.push({ ...edge, data: { route: "free" } });
      continue;
    }

    const rowDistance = Math.abs(from.row - to.row);
    const horizontal = rowDistance === 0 && Math.abs(from.column - to.column) === 1;
    const rightward = from.column < to.column;
    const downward = from.row < to.row;
    let sourceSide = downward ? Position.Bottom : Position.Top;
    let targetSide = downward ? Position.Top : Position.Bottom;
    const diagonal = rowDistance === 1 && Math.abs(from.column - to.column) === 1 && link.type === "example"
      && (exampleCounts.get(link.from) ?? 0) > 1;
    const route = horizontal ? "horizontal" : diagonal ? "diagonal" : "vertical";
    let bend: NonNullable<RelationEdge["data"]>["bend"];
    if (horizontal) {
      sourceSide = rightward ? Position.Right : Position.Left;
      targetSide = rightward ? Position.Left : Position.Right;
    } else if (!diagonal && (rowDistance !== 1 || from.column !== to.column)) {
      const start = Math.min(from.row, to.row);
      const end = Math.max(from.row, to.row);
      let lane = lanes.findIndex((ranges) => ranges.every((range) => end < range.start || start > range.end));
      if (lane < 0) lane = lanes.length;
      (lanes[lane] ??= []).push({ start, end });
      const clearance = 8 + (ROW_GAP / 2 - 11) * (lane / (lane + 3));
      const sourceRow = rowBounds[from.row];
      const targetRow = rowBounds[to.row];
      if (rowDistance === 0) {
        targetSide = Position.Top;
        bend = { startY: sourceRow.top - clearance, endY: sourceRow.top - clearance };
      } else if (rowDistance > 1) {
        bend = {
          startY: downward ? sourceRow.bottom + clearance : sourceRow.top - clearance,
          endY: downward ? targetRow.top - clearance : targetRow.bottom + clearance,
          gutter: -40 - lane * 24,
        };
      } else {
        const upper = rowBounds[start];
        const lower = rowBounds[end];
        const channel = upper.bottom + (lower.top - upper.bottom) * (0.2 + 0.6 * (lane / (lane + 3)));
        bend = { startY: channel, endY: channel };
      }
    }

    nodes.get(link.from)?.data.ports.push({ id: sourceHandle, side: sourceSide, offset: 0, type: "source" });
    nodes.get(link.to)?.data.ports.push({ id: targetHandle, side: targetSide, offset: 0, type: "target" });
    edges.push({ ...edge, data: { route, bend } });
  }

  for (const node of nodes.values()) {
    for (const side of Object.values(Position)) {
      const ports = node.data.ports.filter((port) => port.side === side);
      const spacing = side === Position.Top || side === Position.Bottom ? 8 : 28;
      const step = Math.min(spacing, 80 / (ports.length + 1));
      ports.forEach((port, i) => { port.offset = 50 + (i - (ports.length - 1) / 2) * step; });
    }
  }

  return { nodes: [...dividers, ...nodes.values(), ...ghost] as BoardNode[], edges };
}

/** 折れ線の角を丸めたパスにする（角の大きさは前後の線の長さに合わせて小さくする） */
function roundedPath(points: { x: number; y: number }[], radius = 10) {
  const clean = points.filter((p, i) => i === 0 || p.x !== points[i - 1].x || p.y !== points[i - 1].y);
  let d = `M ${clean[0].x} ${clean[0].y}`;
  for (let i = 1; i < clean.length - 1; i++) {
    const [prev, corner, next] = [clean[i - 1], clean[i], clean[i + 1]];
    const r = Math.min(radius, Math.hypot(corner.x - prev.x, corner.y - prev.y) / 2, Math.hypot(next.x - corner.x, next.y - corner.y) / 2);
    const toward = (from: typeof corner, to: typeof corner) => {
      const length = Math.hypot(to.x - from.x, to.y - from.y) || 1;
      return { x: from.x + ((to.x - from.x) / length) * r, y: from.y + ((to.y - from.y) / length) * r };
    };
    const a = toward(corner, prev);
    const b = toward(corner, next);
    d += ` L ${a.x} ${a.y} Q ${corner.x} ${corner.y} ${b.x} ${b.y}`;
  }
  const last = clean.at(-1)!;
  return `${d} L ${last.x} ${last.y}`;
}

function RelationEdgeView({
  id, data, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition,
  markerStart, markerEnd, style, label, labelStyle, labelBgStyle, labelBgPadding, labelBgBorderRadius, interactionWidth,
}: EdgeProps<RelationEdge>) {
  let path = `M ${sourceX} ${sourceY} L ${targetX} ${targetY}`;
  let labelX = (sourceX + targetX) / 2;
  let labelY = (sourceY + targetY) / 2;
  if (data?.route === "free") {
    [path, labelX, labelY] = getSmoothStepPath({
      sourceX, sourceY, sourcePosition, targetX, targetY, targetPosition, borderRadius: 10, offset: 16,
    });
  } else if (data?.route === "horizontal" && sourceY !== targetY) {
    path = roundedPath([
      { x: sourceX, y: sourceY }, { x: labelX, y: sourceY }, { x: labelX, y: targetY }, { x: targetX, y: targetY },
    ]);
  } else if (data?.route === "vertical") {
    const { gutter, startY = labelY, endY = startY } = data.bend ?? {};
    if (gutter !== undefined) {
      path = roundedPath([
        { x: sourceX, y: sourceY }, { x: sourceX, y: startY }, { x: gutter, y: startY },
        { x: gutter, y: endY }, { x: targetX, y: endY }, { x: targetX, y: targetY },
      ]);
      labelX = gutter;
      labelY = (startY + endY) / 2;
    } else {
      path = roundedPath([
        { x: sourceX, y: sourceY }, { x: sourceX, y: startY }, { x: targetX, y: startY }, { x: targetX, y: targetY },
      ]);
      labelY = startY;
    }
  }
  return (
    <g
      data-image-edge
      data-label={typeof label === "string" ? label : undefined}
      data-label-x={labelX}
      data-label-y={labelY}
      data-arrow-start={markerStart ? "" : undefined}
    >
      <BaseEdge {...{
        id, path, labelX, labelY, markerStart, markerEnd, style, label, labelStyle, labelBgStyle,
        labelBgPadding, labelBgBorderRadius, interactionWidth,
      }} />
    </g>
  );
}

/** 付箋ごとに少しだけ傾ける（IDから決めるので、描き直しても同じ角度） */
function tiltOf(id: string) {
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) | 0;
  return ((Math.abs(hash) % 5) - 2) * 0.35;
}

function CardNodeView({ id, data }: NodeProps<CardNode>) {
  const updateNodeInternals = useUpdateNodeInternals();
  const actionsRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [actionsOpen, setActionsOpen] = useState(false);
  // 矢印をドラッグ中なら、つなぎ始めた付箋のID（それ以外の付箋は全体が受け口になる）
  const connectingFrom = useConnection((connection) => connection.inProgress ? connection.fromNode.id : null);
  useEffect(() => updateNodeInternals(id), [data.ports, id, updateNodeInternals]);

  useEffect(() => {
    if (!actionsOpen) return;
    function closeOnOutsidePointer(event: PointerEvent) {
      if (actionsRef.current && !event.composedPath().includes(actionsRef.current)) setActionsOpen(false);
    }
    document.addEventListener("pointerdown", closeOnOutsidePointer);
    return () => document.removeEventListener("pointerdown", closeOnOutsidePointer);
  }, [actionsOpen]);

  function chooseAction(kind: "edit" | "delete") {
    setActionsOpen(false);
    triggerRef.current?.focus();
    data.onManageCard(id, kind);
  }

  const color = NOTE_COLORS[data.color];
  const height = cardHeight(data.text);
  return (
    <div
      data-image-card
      data-paper={color.paper}
      data-tape={color.tape}
      data-curl={color.curl}
      data-curl-size={CURL}
      className={`group/card relative font-card text-[13px] leading-[19px] font-medium wrap-anywhere
        animate-[card-in_0.35s_ease-out] [transform:rotate(var(--card-tilt))] transition-transform duration-150
        in-[.dragging]:[transform:rotate(2deg)_scale(1.03)]`}
      style={{ width: CARD_WIDTH, height, color: NOTE_TEXT, "--card-tilt": `${tiltOf(id)}deg` } as React.CSSProperties}
      onMouseLeave={() => setActionsOpen(false)}
      // 出てくるときの動きの途中で測った矢印の位置を、動き終わってから測り直す
      onAnimationEnd={() => updateNodeInternals(id)}
    >
      {/* 紙：右下の角を切り落とし、そこにめくれた角を重ねる */}
      <div aria-hidden
        className={`absolute inset-0 transition-[filter] duration-150
          [filter:drop-shadow(0_1px_1px_rgba(60,40,0,0.12))_drop-shadow(0_6px_10px_rgba(60,40,0,0.16))]
          group-hover/card:[filter:drop-shadow(0_2px_2px_rgba(60,40,0,0.14))_drop-shadow(0_12px_18px_rgba(60,40,0,0.22))]
          in-[.dragging]:[filter:drop-shadow(0_4px_4px_rgba(60,40,0,0.16))_drop-shadow(0_18px_26px_rgba(60,40,0,0.28))]`}
      >
        <div className="size-full rounded-[3px]" style={{
          background: color.paper,
          clipPath: `polygon(0 0, 100% 0, 100% calc(100% - ${CURL}px), calc(100% - ${CURL}px) 100%, 0 100%)`,
        }} />
        <div className="absolute right-0 bottom-0" style={{
          width: CURL, height: CURL,
          background: `linear-gradient(135deg, ${color.curl} 40%, color-mix(in srgb, ${color.curl} 80%, #000) 100%)`,
          clipPath: "polygon(0 0, 100% 0, 0 100%)",
          borderTopLeftRadius: 4,
        }} />
      </div>
      {/* 上に貼ったテープ（矢印の先とかぶらないよう、少し左に寄せる） */}
      <span data-image-tape aria-hidden
        className="pointer-events-none absolute -top-1.5 left-[12%] h-[14px] w-8 -rotate-3 opacity-90"
        style={{ background: color.tape }} />
      <p
        data-image-card-text
        title={`${data.source || "（元の発言はわかりません）"}\n\n（ダブルクリックで編集・ドラッグで移動）`}
        className="relative flex size-full items-center justify-center text-center whitespace-pre-wrap"
        style={{ padding: `${NOTE_PADDING + 2}px ${NOTE_PADDING - 2}px ${NOTE_PADDING}px` }}
        onDoubleClick={() => data.onManageCard(id, "edit")}
      >
        {data.text}
      </p>
      <div
        ref={actionsRef}
        data-card-actions-open={actionsOpen ? "" : undefined}
        className="nodrag nopan absolute top-1 right-1 font-sans"
        onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setActionsOpen(false); }}
        onKeyDown={(event) => {
          if (event.key === "Escape" && actionsOpen) {
            event.stopPropagation();
            setActionsOpen(false);
            triggerRef.current?.focus();
          }
        }}
      >
        <button
          ref={triggerRef}
          type="button"
          aria-label="付箋の操作"
          aria-expanded={actionsOpen}
          onClick={() => setActionsOpen(!actionsOpen)}
          className={`flex size-6 items-center justify-center rounded-full text-lg leading-none hover:bg-black/10
            focus-visible:pointer-events-auto focus-visible:opacity-100 group-hover/card:pointer-events-auto group-hover/card:opacity-100
            ${actionsOpen ? "" : "pointer-events-none opacity-0"}`}
        >
          <span aria-hidden>⋮</span>
        </button>
        {actionsOpen && (
          <div className="absolute top-full right-0 z-10 w-36 rounded-lg border border-gray-200 bg-white p-1 text-xs text-gray-900 shadow-lg">
            <button type="button" className="block w-full rounded px-2 py-1 text-left hover:bg-gray-100 focus-visible:bg-gray-100" onClick={() => chooseAction("edit")}>
              編集
            </button>
            <button type="button" className="block w-full rounded px-2 py-1 text-left text-red-800 hover:bg-red-50 focus-visible:bg-red-50" onClick={() => chooseAction("delete")}>
              削除
            </button>
            <div className="mt-1 border-t border-gray-100 px-2 pt-1.5 pb-1">
              <p className="mb-1 text-[11px] text-gray-500">この付箋の色</p>
              <ColorSwatches value={data.color} onChange={(next) => data.onColor(id, next)} />
            </div>
          </div>
        )}
      </div>
      {data.ports.map(({ id, side, offset, type }) => (
        <Handle
          key={id}
          id={id}
          type={type}
          position={side}
          isConnectable={false}
          style={{
            opacity: 0,
            pointerEvents: "none",
            [side === Position.Top || side === Position.Bottom ? "left" : "top"]: `${offset}%`,
          }}
        />
      ))}
      {/* 右端の丸をドラッグして、別の付箋の上で離すと矢印をつなげる */}
      <Handle
        id={CONNECT_SOURCE}
        type="source"
        position={Position.Right}
        title="ドラッグして別の付箋につなぐ"
        aria-label="矢印をつなぐ"
        className={`size-3.5! border-2! border-white! bg-gray-700! transition-opacity
          ${connectingFrom ? "opacity-0" : "opacity-0 group-hover/card:opacity-100"}`}
      />
      <Handle
        id={CONNECT_TARGET}
        type="target"
        position={Position.Left}
        isConnectableStart={false}
        style={{
          inset: 0, width: "100%", height: "100%", transform: "none", borderRadius: 4, border: "none",
          background: connectingFrom && connectingFrom !== id ? "rgba(31,111,235,0.12)" : "transparent",
          pointerEvents: connectingFrom && connectingFrom !== id ? "all" : "none",
        }}
      />
    </div>
  );
}

function ColorSwatches({ value, onChange }: { value: NoteColor; onChange: (color: NoteColor) => void }) {
  return (
    <div className="flex gap-1.5" role="radiogroup" aria-label="付箋の色">
      {NOTE_COLOR_KEYS.map((key) => (
        <button
          key={key}
          type="button"
          role="radio"
          aria-checked={value === key}
          aria-label={NOTE_COLORS[key].label}
          title={NOTE_COLORS[key].label}
          onClick={() => onChange(key)}
          className={`size-5 rounded-full ring-offset-1 transition-transform hover:scale-110
            ${value === key ? "ring-2 ring-gray-700" : "ring-1 ring-black/15"}`}
          style={{ background: NOTE_COLORS[key].paper }}
        />
      ))}
    </div>
  );
}

/** 「ここから新しく始める」の区切り線 */
function DividerNodeView({ data }: NodeProps<DividerNode>) {
  return (
    <div data-image-divider data-label={data.label}
      // 動かせない要素は React Flow が操作を受け付けなくするので、×ボタンのために受け付けるよう戻す
      className="group/divider pointer-events-auto flex items-center gap-2 font-sans" style={{ width: data.width, height: DIVIDER_HEIGHT }}>
      <span className="shrink-0 rounded-full bg-white px-3 py-1 text-xs font-bold text-gray-700 shadow-sm ring-1 ring-black/10 dark:bg-gray-800 dark:text-gray-100 dark:ring-white/15">
        {data.label}
      </span>
      <span aria-hidden className="h-0 flex-1 border-t-2 border-dashed border-gray-400/70" />
      <button type="button" onClick={data.onRemove}
        title="この区切りを消す（前の話題とつなげる）" aria-label={`「${data.label}」の区切りを消す`}
        className="nodrag nopan flex size-6 shrink-0 items-center justify-center rounded-full bg-white/80 text-sm text-gray-600 opacity-50 ring-1 ring-black/10 transition-opacity dark:bg-gray-800/80 dark:text-gray-300
          group-hover/divider:opacity-100 hover:bg-white hover:text-gray-800 focus-visible:opacity-100 dark:hover:bg-gray-800 dark:hover:text-gray-100">
        <span aria-hidden>×</span>
      </button>
    </div>
  );
}

/** 「付箋を作成中…」の仮の付箋（点線の枠で、本物の付箋ではないと分かるようにする） */
function GhostNodeView() {
  return (
    <div role="status" aria-label="付箋を作成中"
      className="flex animate-pulse flex-col items-center justify-center gap-2 rounded-[3px] border-2 border-dashed border-amber-400/80 bg-amber-100/40 font-card text-xs font-medium text-amber-900 dark:bg-amber-200/10 dark:text-amber-200"
      style={{ width: CARD_WIDTH, height: CARD_WIDTH }}>
      <span aria-hidden className="flex gap-1">
        {[0, 150, 300].map((delay) => (
          <span key={delay} className="size-1.5 animate-bounce rounded-full bg-current" style={{ animationDelay: `${delay}ms` }} />
        ))}
      </span>
      付箋を作成中…
    </div>
  );
}

const CONNECT_SOURCE = "connect-source";
const CONNECT_TARGET = "connect-target";
const nodeTypes = { card: CardNodeView, divider: DividerNodeView, ghost: GhostNodeView };
const edgeTypes = { relation: RelationEdgeView };

export function Board({
  cards, links, onManageCard, onSelectLink, onConnectCards, onMoveCard, initialLayout, onLayoutChange,
  sections = [], cardSections, onRemoveSection, generating = false,
}: {
  cards: Card[];
  links: Link[];
  onManageCard: ManageCard;
  /** 矢印をクリックしたとき（種類・向きの修正や削除） */
  onSelectLink: (id: string) => void;
  /** 付箋から付箋へ矢印をドラッグしてつないだとき */
  onConnectCards: (from: string, to: string) => void;
  /** 付箋を手で動かし終えたとき */
  onMoveCard: (id: string) => void;
  /** 保存してあった見た目（開いたときだけ使う） */
  initialLayout?: BoardLayout;
  /** 位置や色が変わったとき（保存用） */
  onLayoutChange?: (layout: BoardLayout) => void;
  /** 「ここから新しく始める」の区切り */
  sections?: BoardSection[];
  /** 付箋ID → 何番目の区切りに入るか（0 = 区切りより前） */
  cardSections?: Map<string, number>;
  onRemoveSection?: (id: string) => void;
  /** 付箋を作っている途中か（聞き取った文を送る前・AIの処理中） */
  generating?: boolean;
}) {
  const boardRef = useRef<HTMLDivElement>(null);
  const [initial] = useState<BoardLayout>(() => initialLayout ?? { positions: {}, colors: {} });
  const [manual, setManual] = useState<ManualPositions>(initial.positions);
  const [defaultColor, setDefaultColor] = useDefaultNoteColor();
  const [cardColors, setCardColors] = useState<Record<string, NoteColor>>(initial.colors);
  const onLayoutChangeRef = useRef(onLayoutChange);
  useEffect(() => { onLayoutChangeRef.current = onLayoutChange; }, [onLayoutChange]);
  useEffect(() => {
    if (manual === initial.positions && cardColors === initial.colors) return; // 開いただけでは保存しない
    onLayoutChangeRef.current?.({ positions: manual, colors: cardColors });
  }, [manual, cardColors, initial]);
  const setCardColor = useCallback<SetCardColor>((id, color) => {
    setCardColors((previous) => ({ ...previous, [id]: color }));
  }, []);
  const [columns, setColumns] = useState(1);
  const [savingImage, setSavingImage] = useState(false);
  const [imageStatus, setImageStatus] = useState("");
  useEffect(() => {
    const board = boardRef.current;
    if (!board) return;
    const observer = new ResizeObserver(([entry]) => {
      const available = entry.contentRect.width - BOARD_MARGIN * 2;
      setColumns(Math.max(1, Math.floor((available + COLUMN_GAP) / (CARD_WIDTH + COLUMN_GAP))));
    });
    observer.observe(board);
    return () => observer.disconnect();
  }, []);
  const { nodes, edges } = useMemo(
    () => buildGraph(cards, links, columns, onManageCard, manual, {
      colors: cardColors, fallback: defaultColor, onColor: setCardColor,
    }, {
      list: sections, ofCard: cardSections ?? new Map(), onRemove: (id) => onRemoveSection?.(id),
    }, generating),
    [cards, links, columns, onManageCard, manual, cardColors, defaultColor, setCardColor, sections, cardSections, onRemoveSection, generating],
  );
  const movedCount = cards.filter(({ id }) => manual[id]).length;

  const onNodesChange: OnNodesChange<BoardNode> = (changes) => {
    const moves = changes.getByType("position").filter((change) => change.position);
    if (!moves.length) return;
    setManual((previous) => {
      const next = { ...previous };
      for (const { id, position } of moves) next[id] = position!;
      return next;
    });
  };
  const onConnect = ({ source, target }: Connection) => {
    if (source && target && source !== target) onConnectCards(source, target);
  };

  const downloadImage = async () => {
    if (!boardRef.current || savingImage) return;
    setSavingImage(true);
    setImageStatus("");
    try {
      await saveBoardImage(boardRef.current);
      setImageStatus("PNGをダウンロードしました");
    } catch {
      setImageStatus("画像を保存できませんでした");
    } finally {
      setSavingImage(false);
    }
  };
  return (
    <div ref={boardRef}
      className="h-full w-full bg-[#f7f5ef] [--xy-background-pattern-color:rgba(120,110,90,0.30)] [--xy-background-color:transparent] dark:bg-[#1b1c21] dark:[--xy-background-pattern-color:rgba(255,255,255,0.13)]">
      <ReactFlow nodes={nodes} edges={edges} nodeTypes={nodeTypes} edgeTypes={edgeTypes}
        onNodesChange={onNodesChange}
        onNodeDragStop={(_, node) => onMoveCard(node.id)}
        onConnect={onConnect}
        isValidConnection={({ source, target }) => source !== target}
        onEdgeClick={(_, edge) => onSelectLink(edge.id)}
        connectionRadius={30}
        deleteKeyCode={null} defaultViewport={{ x: BOARD_MARGIN, y: 64, zoom: 1 }}>
        <Background gap={22} size={1.4} />
        <Controls showInteractive={false} />
        <Panel position="top-left" className="max-w-[90%]">
          <div className="flex flex-wrap items-center gap-2">
            <ul className="flex flex-wrap gap-x-3 gap-y-1 rounded-full bg-white/85 px-4 py-2 text-xs font-medium text-gray-700 shadow-sm ring-1 ring-black/5 backdrop-blur">
              {RelationType.options.map((type) => (
                <li key={type} className="flex items-center gap-1.5">
                  <span aria-hidden className="size-2 rounded-full" style={{ background: RELATION_COLORS[type] }} />
                  {RELATION_LABELS[type]}
                </li>
              ))}
            </ul>
            <div className="flex items-center gap-2 rounded-full bg-white/85 py-1.5 pr-3 pl-3.5 text-xs font-medium text-gray-700 shadow-sm ring-1 ring-black/5 backdrop-blur">
              付箋の色
              <ColorSwatches value={defaultColor} onChange={(color) => { setDefaultColor(color); setCardColors({}); }} />
            </div>
            <button type="button" disabled={!cards.length || savingImage} onClick={() => void downloadImage()}
              className="rounded-full bg-white/85 px-3.5 py-2 text-xs font-medium text-gray-700 shadow-sm ring-1 ring-black/5 backdrop-blur hover:bg-white disabled:opacity-50">
              {savingImage ? "保存中…" : "画像を保存"}
            </button>
            {movedCount > 0 && (
              <button type="button" onClick={() => setManual({})}
                className="rounded-full bg-white/85 px-3.5 py-2 text-xs font-medium text-gray-700 shadow-sm ring-1 ring-black/5 backdrop-blur hover:bg-white">
                自動で並べ直す
              </button>
            )}
          </div>
          <p role="status" className={imageStatus ? "mt-1 w-fit rounded bg-white/90 px-2 py-1 text-xs text-gray-700" : "sr-only"}>
            {imageStatus}
          </p>
        </Panel>
        {/* ボードをどこまでスクロールしていても見えるように、下にも出す */}
        {generating && (
          <Panel position="bottom-center">
            <span className="flex items-center gap-1.5 rounded-full bg-amber-50 px-3.5 py-2 text-xs font-medium text-amber-900 shadow-sm ring-1 ring-amber-300">
              <span aria-hidden className="size-2 animate-ping rounded-full bg-amber-500" />
              付箋を作成中…
            </span>
          </Panel>
        )}
      </ReactFlow>
    </div>
  );
}
