export type MermaidNodeShape =
  "rect" | "rounded" | "stadium" | "diamond" | "circle";

export interface MermaidFlowNode {
  readonly id: string;
  readonly label: string;
  /** The label as it is drawn, already wrapped to fit the box. */
  readonly lines: readonly string[];
  readonly shape: MermaidNodeShape;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface MermaidFlowEdge {
  readonly from: string;
  readonly to: string;
  readonly label?: string;
  readonly dashed: boolean;
}

export interface MermaidRoutedEdge extends MermaidFlowEdge {
  readonly labelLines: readonly string[];
  readonly labelX: number;
  readonly labelY: number;
  /** SVG path from the edge of one box to the edge of the other. */
  readonly path: string;
}

export interface MermaidFlowDiagram {
  readonly kind: "flowchart";
  readonly direction: "TD" | "LR";
  readonly nodes: readonly MermaidFlowNode[];
  readonly edges: readonly MermaidRoutedEdge[];
  /** Where the drawing starts; below zero when an arrow goes round that side. */
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

export interface MermaidSequenceParticipant {
  readonly id: string;
  readonly label: string;
  readonly x: number;
}

export interface MermaidSequenceMessage {
  readonly from: string;
  readonly to: string;
  readonly label: string;
  readonly labelLines: readonly string[];
  readonly dashed: boolean;
  readonly y: number;
}

export interface MermaidSequenceDiagram {
  readonly kind: "sequence";
  readonly boxWidth: number;
  readonly participants: readonly MermaidSequenceParticipant[];
  readonly messages: readonly MermaidSequenceMessage[];
  readonly width: number;
  readonly height: number;
}

export type MermaidDiagram =
  | MermaidFlowDiagram
  | MermaidSequenceDiagram
  | { readonly kind: "unsupported"; readonly header: string };

export function parseMermaidDiagram(source: string): MermaidDiagram {
  const lines = source
    .replace(/\r\n?/gu, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("%%"));

  if (lines.length === 0) {
    return { kind: "unsupported", header: "" };
  }

  const header = lines[0]!;
  const flowMatch = /^(?:graph|flowchart)\s+(TD|TB|BT|LR|RL)\b/iu.exec(header);
  if (flowMatch) {
    const rawDir = flowMatch[1]!.toUpperCase();
    const direction = rawDir === "LR" || rawDir === "RL" ? "LR" : "TD";
    return parseFlowchart(lines.slice(1), direction);
  }
  if (/^sequenceDiagram\b/iu.test(header)) {
    return parseSequence(lines.slice(1));
  }
  return { kind: "unsupported", header };
}

interface RawNode {
  id: string;
  label: string;
  shape: MermaidNodeShape;
}

/** Label text as a person should read it: no quotes, tags or bold marks. */
function cleanLabel(raw: string): string {
  return raw
    .trim()
    .replace(/^["'`]+|["'`]+$/gu, "")
    .replace(/<br\s*\/?>|\\n/giu, "\n")
    .replace(/<\/?[a-z][^>]*>/giu, "")
    .replace(/#quot;|&quot;/gu, '"')
    .replace(/&amp;/gu, "&")
    .replace(/\*\*/gu, "")
    .split("\n")
    .map((line) => line.replace(/\s+/gu, " ").trim())
    .filter(Boolean)
    .join("\n");
}

export function wrapMermaidLabel(
  label: string,
  maxCharacters: number,
): readonly string[] {
  const lines: string[] = [];
  for (const part of label.split("\n")) {
    let line = "";
    for (const word of part.split(" ")) {
      if (line && line.length + 1 + word.length > maxCharacters) {
        lines.push(line);
        line = word;
      } else {
        line = line ? `${line} ${word}` : word;
      }
    }
    if (line) lines.push(line);
  }
  return lines;
}

// Longest opening first, so "([" is never read as "(".
const NODE_SHAPES: readonly [string, string, MermaidNodeShape][] = [
  ["([", "])", "stadium"],
  ["((", "))", "circle"],
  ["[[", "]]", "rect"],
  ["[(", ")]", "rounded"],
  ["[/", "/]", "rect"],
  ["{{", "}}", "rounded"],
  ["[", "]", "rect"],
  ["(", ")", "rounded"],
  ["{", "}", "diamond"],
];

function parseNodeToken(token: string): RawNode | null {
  const trimmed = token.trim().replace(/:::[\w-]+$/u, "");
  const id = /^[\p{L}\p{N}_-]+/u.exec(trimmed)?.[0];
  if (!id) return null;
  const rest = trimmed.slice(id.length).trim();
  if (!rest) return { id, label: id, shape: "rect" };
  for (const [open, close, shape] of NODE_SHAPES) {
    if (
      rest.length > open.length + close.length &&
      rest.startsWith(open) &&
      rest.endsWith(close)
    ) {
      const label = cleanLabel(rest.slice(open.length, -close.length));
      return { id, label: label || id, shape };
    }
  }
  return null;
}

/** "A & B" stands for two boxes that share an arrow. */
function parseNodeGroup(chunk: string): readonly RawNode[] | null {
  const parts: string[] = [];
  let depth = 0;
  let quoted = false;
  let start = 0;
  for (let i = 0; i < chunk.length; i += 1) {
    const ch = chunk[i]!;
    if (ch === '"') quoted = !quoted;
    else if (quoted) continue;
    else if ("[({".includes(ch)) depth += 1;
    else if ("])}".includes(ch)) depth -= 1;
    else if (ch === "&" && depth === 0) {
      parts.push(chunk.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(chunk.slice(start));
  const nodes = parts.map(parseNodeToken);
  return nodes.every((node) => node !== null) ? nodes : null;
}

interface RawArrow {
  readonly label?: string;
  readonly dashed: boolean;
}

interface ParsedFlowChain {
  readonly nodes: readonly RawNode[];
  readonly edges: readonly MermaidFlowEdge[];
}

const ARROW_AT_START_RE =
  /^(?:--\s+([^>|]+?)\s+-->|-\.\s+([^>|]+?)\s+\.->|==\s+([^=>]+?)\s+==>|(-\.->|-\.-|-->|==>|===|---)(?:\s*\|([^|]+)\|)?)/u;

export function splitFlowchartStatements(line: string): readonly string[] {
  const statements: string[] = [];
  let bracketDepth = 0;
  let parenDepth = 0;
  let braceDepth = 0;
  let inQuotes = false;
  let start = 0;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === '"' && line[i - 1] !== "\\") {
      inQuotes = !inQuotes;
      continue;
    }
    if (inQuotes) continue;
    if (ch === "[") bracketDepth += 1;
    else if (ch === "]") bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === "(") parenDepth += 1;
    else if (ch === ")") parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === "{") braceDepth += 1;
    else if (ch === "}") braceDepth = Math.max(0, braceDepth - 1);
    else if (
      ch === ";" &&
      bracketDepth === 0 &&
      parenDepth === 0 &&
      braceDepth === 0
    ) {
      const segment = line.slice(start, i).trim();
      if (segment) statements.push(segment);
      start = i + 1;
    }
  }

  const tail = line.slice(start).trim();
  if (tail) statements.push(tail);
  return statements;
}

export function parseFlowchartChain(statement: string): ParsedFlowChain | null {
  const nodeChunks: string[] = [];
  const arrows: RawArrow[] = [];
  let bracketDepth = 0;
  let parenDepth = 0;
  let braceDepth = 0;
  let inQuotes = false;
  let segStart = 0;
  let i = 0;

  while (i < statement.length) {
    const ch = statement[i]!;
    if (ch === '"' && statement[i - 1] !== "\\") {
      inQuotes = !inQuotes;
      i += 1;
      continue;
    }
    if (inQuotes) {
      i += 1;
      continue;
    }
    if (ch === "[") {
      bracketDepth += 1;
      i += 1;
      continue;
    }
    if (ch === "]") {
      bracketDepth = Math.max(0, bracketDepth - 1);
      i += 1;
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
      i += 1;
      continue;
    }
    if (ch === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
      i += 1;
      continue;
    }
    if (ch === "{") {
      braceDepth += 1;
      i += 1;
      continue;
    }
    if (ch === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      i += 1;
      continue;
    }

    if (
      bracketDepth === 0 &&
      parenDepth === 0 &&
      braceDepth === 0 &&
      (ch === "-" || ch === "=")
    ) {
      const m = ARROW_AT_START_RE.exec(statement.slice(i));
      if (m) {
        const leftChunk = statement.slice(segStart, i).trim();
        if (leftChunk.length > 0) {
          nodeChunks.push(leftChunk);
          const rawArrow = m[0];
          const rawLabel = cleanLabel(m[1] ?? m[2] ?? m[3] ?? m[5] ?? "");
          arrows.push({
            ...(rawLabel ? { label: rawLabel } : {}),
            dashed: rawArrow.includes("."),
          });
          i += m[0].length;
          segStart = i;
          continue;
        }
      }
    }
    i += 1;
  }

  if (arrows.length === 0) return null;

  const finalChunk = statement.slice(segStart).trim();
  if (!finalChunk) return null;
  nodeChunks.push(finalChunk);

  if (nodeChunks.length !== arrows.length + 1) return null;

  const groups: (readonly RawNode[])[] = [];
  for (const chunk of nodeChunks) {
    const group = parseNodeGroup(chunk);
    if (!group) return null;
    groups.push(group);
  }

  const parsedEdges: MermaidFlowEdge[] = [];
  for (let idx = 0; idx < arrows.length; idx += 1) {
    const arrow = arrows[idx]!;
    for (const from of groups[idx]!) {
      for (const to of groups[idx + 1]!) {
        parsedEdges.push({
          from: from.id,
          to: to.id,
          ...(arrow.label ? { label: arrow.label } : {}),
          dashed: arrow.dashed,
        });
      }
    }
  }

  return { nodes: groups.flat(), edges: parsedEdges };
}

const CHARACTER_WIDTH = 6.8;
const LINE_HEIGHT = 16;
const NODE_LABEL_CHARACTERS = 26;
const EDGE_LABEL_CHARACTERS = 18;
const PADDING = 24;
/** Wider than this and a left-to-right drawing is too small to read in chat. */
const MAX_SIDEWAYS_WIDTH = 860;

interface SizedNode extends RawNode {
  readonly height: number;
  readonly lines: readonly string[];
  readonly width: number;
}

function sizeNode(node: RawNode): SizedNode {
  const lines = wrapMermaidLabel(node.label, NODE_LABEL_CHARACTERS);
  const longest = Math.max(...lines.map((line) => line.length));
  // Words in a diamond only have its middle to sit in.
  const roomy = node.shape === "diamond" ? 1.5 : 1;
  return {
    ...node,
    height: Math.round((lines.length * LINE_HEIGHT + 22) * roomy),
    lines,
    width: Math.round(Math.max(92, (longest * CHARACTER_WIDTH + 28) * roomy)),
  };
}

/** Which row each box sits in, and which arrows lead back up. */
function layerNodes(
  ids: readonly string[],
  edges: readonly MermaidFlowEdge[],
): ReadonlyMap<string, number> {
  const next = new Map<string, string[]>(ids.map((id) => [id, []]));
  for (const edge of edges) {
    if (edge.from !== edge.to) next.get(edge.from)?.push(edge.to);
  }
  const state = new Map<string, "open" | "done">();
  const order: string[] = [];
  const forward = new Map<string, string[]>(ids.map((id) => [id, []]));
  // Written without recursion: a very long diagram must not run out of stack.
  for (const root of ids) {
    if (state.has(root)) continue;
    const stack = [{ at: 0, id: root }];
    state.set(root, "open");
    while (stack.length > 0) {
      const top = stack[stack.length - 1]!;
      const target = next.get(top.id)![top.at];
      top.at += 1;
      if (target === undefined) {
        state.set(top.id, "done");
        order.push(top.id);
        stack.pop();
      } else if (state.get(target) !== "open") {
        forward.get(top.id)!.push(target);
        if (!state.has(target)) {
          state.set(target, "open");
          stack.push({ at: 0, id: target });
        }
      }
    }
  }
  const layers = new Map<string, number>(ids.map((id) => [id, 0]));
  for (const id of order.reverse()) {
    for (const target of forward.get(id)!) {
      layers.set(target, Math.max(layers.get(target)!, layers.get(id)! + 1));
    }
  }
  return layers;
}

interface Point {
  readonly x: number;
  readonly y: number;
}

function curvePoint(a: Point, b: Point, c: Point, d: Point, t: number): Point {
  const u = 1 - t;
  const mix = (p: number, q: number, r: number, s: number) =>
    u * u * u * p + 3 * u * u * t * q + 3 * u * t * t * r + t * t * t * s;
  return { x: mix(a.x, b.x, c.x, d.x), y: mix(a.y, b.y, c.y, d.y) };
}

function layoutFlowchart(
  nodes: readonly RawNode[],
  edges: readonly MermaidFlowEdge[],
  direction: "TD" | "LR",
): MermaidFlowDiagram {
  const down = direction === "TD";
  const layerById = layerNodes(
    nodes.map((node) => node.id),
    edges,
  );
  const rows: SizedNode[][] = [];
  for (const node of nodes) {
    (rows[layerById.get(node.id)!] ??= []).push(sizeNode(node));
  }
  // Put each box near the ones that lead to it, so fewer arrows cross.
  const place = new Map<string, number>();
  for (const row of rows) {
    const pull = new Map(
      row.map((node, index) => {
        const parents = edges.flatMap((edge) =>
          edge.to === node.id && place.has(edge.from)
            ? [place.get(edge.from)!]
            : [],
        );
        return [
          node.id,
          parents.length > 0
            ? parents.reduce((sum, value) => sum + value, 0) / parents.length
            : index / Math.max(1, row.length - 1),
        ];
      }),
    );
    row.sort((a, b) => pull.get(a.id)! - pull.get(b.id)!);
    row.forEach((node, index) =>
      place.set(node.id, row.length === 1 ? 0.5 : index / (row.length - 1)),
    );
  }

  // "Along" runs with the arrows and "across" runs along a row, so one layout
  // serves both directions.
  const along = (node: SizedNode) => (down ? node.height : node.width);
  const across = (node: SizedNode) => (down ? node.width : node.height);
  const labels = edges.map((edge) =>
    edge.label ? wrapMermaidLabel(edge.label, EDGE_LABEL_CHARACTERS) : [],
  );
  const labelRoom = Math.max(
    0,
    ...labels.map((lines) =>
      lines.length === 0
        ? 0
        : down
          ? lines.length * LINE_HEIGHT + 26
          : Math.max(...lines.map((line) => line.length)) * CHARACTER_WIDTH +
            30,
    ),
  );
  const rowGap = Math.max(down ? 42 : 56, labelRoom);
  const nodeGap = 30;
  const rowSpan = rows.map(
    (row) =>
      row.reduce((sum, node) => sum + across(node), 0) +
      nodeGap * (row.length - 1),
  );
  const widest = Math.max(...rowSpan);
  const positioned: MermaidFlowNode[] = [];
  let cursor = PADDING;
  rows.forEach((row, index) => {
    const thickness = Math.max(...row.map(along));
    let offset = PADDING + (widest - rowSpan[index]!) / 2;
    for (const node of row) {
      const start = cursor + (thickness - along(node)) / 2;
      positioned.push({
        height: node.height,
        id: node.id,
        label: node.label.replace(/\n/gu, " "),
        lines: node.lines,
        shape: node.shape,
        width: node.width,
        x: Math.round(down ? offset : start),
        y: Math.round(down ? start : offset),
      });
      offset += across(node) + nodeGap;
    }
    cursor += thickness + rowGap;
  });
  const byId = new Map(positioned.map((node) => [node.id, node]));

  let sideways = PADDING + widest;
  let backwards = PADDING;
  const routed: MermaidRoutedEdge[] = [];
  edges.forEach((edge, index) => {
    const from = byId.get(edge.from);
    const to = byId.get(edge.to);
    if (!from || !to) return;
    const fromMiddle = {
      x: from.x + from.width / 2,
      y: from.y + from.height / 2,
    };
    const toMiddle = { x: to.x + to.width / 2, y: to.y + to.height / 2 };
    const start = down
      ? { x: fromMiddle.x, y: from.y + from.height }
      : { x: from.x + from.width, y: fromMiddle.y };
    const end = down ? { x: toMiddle.x, y: to.y } : { x: to.x, y: toMiddle.y };
    const middle = { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 };
    const pullStart = down
      ? { x: start.x, y: middle.y }
      : { x: middle.x, y: start.y };
    const pullEnd = down
      ? { x: end.x, y: middle.y }
      : { x: middle.x, y: end.y };
    const forwards = layerById.get(edge.to)! > layerById.get(edge.from)!;
    const blocked =
      !forwards ||
      positioned.some((node) => {
        if (node === from || node === to) return false;
        for (let step = 1; step < 20; step += 1) {
          const point = curvePoint(start, pullStart, pullEnd, end, step / 20);
          if (
            point.x > node.x - 4 &&
            point.x < node.x + node.width + 4 &&
            point.y > node.y - 4 &&
            point.y < node.y + node.height + 4
          ) {
            return true;
          }
        }
        return false;
      });
    const labelLines = labels[index]!;
    if (!blocked) {
      routed.push({
        ...edge,
        labelLines,
        labelX: Math.round(middle.x),
        labelY: Math.round(middle.y),
        path: `M ${start.x} ${start.y} C ${pullStart.x} ${pullStart.y}, ${pullEnd.x} ${pullEnd.y}, ${end.x} ${end.y}`,
      });
      return;
    }
    // Go round the outside rather than through another box.
    const labelSpace =
      labelLines.length === 0
        ? 0
        : down
          ? (Math.max(...labelLines.map((line) => line.length)) *
              CHARACTER_WIDTH) /
              2 +
            6
          : (labelLines.length * LINE_HEIGHT) / 2 + 4;
    const near = (node: MermaidFlowNode) =>
      down
        ? { end: node.x + node.width, start: node.x }
        : { end: node.y + node.height, start: node.y };
    const clear = (side: "after" | "before") =>
      [from, to].every((node) =>
        positioned.every(
          (other) =>
            other === node ||
            layerById.get(other.id) !== layerById.get(node.id) ||
            (side === "after"
              ? near(other).start < near(node).start
              : near(other).start > near(node).start),
        ),
      );
    const after = clear("after") || !clear("before");
    const lane = after
      ? sideways + 22 + labelSpace
      : backwards - 22 - labelSpace;
    if (after) sideways = lane + labelSpace;
    else backwards = lane - labelSpace;
    const out = after ? 1 : -1;
    const exit = after ? near(from).end : near(from).start;
    const enter = after ? near(to).end : near(to).start;
    const bend = 8;
    if (down) {
      const turn = toMiddle.y > fromMiddle.y ? bend : -bend;
      routed.push({
        ...edge,
        labelLines,
        labelX: Math.round(lane),
        labelY: Math.round((fromMiddle.y + toMiddle.y) / 2),
        path: `M ${exit} ${fromMiddle.y} H ${lane - out * bend} Q ${lane} ${fromMiddle.y} ${lane} ${fromMiddle.y + turn} V ${toMiddle.y - turn} Q ${lane} ${toMiddle.y} ${lane - out * bend} ${toMiddle.y} H ${enter}`,
      });
    } else {
      const turn = toMiddle.x > fromMiddle.x ? bend : -bend;
      routed.push({
        ...edge,
        labelLines,
        labelX: Math.round((fromMiddle.x + toMiddle.x) / 2),
        labelY: Math.round(lane),
        path: `M ${fromMiddle.x} ${exit} V ${lane - out * bend} Q ${fromMiddle.x} ${lane} ${fromMiddle.x + turn} ${lane} H ${toMiddle.x - turn} Q ${toMiddle.x} ${lane} ${toMiddle.x} ${lane - out * bend} V ${enter}`,
      });
    }
  });

  const length = cursor - rowGap + PADDING;
  const before = Math.round(Math.min(0, backwards - PADDING));
  const breadth = sideways + PADDING - before;
  return {
    kind: "flowchart",
    direction,
    nodes: positioned,
    edges: routed,
    left: down ? before : 0,
    top: down ? 0 : before,
    width: Math.round(Math.max(240, down ? breadth : length)),
    height: Math.round(Math.max(90, down ? length : breadth)),
  };
}

function parseFlowchart(
  lines: readonly string[],
  direction: "TD" | "LR",
): MermaidDiagram {
  const nodeMap = new Map<string, RawNode>();
  const edges: MermaidFlowEdge[] = [];

  const registerNode = (node: RawNode) => {
    const existing = nodeMap.get(node.id);
    if (
      !existing ||
      (existing.label === existing.id && node.label !== node.id)
    ) {
      nodeMap.set(node.id, node);
    }
  };

  for (const rawLine of lines) {
    for (const statement of splitFlowchartStatements(rawLine)) {
      if (
        /^(?:subgraph|end|classDef|class|style|linkStyle)\b/iu.test(statement)
      ) {
        continue;
      }
      const chain = parseFlowchartChain(statement);
      if (chain) {
        for (const node of chain.nodes) registerNode(node);
        for (const edge of chain.edges) edges.push(edge);
        continue;
      }
      const standalone = parseNodeToken(statement);
      if (standalone) registerNode(standalone);
    }
  }

  if (nodeMap.size === 0) {
    return { kind: "unsupported", header: "flowchart" };
  }

  const nodes = [...nodeMap.values()];
  const drawing = layoutFlowchart(nodes, edges, direction);
  // A long row shrinks until nobody can read it, so it runs down instead.
  return direction === "LR" && drawing.width > MAX_SIDEWAYS_WIDTH
    ? layoutFlowchart(nodes, edges, "TD")
    : drawing;
}

function parseSequence(lines: readonly string[]): MermaidDiagram {
  const partOrder: string[] = [];
  const partLabels = new Map<string, string>();
  const rawMsgs: {
    from: string;
    to: string;
    label: string;
    dashed: boolean;
  }[] = [];

  const ensurePart = (id: string, label?: string) => {
    if (!partLabels.has(id)) {
      partOrder.push(id);
      partLabels.set(id, label ?? id);
    } else if (label) {
      partLabels.set(id, label);
    }
  };

  for (const line of lines) {
    const partMatch =
      /^(?:participant|actor)\s+([A-Za-z0-9_-]+)(?:\s+as\s+(.+))?$/iu.exec(
        line,
      );
    if (partMatch) {
      ensurePart(
        partMatch[1]!,
        partMatch[2] ? cleanLabel(partMatch[2]) : undefined,
      );
      continue;
    }
    const msgMatch =
      /^([A-Za-z0-9_][A-Za-z0-9_-]*?)\s*(-->>|->>|-->|->)\s*([A-Za-z0-9_][A-Za-z0-9_-]*)\s*:\s*(.*)$/u.exec(
        line,
      );
    if (msgMatch) {
      const from = msgMatch[1]!;
      const arrow = msgMatch[2]!;
      const to = msgMatch[3]!;
      const label = cleanLabel(msgMatch[4]!);
      ensurePart(from);
      ensurePart(to);
      rawMsgs.push({ from, to, label, dashed: arrow.startsWith("--") });
    }
  }

  if (partOrder.length === 0) {
    return { kind: "unsupported", header: "sequenceDiagram" };
  }

  const boxWidth = Math.max(
    112,
    ...partOrder.map((id) => partLabels.get(id)!.length * CHARACTER_WIDTH + 24),
  );
  const wrapped = rawMsgs.map((message) =>
    wrapMermaidLabel(message.label, NODE_LABEL_CHARACTERS),
  );
  const longest = Math.max(0, ...wrapped.flat().map((line) => line.length));
  const colSpacing = Math.max(
    152,
    boxWidth + 24,
    longest * CHARACTER_WIDTH + 24,
  );
  const padX = boxWidth / 2 + 28;
  const participants: MermaidSequenceParticipant[] = partOrder.map(
    (id, idx) => ({
      id,
      label: partLabels.get(id) ?? id,
      x: padX + idx * colSpacing,
    }),
  );

  let y = 54;
  const messages: MermaidSequenceMessage[] = rawMsgs.map((m, idx) => {
    y += wrapped[idx]!.length * LINE_HEIGHT + 20;
    const placed = { ...m, label: m.label.replace(/\n/gu, " "), y };
    // An arrow back to the same place hangs below its line.
    if (m.from === m.to) y += 18;
    return { ...placed, labelLines: wrapped[idx]! };
  });

  return {
    kind: "sequence",
    boxWidth,
    participants,
    messages,
    width: Math.max(
      260,
      padX * 2 +
        Math.max(0, participants.length - 1) * colSpacing +
        (rawMsgs.some((m) => m.from === m.to) ? longest * CHARACTER_WIDTH : 0),
    ),
    height: Math.max(140, y + 40),
  };
}
