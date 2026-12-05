import { useMemo } from "react";
import { type FlowNode, layoutFlow } from "../../../engine/flowchart";

/** Where a line from the middle of `from` towards `to` leaves the box. */
function edgePoint(from: FlowNode, to: FlowNode): [number, number] {
  const cx = from.x + from.width / 2;
  const cy = from.y + from.height / 2;
  const dx = to.x + to.width / 2 - cx;
  const dy = to.y + to.height / 2 - cy;
  if (!dx && !dy) return [cx, cy];
  const hw = from.width / 2;
  const hh = from.height / 2;
  // A diamond's edge is |x|/hw + |y|/hh = 1; a box's is the nearer of its sides.
  const t = from.shape === "diamond" ? 1 / (Math.abs(dx) / hw + Math.abs(dy) / hh) : Math.min(dx ? hw / Math.abs(dx) : Infinity, dy ? hh / Math.abs(dy) : Infinity);
  return [cx + dx * t, cy + dy * t];
}

/** A flowchart an employee wrote as Mermaid, drawn. Falls back to the text when it can't be read. */
export function FlowChart({ source }: { source: string }) {
  const spec = useMemo(() => {
    try {
      return layoutFlow(source);
    } catch {
      return null;
    }
  }, [source]);
  if (!spec) {
    return (
      <pre>
        <code>{source}</code>
      </pre>
    );
  }
  const pad = 16;
  const byId = new Map(spec.nodes.map((n) => [n.id, n]));
  return (
    <div className="flowchart">
      <svg viewBox={`${-pad} ${-pad} ${spec.width + pad * 2} ${spec.height + pad * 2}`} width={Math.min(spec.width + pad * 2, 900)} role="img" aria-label="플로우차트">
        <defs>
          <marker id="flow-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M0 0L10 5L0 10z" className="flow-arrowhead" />
          </marker>
        </defs>
        {spec.edges.map((e, i) => {
          const a = byId.get(e.from);
          const b = byId.get(e.to);
          if (!a || !b || a === b) return null;
          const [x1, y1] = edgePoint(a, b);
          const [x2, y2] = edgePoint(b, a);
          return (
            <g key={i}>
              <line x1={x1} y1={y1} x2={x2} y2={y2} className="flow-edge" markerEnd="url(#flow-arrow)" />
              {e.label && (
                <text x={(x1 + x2) / 2} y={(y1 + y2) / 2 - 4} className="flow-edge-label" textAnchor="middle">
                  {e.label}
                </text>
              )}
            </g>
          );
        })}
        {spec.nodes.map((n) => {
          const cx = n.x + n.width / 2;
          const cy = n.y + n.height / 2;
          const lines = n.label.split("\n");
          return (
            <g key={n.id}>
              {n.shape === "diamond" ? (
                <polygon points={`${cx},${n.y} ${n.x + n.width},${cy} ${cx},${n.y + n.height} ${n.x},${cy}`} className="flow-node decision" />
              ) : n.shape === "circle" ? (
                <ellipse cx={cx} cy={cy} rx={n.width / 2} ry={n.height / 2} className="flow-node" />
              ) : (
                <rect x={n.x} y={n.y} width={n.width} height={n.height} rx={n.shape === "round" ? n.height / 2 : 8} className="flow-node" />
              )}
              <text x={cx} y={cy - (lines.length - 1) * 10} className="flow-label" textAnchor="middle" dominantBaseline="central">
                {lines.map((l, i) => (
                  <tspan key={i} x={cx} dy={i ? 20 : 0}>
                    {l}
                  </tspan>
                ))}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}
