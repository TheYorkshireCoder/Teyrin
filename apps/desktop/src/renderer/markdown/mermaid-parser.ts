export type MermaidNodeShape =
  "rect" | "rounded" | "stadium" | "diamond" | "circle";

export interface MermaidFlowNode {
  readonly id: string;
  readonly label: string;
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

export interface MermaidFlowDiagram {
  readonly kind: "flowchart";
  readonly direction: "TD" | "LR";
  readonly nodes: readonly MermaidFlowNode[];
  readonly edges: readonly MermaidFlowEdge[];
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
  readonly dashed: boolean;
  readonly y: number;
}

export interface MermaidSequenceDiagram {
  readonly kind: "sequence";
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

function parseNodeToken(token: string): RawNode | null {
  const trimmed = token.trim();
  if (!trimmed) return null;
  const shapes: readonly [RegExp, MermaidNodeShape][] = [
    [/^([A-Za-z0-9_-]+)\(\[([^\]]+)\]\)$/u, "stadium"],
    [/^([A-Za-z0-9_-]+)\(\(([^)]+)\)\)$/u, "circle"],
    [/^([A-Za-z0-9_-]+)\{([^}]+)\}$/u, "diamond"],
    [/^([A-Za-z0-9_-]+)\[([^\]]+)\]$/u, "rect"],
    [/^([A-Za-z0-9_-]+)\(([^)]+)\)$/u, "rounded"],
    [/^([A-Za-z0-9_-]+)$/u, "rect"],
  ];
  for (const [re, shape] of shapes) {
    const m = re.exec(trimmed);
    if (m) {
      const id = m[1]!;
      const rawLabel = (m[2] ?? id).replace(/^["']|["']$/gu, "").trim();
      return { id, label: rawLabel || id, shape };
    }
  }
  return null;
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
  /^(?:--\s+([^->]+?)\s+-->|-\.\s+([^->]+?)\s+\.->|==\s+([^=>]+?)\s+==>|(-\.->|-\.-|-->|==>|===|---)(?:\s*\|([^|]+)\|)?)/u;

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
          const rawLabel = (m[1] ?? m[2] ?? m[3] ?? m[5])?.trim();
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

  const parsedNodes: RawNode[] = [];
  for (const chunk of nodeChunks) {
    const parsed = parseNodeToken(chunk);
    if (!parsed) return null;
    parsedNodes.push(parsed);
  }

  const parsedEdges: MermaidFlowEdge[] = [];
  for (let idx = 0; idx < arrows.length; idx += 1) {
    const from = parsedNodes[idx]!;
    const to = parsedNodes[idx + 1]!;
    const arrow = arrows[idx]!;
    parsedEdges.push({
      from: from.id,
      to: to.id,
      ...(arrow.label ? { label: arrow.label } : {}),
      dashed: arrow.dashed,
    });
  }

  return { nodes: parsedNodes, edges: parsedEdges };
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

  // Topological BFS layering
  const ids = [...nodeMap.keys()];
  const inDegree = new Map<string, number>(ids.map((id) => [id, 0]));
  const adj = new Map<string, string[]>(ids.map((id) => [id, []]));
  for (const e of edges) {
    adj.get(e.from)?.push(e.to);
    inDegree.set(e.to, (inDegree.get(e.to) ?? 0) + 1);
  }

  const layerById = new Map<string, number>();
  const queue = ids.filter((id) => (inDegree.get(id) ?? 0) === 0);
  if (queue.length === 0 && ids.length > 0) queue.push(ids[0]!);
  for (const root of queue) layerById.set(root, 0);

  let cursor = 0;
  while (cursor < queue.length) {
    const id = queue[cursor++]!;
    const layer = layerById.get(id) ?? 0;
    for (const next of adj.get(id) ?? []) {
      const prev = layerById.get(next);
      if (prev === undefined) {
        layerById.set(next, layer + 1);
        queue.push(next);
      }
    }
  }
  for (const id of ids) {
    if (!layerById.has(id)) layerById.set(id, 0);
  }

  const layers = new Map<number, RawNode[]>();
  for (const id of ids) {
    const l = layerById.get(id) ?? 0;
    const bucket = layers.get(l) ?? [];
    bucket.push(nodeMap.get(id)!);
    layers.set(l, bucket);
  }

  const pad = 28;
  const nodeH = 40;
  const gapX = direction === "LR" ? 68 : 34;
  const gapY = direction === "LR" ? 28 : 56;
  const sortedLayerNums = [...layers.keys()].sort((a, b) => a - b);

  const positioned: MermaidFlowNode[] = [];
  let maxX = 0;
  let maxY = 0;

  if (direction === "TD") {
    for (let li = 0; li < sortedLayerNums.length; li += 1) {
      const bucket = layers.get(sortedLayerNums[li]!)!;
      let cursorX = pad;
      const y = pad + li * (nodeH + gapY);
      for (const n of bucket) {
        const w = Math.max(92, Math.min(200, n.label.length * 8 + 28));
        positioned.push({ ...n, x: cursorX, y, width: w, height: nodeH });
        cursorX += w + gapX;
        maxX = Math.max(maxX, cursorX - gapX + pad);
        maxY = Math.max(maxY, y + nodeH + pad);
      }
    }
  } else {
    let cursorX = pad;
    for (const ln of sortedLayerNums) {
      const bucket = layers.get(ln)!;
      const colW = Math.max(
        ...bucket.map((n) =>
          Math.max(92, Math.min(180, n.label.length * 8 + 28)),
        ),
      );
      for (let bi = 0; bi < bucket.length; bi += 1) {
        const n = bucket[bi]!;
        const y = pad + bi * (nodeH + gapY);
        positioned.push({ ...n, x: cursorX, y, width: colW, height: nodeH });
        maxY = Math.max(maxY, y + nodeH + pad);
      }
      cursorX += colW + gapX;
      maxX = Math.max(maxX, cursorX - gapX + pad);
    }
  }

  return {
    kind: "flowchart",
    direction,
    nodes: positioned,
    edges,
    width: Math.max(240, maxX),
    height: Math.max(120, maxY),
  };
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
      ensurePart(partMatch[1]!, partMatch[2]?.trim());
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
      const label = msgMatch[4]!.trim();
      ensurePart(from);
      ensurePart(to);
      rawMsgs.push({ from, to, label, dashed: arrow.startsWith("--") });
    }
  }

  if (partOrder.length === 0) {
    return { kind: "unsupported", header: "sequenceDiagram" };
  }

  const colSpacing = 152;
  const padX = 84;
  const participants: MermaidSequenceParticipant[] = partOrder.map(
    (id, idx) => ({
      id,
      label: partLabels.get(id) ?? id,
      x: padX + idx * colSpacing,
    }),
  );

  const topY = 76;
  const rowStep = 44;
  const messages: MermaidSequenceMessage[] = rawMsgs.map((m, idx) => ({
    ...m,
    y: topY + idx * rowStep,
  }));

  return {
    kind: "sequence",
    participants,
    messages,
    width: Math.max(
      260,
      padX * 2 + Math.max(0, participants.length - 1) * colSpacing,
    ),
    height: Math.max(140, topY + messages.length * rowStep + 34),
  };
}
