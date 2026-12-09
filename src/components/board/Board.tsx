"use client";

import { useEffect, useMemo } from "react";
import dagre from "@dagrejs/dagre";
import {
  Background,
  Controls,
  Handle,
  MarkerType,
  Panel,
  Position,
  ReactFlow,
  useReactFlow,
  type Edge,
  type Node,
  type NodeProps,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import {
  RELATION_COLORS,
  RELATION_LABELS,
  RelationType,
  type Card,
  type Link,
} from "@/lib/schema";

/**
 * 付箋ボード（React Flow）
 * 担当：フロントエンド
 *
 * - Dagre で関係に応じて自動配置する
 *   - 因果：原因が上、結果が下
 *   - 具体例・補足：説明される側が上、具体例・補足が下
 *   - 並列・対比：同じ段に横並び
 *
 * TODO(フロント担当):
 *   - 点線の矢印（AIの提案）をクリックで確定・修正できるようにする
 *   - 付箋の移動・編集・色分け
 */

const CARD_WIDTH = 220;
const SIDE_BY_SIDE: RelationType[] = ["parallel", "contrast"];

/** 文字数から付箋の高さをざっくり見積もる（1行およそ14文字） */
const cardHeight = (text: string) => 28 + Math.ceil(text.length / 14) * 21;

type CardNode = Node<{ text: string; source: string }, "card">;

function layout(cards: Card[], links: Link[]) {
  const g = new dagre.graphlib.Graph();
  g.setGraph({ rankdir: "TB", nodesep: 50, ranksep: 70, marginx: 20, marginy: 20 });
  g.setDefaultEdgeLabel(() => ({}));
  for (const c of cards) g.setNode(c.id, { width: CARD_WIDTH, height: cardHeight(c.text) });

  links.forEach((l, i) => {
    if (!g.hasNode(l.from) || !g.hasNode(l.to)) return;
    if (SIDE_BY_SIDE.includes(l.type)) {
      // 見えない目印を上に置き、2枚を同じ段に並べる
      const anchor = `__anchor-${i}`;
      g.setNode(anchor, { width: 0, height: 0 });
      g.setEdge(anchor, l.from, { weight: 5 });
      g.setEdge(anchor, l.to, { weight: 5 });
    } else if (l.type === "cause") {
      g.setEdge(l.from, l.to, { weight: 2 });
    } else {
      g.setEdge(l.to, l.from, { weight: 1 }); // 具体例・補足は、説明される側を上に
    }
  });

  dagre.layout(g);
  const positions = new Map<string, { x: number; y: number }>();
  for (const c of cards) {
    const n = g.node(c.id);
    positions.set(c.id, { x: n.x - CARD_WIDTH / 2, y: n.y - cardHeight(c.text) / 2 });
  }
  return positions;
}

export function Board({ cards, links }: { cards: Card[]; links: Link[] }) {
  const positions = useMemo(() => layout(cards, links), [cards, links]);

  const nodes = useMemo<CardNode[]>(
    () =>
      cards.map((c) => ({
        id: c.id,
        type: "card",
        position: positions.get(c.id) ?? { x: 0, y: 0 },
        data: { text: c.text, source: c.source },
      })),
    [cards, positions],
  );

  const edges = useMemo<Edge[]>(
    () =>
      links.map((l) => {
        const a = positions.get(l.from);
        const b = positions.get(l.to);
        const sameRow = a && b && Math.abs(a.y - b.y) < 40;
        const leftToRight = a && b ? a.x <= b.x : true;
        const color = RELATION_COLORS[l.type];
        return {
          id: l.id,
          source: l.from,
          target: l.to,
          sourceHandle: sameRow ? (leftToRight ? "r" : "l") : a && b && a.y > b.y ? "t" : "b",
          targetHandle: sameRow ? (leftToRight ? "l" : "r") : a && b && a.y > b.y ? "b" : "t",
          type: sameRow ? "straight" : "smoothstep",
          label: RELATION_LABELS[l.type],
          labelStyle: { fill: color, fontWeight: 700 },
          labelBgStyle: { fill: "#ffffff", fillOpacity: 0.9 },
          style: {
            stroke: color,
            strokeWidth: 2,
            strokeDasharray: l.status === "proposed" ? "6 5" : undefined,
          },
          // 並列は向きのない関係なので矢じりを付けない
          markerEnd: l.type === "parallel" ? undefined : { type: MarkerType.ArrowClosed, color },
        };
      }),
    [links, positions],
  );

  return (
    <div className="h-full w-full">
      <ReactFlow nodes={nodes} edges={edges} nodeTypes={nodeTypes} nodesDraggable={false} fitView>
        <Background />
        <Controls showInteractive={false} />
        <Legend />
        <AutoFit count={cards.length + links.length} />
      </ReactFlow>
    </div>
  );
}

const handleStyle = { opacity: 0, pointerEvents: "none" as const };

function CardNodeView({ data }: NodeProps<CardNode>) {
  return (
    <div
      title={data.source}
      className="rounded border border-[#e6c84a] bg-[#ffe878] px-3 py-2 text-left text-sm leading-[21px] text-[#2b2310] shadow-sm"
      style={{ width: CARD_WIDTH }}
    >
      {data.text}
      {(["t", "b", "l", "r"] as const).map((id) => {
        const position = { t: Position.Top, b: Position.Bottom, l: Position.Left, r: Position.Right }[id];
        return (
          <span key={id}>
            <Handle type="source" id={id} position={position} style={handleStyle} />
            <Handle type="target" id={id} position={position} style={handleStyle} />
          </span>
        );
      })}
    </div>
  );
}

const nodeTypes = { card: CardNodeView };

function Legend() {
  return (
    <Panel position="top-left">
      <ul className="flex flex-wrap gap-x-3 gap-y-1 rounded bg-white/90 px-3 py-2 text-xs text-gray-700 shadow">
        {RelationType.options.map((t) => (
          <li key={t} className="flex items-center gap-1">
            <span className="inline-block h-0.5 w-5" style={{ background: RELATION_COLORS[t] }} />
            {RELATION_LABELS[t]}
          </li>
        ))}
        <li className="text-gray-500">点線＝AIの提案</li>
      </ul>
    </Panel>
  );
}

/** 付箋や矢印が増えたら全体が見えるように表示を合わせる */
function AutoFit({ count }: { count: number }) {
  const { fitView } = useReactFlow();
  useEffect(() => {
    if (count === 0) return;
    const id = setTimeout(() => fitView({ duration: 300, padding: 0.2 }), 50);
    return () => clearTimeout(id);
  }, [count, fitView]);
  return null;
}
