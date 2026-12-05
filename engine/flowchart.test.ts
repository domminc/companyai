import assert from "node:assert/strict";
import { test } from "node:test";
import { flowBlocks, layoutFlow, parseFlow } from "./flowchart";

const SAMPLE = `flowchart TD
  A([시작]) --> B{로그인 했나요?}
  B -->|예| C[주문 화면]
  B -- 아니오 --> D["로그인 (소셜)"]
  D --> B
  C --> E((끝)); C -.-> F[장바구니 저장]
  style A fill:#fff
  %% a comment
  subgraph 결제
    G[카드] & H[계좌이체] ==> E
  end`;

test("Mermaid flowcharts are parsed: shapes, labels on arrows, chains, groups, and styling skipped", () => {
  const { direction, nodes, edges } = parseFlow(SAMPLE);
  assert.equal(direction, "TB");
  assert.deepEqual([...nodes.keys()], ["A", "B", "C", "D", "E", "F", "G", "H"]);
  assert.deepEqual(nodes.get("A"), { label: "시작", shape: "round" });
  assert.deepEqual(nodes.get("B"), { label: "로그인 했나요?", shape: "diamond" });
  assert.deepEqual(nodes.get("D"), { label: "로그인 (소셜)", shape: "rect" });
  assert.equal(nodes.get("E")!.shape, "circle");
  assert.deepEqual(edges, [
    { from: "A", to: "B" },
    { from: "B", to: "C", label: "예" },
    { from: "B", to: "D", label: "아니오" },
    { from: "D", to: "B" },
    { from: "C", to: "E" },
    { from: "C", to: "F" },
    { from: "G", to: "E" },
    { from: "H", to: "E" },
  ]);
  assert.equal(parseFlow("graph LR\nA --> B --> C").direction, "LR");
  assert.equal(parseFlow("graph LR\nA --> B --> C").edges.length, 2);
  assert.throws(() => parseFlow("flowchart TD"), /노드가 없습니다/);
});

test("the layout follows the arrows, ignores loops, and never overlaps boxes", () => {
  const spec = layoutFlow(SAMPLE);
  const at = (id: string) => spec.nodes.find((n) => n.id === id)!;
  assert.ok(at("A").y < at("B").y && at("B").y < at("C").y && at("C").y < at("E").y, "top to bottom");
  assert.equal(Math.round(at("C").y + at("C").height / 2), Math.round(at("D").y + at("D").height / 2), "siblings share a row");
  for (const a of spec.nodes) {
    for (const b of spec.nodes) {
      if (a === b) continue;
      const apart = a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y;
      assert.ok(apart, `${a.id} and ${b.id} overlap`);
    }
    assert.ok(a.x >= 0 && a.y >= 0 && a.x + a.width <= spec.width && a.y + a.height <= spec.height);
  }
  const lr = layoutFlow("flowchart LR\n A[하나] --> B[둘] --> C[셋]");
  assert.ok(lr.nodes[0].x < lr.nodes[1].x && lr.nodes[1].x < lr.nodes[2].x);
  assert.match(layoutFlow(`flowchart TD\n A[${"아주 긴 설명 ".repeat(12)}]`).nodes[0].label, /\n/, "long labels wrap");
});

test("only Mermaid flowcharts are picked out of a document", () => {
  const md = "설명\n```mermaid\nflowchart TD\n A --> B\n```\n```mermaid\nsequenceDiagram\n A->>B: hi\n```\n```js\nconsole.log(1)\n```";
  assert.deepEqual(flowBlocks(md), ["flowchart TD\n A --> B"]);
});
