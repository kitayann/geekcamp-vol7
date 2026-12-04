"use client";

import { useEffect, useMemo } from "react";
import {
  Background,
  Controls,
  MarkerType,
  ReactFlow,
  useReactFlow,
  type Edge,
  type Node,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { RELATION_COLORS, RELATION_LABELS, type Card, type Link } from "@/lib/schema";

/**
 * 付箋ボード（React Flow）
 * 担当：フロントエンド
 *
 * TODO(フロント担当):
 *   - Dagre（@dagrejs/dagre）で関係に応じて自動配置する（今は3列に並べているだけ）
 *   - 点線の矢印（AIの提案）をクリックで確定・修正できるようにする
 *   - 付箋の見た目、移動・編集・色分け
 */
export function Board({ cards, links }: { cards: Card[]; links: Link[] }) {
  const nodes = useMemo<Node[]>(
    () =>
      cards.map((c, i) => ({
        id: c.id,
        position: { x: (i % 3) * 260, y: Math.floor(i / 3) * 170 },
        data: { label: c.text },
        style: {
          width: 220,
          background: "#ffe878",
          border: "1px solid #e6c84a",
          borderRadius: 4,
          color: "#2b2310",
          fontSize: 14,
          textAlign: "left",
        },
      })),
    [cards],
  );

  const edges = useMemo<Edge[]>(
    () =>
      links.map((l) => ({
        id: l.id,
        source: l.from,
        target: l.to,
        label: RELATION_LABELS[l.type],
        labelStyle: { fill: RELATION_COLORS[l.type], fontWeight: 700 },
        style: {
          stroke: RELATION_COLORS[l.type],
          strokeWidth: 2,
          strokeDasharray: l.status === "proposed" ? "6 5" : undefined,
        },
        markerEnd: { type: MarkerType.ArrowClosed, color: RELATION_COLORS[l.type] },
      })),
    [links],
  );

  return (
    <div className="h-full w-full">
      <ReactFlow nodes={nodes} edges={edges} nodesDraggable={false} fitView>
        <Background />
        <Controls showInteractive={false} />
        <AutoFit count={cards.length} />
      </ReactFlow>
    </div>
  );
}

/** 付箋が増えたら全体が見えるように表示を合わせる */
function AutoFit({ count }: { count: number }) {
  const { fitView } = useReactFlow();
  useEffect(() => {
    if (count === 0) return;
    const id = setTimeout(() => fitView({ duration: 300, padding: 0.2 }), 50);
    return () => clearTimeout(id);
  }, [count, fitView]);
  return null;
}
