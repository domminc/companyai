/**
 * Flowcharts the employees write as Mermaid ("flowchart TD ... A[시작] --> B{결제?}") turned into
 * boxes with positions, so they can be shown in the app and drawn in Figma. Only the flowchart
 * subset is understood: nodes with shapes, arrows with labels, chains; styling lines are skipped.
 */

export type FlowShape = "rect" | "round" | "diamond" | "circle";

export interface FlowNode {
  id: string;
  label: string;
  shape: FlowShape;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface FlowEdge {
  from: string;
  to: string;
  label?: string;
}

export interface FlowSpec {
  direction: "TB" | "LR";
  nodes: FlowNode[];
  edges: FlowEdge[];
  width: number;
  height: number;
}

const MAX_NODES = 80;
const ID = String.raw`[A-Za-z0-9_À-￿]+`;
// The shapes Mermaid writes after a node id, longest brackets first.
const SHAPES: [open: string, close: string, shape: FlowShape][] = [
  ["(((", ")))", "circle"],
  ["((", "))", "circle"],
  ["([", "])", "round"],
  ["[[", "]]", "rect"],
  ["[(", ")]", "round"],
  ["{{", "}}", "diamond"],
  ["[/", "/]", "rect"],
  ["[\\", "\\]", "rect"],
  ["(", ")", "round"],
  ["[", "]", "rect"],
  ["{", "}", "diamond"],
  [">", "]", "rect"],
];
const ARROW = /^\s*(?:(--|-\.|==)\s*([^-.=>|][^>|]*?)\s*(-->|\.->|==>|---|-\.-|===)|(<?(?:-{2,}|={2,}|-\.+-?)(?:>|x|o)?|~~~))\s*(?:\|([^|]*)\|)?\s*/;

function cleanLabel(raw: string): string {
  let s = raw.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) s = s.slice(1, -1);
  return s
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/&amp;/g, "&")
    .replace(/&quot;|#quot;/g, '"')
    .replace(/[`*]/g, "")
    .trim();
}

/** The Mermaid flowchart blocks in a piece of Markdown. */
export function flowBlocks(markdown: string): string[] {
  const out: string[] = [];
  for (const m of markdown.matchAll(/```mermaid[^\n]*\n([\s\S]*?)```/g)) {
    if (/^\s*(?:%%[^\n]*\n\s*)*(flowchart|graph)\b/.test(m[1])) out.push(m[1].trim());
  }
  return out;
}

export function parseFlow(source: string): { direction: "TB" | "LR"; nodes: Map<string, { label: string; shape: FlowShape }>; edges: FlowEdge[] } {
  const nodes = new Map<string, { label: string; shape: FlowShape }>();
  const edges: FlowEdge[] = [];
  let direction: "TB" | "LR" = "TB";

  const readNode = (text: string): { id: string; rest: string } | null => {
    const m = text.match(new RegExp(`^\\s*(${ID})`));
    if (!m) return null;
    const id = m[1];
    let rest = text.slice(m[0].length);
    let found: { label: string; shape: FlowShape } | undefined;
    for (const [open, close, shape] of SHAPES) {
      if (!rest.startsWith(open)) continue;
      // A quoted label may contain the closing bracket.
      const from = open.length;
      const quoted = rest[from] === '"' ? rest.indexOf('"', from + 1) : -1;
      const end = rest.indexOf(close, quoted > 0 ? quoted + 1 : from);
      if (end < 0) continue;
      found = { label: cleanLabel(rest.slice(from, end)), shape };
      rest = rest.slice(end + close.length);
      break;
    }
    rest = rest.replace(/^:::[\w-]+/, "");
    if (found) nodes.set(id, { label: found.label || id, shape: found.shape });
    else if (!nodes.has(id)) nodes.set(id, { label: id, shape: "rect" });
    return { id, rest };
  };
  // "A & B": several nodes on one side of an arrow.
  const readGroup = (text: string): { ids: string[]; rest: string } | null => {
    const first = readNode(text);
    if (!first) return null;
    const ids = [first.id];
    let rest = first.rest;
    for (;;) {
      const amp = rest.match(/^\s*&\s*/);
      if (!amp) break;
      const next = readNode(rest.slice(amp[0].length));
      if (!next) break;
      ids.push(next.id);
      rest = next.rest;
    }
    return { ids, rest };
  };

  for (const rawLine of source.split(/\n|;/)) {
    const line = rawLine.replace(/%%.*$/, "").trim();
    if (!line) continue;
    const head = line.match(/^(?:flowchart|graph)\s*(TB|TD|BT|LR|RL)?/i);
    if (head) {
      if (head[1] && /LR|RL/i.test(head[1])) direction = "LR";
      continue;
    }
    if (/^(subgraph|end|style|classDef|class|click|linkStyle|direction)\b/i.test(line)) continue;
    let left = readGroup(line);
    if (!left) continue;
    for (;;) {
      const arrow = left.rest.match(ARROW);
      if (!arrow || !arrow[0].trim()) break;
      const right = readGroup(left.rest.slice(arrow[0].length));
      if (!right) break;
      const label = cleanLabel(arrow[2] ?? arrow[5] ?? "");
      for (const from of left.ids) for (const to of right.ids) edges.push({ from, to, ...(label ? { label } : {}) });
      left = right;
    }
    if (nodes.size > MAX_NODES) throw new Error(`플로우차트가 너무 큽니다 (노드 ${MAX_NODES}개까지).`);
  }
  if (!nodes.size) throw new Error("플로우차트에 노드가 없습니다.");
  return { direction, nodes, edges };
}

/** Width of text in pixels at 14px: Korean and other wide characters count double. */
function measure(label: string): { lines: string[]; width: number } {
  const wide = (ch: string) => (ch.charCodeAt(0) > 0x2e7f ? 14 : 8);
  const lines: string[] = [];
  for (const paragraph of label.split("\n")) {
    let line = "";
    let w = 0;
    for (const word of paragraph.split(/(\s+)/)) {
      const ww = [...word].reduce((n, ch) => n + wide(ch), 0);
      if (w + ww > 200 && line.trim()) {
        lines.push(line.trim());
        line = "";
        w = 0;
      }
      // A single very long word is cut by characters.
      for (const ch of word) {
        if (w + wide(ch) > 200) {
          lines.push(line);
          line = "";
          w = 0;
        }
        line += ch;
        w += wide(ch);
      }
    }
    lines.push(line.trim());
  }
  const width = Math.max(...lines.map((l) => [...l].reduce((n, ch) => n + wide(ch), 0)), 24);
  return { lines, width };
}

/** Puts the nodes in layers along the direction of the arrows and spreads each layer out. */
export function layoutFlow(source: string): FlowSpec {
  const { direction, nodes, edges } = parseFlow(source);
  const ids = [...nodes.keys()];
  const out = new Map<string, string[]>(ids.map((id) => [id, []]));
  for (const e of edges) if (e.from !== e.to) out.get(e.from)!.push(e.to);

  // Arrows that point back up (loops) don't count for layering.
  const back = new Set<string>();
  const state = new Map<string, 1 | 2>();
  const visit = (id: string) => {
    state.set(id, 1);
    for (const to of out.get(id)!) {
      if (state.get(to) === 1) back.add(`${id}>${to}`);
      else if (!state.has(to)) visit(to);
    }
    state.set(id, 2);
  };
  for (const id of ids) if (!state.has(id)) visit(id);

  const layer = new Map<string, number>(ids.map((id) => [id, 0]));
  for (let pass = 0; pass < ids.length; pass++) {
    let moved = false;
    for (const e of edges) {
      if (e.from === e.to || back.has(`${e.from}>${e.to}`)) continue;
      if (layer.get(e.to)! < layer.get(e.from)! + 1) {
        layer.set(e.to, layer.get(e.from)! + 1);
        moved = true;
      }
    }
    if (!moved) break;
  }
  const layers: string[][] = [];
  for (const id of ids) (layers[layer.get(id)!] ??= []).push(id);
  for (let i = 0; i < layers.length; i++) layers[i] ??= [];

  // Order each layer by where its parents sit, to keep arrows from crossing more than needed.
  const position = new Map<string, number>();
  layers[0].forEach((id, i) => position.set(id, i));
  for (let i = 1; i < layers.length; i++) {
    const bary = (id: string) => {
      const parents = edges.filter((e) => e.to === id && position.has(e.from) && layer.get(e.from)! < i).map((e) => position.get(e.from)!);
      return parents.length ? parents.reduce((a, b) => a + b, 0) / parents.length : Number.MAX_SAFE_INTEGER;
    };
    const keyed = layers[i].map((id, at) => ({ id, key: bary(id), at }));
    keyed.sort((a, b) => a.key - b.key || a.at - b.at);
    layers[i] = keyed.map((k) => k.id);
    layers[i].forEach((id, at) => position.set(id, at));
  }

  const sized = new Map<string, { width: number; height: number; label: string }>();
  for (const [id, n] of nodes) {
    const m = measure(n.label);
    let width = m.width + 40;
    let height = m.lines.length * 20 + 28;
    if (n.shape === "diamond") {
      width = Math.round(width * 1.5);
      height = Math.round(height * 1.6);
    } else if (n.shape === "circle") {
      width = height = Math.max(width, height);
    }
    sized.set(id, { width: Math.max(width, 96), height: Math.max(height, 48), label: m.lines.join("\n") });
  }

  const GAP_ALONG = 72; // between layers
  const GAP_ACROSS = 48; // between neighbours in a layer
  const horizontal = direction === "LR";
  const along = (id: string) => (horizontal ? sized.get(id)!.width : sized.get(id)!.height);
  const across = (id: string) => (horizontal ? sized.get(id)!.height : sized.get(id)!.width);
  const spans = layers.map((l) => l.reduce((n, id) => n + across(id), 0) + GAP_ACROSS * Math.max(0, l.length - 1));
  const widest = Math.max(...spans);
  const placed: FlowNode[] = [];
  let offset = 0;
  layers.forEach((l, i) => {
    const thickness = Math.max(...l.map(along), 0);
    let cursor = (widest - spans[i]) / 2;
    for (const id of l) {
      const s = sized.get(id)!;
      const a = offset + (thickness - along(id)) / 2;
      placed.push({
        id,
        label: s.label,
        shape: nodes.get(id)!.shape,
        x: Math.round(horizontal ? a : cursor),
        y: Math.round(horizontal ? cursor : a),
        width: s.width,
        height: s.height,
      });
      cursor += across(id) + GAP_ACROSS;
    }
    offset += thickness + GAP_ALONG;
  });
  const total = Math.max(0, offset - GAP_ALONG);
  return {
    direction,
    nodes: placed,
    edges,
    width: Math.round(horizontal ? total : widest),
    height: Math.round(horizontal ? widest : total),
  };
}
