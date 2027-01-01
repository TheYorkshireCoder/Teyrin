import type { DocumentPaletteTokensV1 } from "./document-normalize.js";
import type { DocumentDiagramStepV1, DocumentDiagramTypeV1 } from "./plan.js";

/*
 * Pure-TypeScript deterministic SVG renderer for hierarchical org charts,
 * branching flowcharts, and process/timeline diagrams. No DOM or network.
 */

function escapeXmlText(value: string): string {
  return value
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;")
    .replace(/'/gu, "&#39;");
}

function wrapLines(text: string, maxChars: number, maxLines = 3): string[] {
  const words = text.trim().split(/\s+/u).filter(Boolean);
  if (words.length === 0) return [];
  const lines: string[] = [];
  let current = "";
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (candidate.length <= maxChars) {
      current = candidate;
    } else {
      if (current) lines.push(current);
      current =
        word.length > maxChars ? word.slice(0, maxChars - 1) + "…" : word;
      if (lines.length === maxLines - 1) break;
    }
  }
  if (current && lines.length < maxLines) lines.push(current);
  return lines;
}

function toneColors(
  tone: DocumentDiagramStepV1["tone"],
  palette: DocumentPaletteTokensV1,
): { readonly border: string; readonly fill: string; readonly label: string } {
  switch (tone) {
    case "danger":
      return { border: "#B91C1C", fill: "#FEF2F2", label: "#991B1B" };
    case "warning":
      return { border: "#B45309", fill: "#FEF3C7", label: "#92400E" };
    case "accent":
      return {
        border: `#${palette.accent}`,
        fill: `#${palette.accentSoft}`,
        label: `#${palette.navy}`,
      };
    case "primary":
    default:
      return {
        border: `#${palette.navy}`,
        fill: "#FFFFFF",
        label: `#${palette.navy}`,
      };
  }
}

interface PositionedNode {
  readonly branchLabel?: string;
  readonly h: number;
  readonly id: string;
  readonly parentId?: string;
  readonly step: DocumentDiagramStepV1;
  readonly w: number;
  readonly x: number;
  readonly y: number;
}

function buildTreeLevels(
  steps: readonly DocumentDiagramStepV1[],
): readonly (readonly {
  readonly id: string;
  readonly step: DocumentDiagramStepV1;
  readonly parentId?: string;
}[])[] {
  const keyed = steps.map((step, idx) => ({
    id: step.id?.trim() || `node_${idx + 1}`,
    ...(step.parentId?.trim() ? { parentId: step.parentId.trim() } : {}),
    step,
  }));
  const knownIds = new Set(keyed.map((k) => k.id));
  const hasExplicitLinks = keyed.some(
    (k) => k.parentId && knownIds.has(k.parentId),
  );

  if (!hasExplicitLinks) {
    // Simple default hierarchy: node 1 at top, remaining in rows of up to 4.
    if (keyed.length <= 1) return [keyed];
    const rows: (typeof keyed)[] = [[keyed[0]!]];
    const rest = keyed.slice(1);
    for (let i = 0; i < rest.length; i += 4) {
      rows.push(rest.slice(i, i + 4));
    }
    return rows;
  }

  const childrenMap = new Map<string, typeof keyed>();
  const roots: typeof keyed = [];
  for (const item of keyed) {
    if (
      item.parentId &&
      knownIds.has(item.parentId) &&
      item.parentId !== item.id
    ) {
      const list = childrenMap.get(item.parentId) ?? [];
      list.push(item);
      childrenMap.set(item.parentId, list);
    } else {
      roots.push(item);
    }
  }
  if (roots.length === 0) roots.push(keyed[0]!);

  const levels: (typeof keyed)[] = [];
  const visited = new Set<string>();
  let current = roots;
  while (current.length > 0 && levels.length < 12) {
    levels.push(current);
    const next: typeof keyed = [];
    for (const item of current) {
      if (visited.has(item.id)) continue;
      visited.add(item.id);
      for (const child of childrenMap.get(item.id) ?? []) {
        if (!visited.has(child.id)) next.push(child);
      }
    }
    current = next;
  }
  const orphans = keyed.filter((k) => !visited.has(k.id));
  if (orphans.length > 0) levels.push(orphans);
  return levels;
}

function renderNodeSvg(
  node: PositionedNode,
  palette: DocumentPaletteTokensV1,
): string {
  const colors = toneColors(node.step.tone, palette);
  const labelLines = wrapLines(node.step.label, 22, 2);
  const sub = node.step.detail ?? node.step.status ?? node.step.date;
  const subLines = sub ? wrapLines(sub, 26, 3) : [];
  const totalLines = labelLines.length + subLines.length;
  const lineHeight = 14;
  const startY = node.y + (node.h - totalLines * lineHeight) / 2 + 12;
  const cx = node.x + node.w / 2;

  const textEls: string[] = [];
  labelLines.forEach((line, i) => {
    textEls.push(
      `<text x="${cx}" y="${startY + i * lineHeight}" text-anchor="middle" font-family="${escapeXmlText(palette.headingFont)}, Arial, sans-serif" font-size="11.5" font-weight="700" fill="${colors.label}">${escapeXmlText(line)}</text>`,
    );
  });
  subLines.forEach((line, i) => {
    textEls.push(
      `<text x="${cx}" y="${startY + (labelLines.length + i) * lineHeight + 1}" text-anchor="middle" font-family="${escapeXmlText(palette.bodyFont)}, Arial, sans-serif" font-size="9.5" fill="#${palette.muted}">${escapeXmlText(line)}</text>`,
    );
  });

  return [
    `<rect x="${node.x}" y="${node.y}" width="${node.w}" height="${node.h}" rx="6" fill="${colors.fill}" stroke="${colors.border}" stroke-width="1.6"/>`,
    `<rect x="${node.x}" y="${node.y}" width="${node.w}" height="5" rx="2" fill="${colors.border}"/>`,
    ...textEls,
  ].join("");
}

// Both the print surface and the Word snapshot use the same 920 × 520 viewport.
// Keep the vocabulary closed. Only escaped text and validated coordinates enter SVG.
function drawingSvg(
  steps: readonly DocumentDiagramStepV1[],
  palette: DocumentPaletteTokensV1,
  title: string,
  layers: boolean,
): string {
  const ink = `#${palette.navy}`;
  const colours = [
    [`#${palette.accent}`, `#${palette.accentSoft}`],
    ["#0E766E", "#D8F3EA"],
    ["#B56516", "#FCE9C8"],
    ["#5F56A6", "#EBE8FB"],
    ["#2472A4", "#DCF0FC"],
    ["#B04459", "#FAE1E8"],
    ["#487431", "#E4F3D8"],
    ["#495F78", "#E4EBF3"],
  ] as const;
  const shapes: string[] = [];
  const labels: string[] = [];
  // Constrain long labels without dropping part numbers or measurements.
  const fit = (value: string, width: number, size: number) =>
    Array.from(value).length * size * 0.62 > width
      ? ` textLength="${width}" lengthAdjust="spacingAndGlyphs"`
      : "";
  for (const [index, step] of steps.entries()) {
    const [stroke, fill] = step.tone
      ? [
          toneColors(step.tone, palette).border,
          toneColors(step.tone, palette).fill,
        ]
      : colours[index % colours.length]!;
    const label = escapeXmlText(step.label);
    if (layers) {
      const pitch = Math.min(84, 410 / Math.max(1, steps.length - 1));
      const y = 260 + (index - (steps.length - 1) / 2) * pitch;
      shapes.unshift(`<g transform="translate(50 ${y})" stroke="${stroke}" stroke-width="2" stroke-linejoin="round">
        <path d="M0 0 92 -37 330 -37 238 0Z" fill="${fill}"/>
        <path d="M0 0H238L330 -37V-21L238 16H0Z" fill="${stroke}"/>
        <path d="M238 0L330 -37V-21L238 16Z" fill="#000" opacity=".16"/>
        <path d="M258 -5H364" stroke-dasharray="5 4"/>
        <circle cx="258" cy="-5" r="4" fill="#fff"/>
        </g>`);
      labels.push(`<circle cx="433" cy="${y - 5}" r="17" fill="${stroke}"/><text x="433" y="${y + 1}" text-anchor="middle" fill="#fff" font-size="17">${index + 1}</text>
        <text x="466" y="${y + (step.detail ? -9 : 2)}"${fit(step.label, 428, 20)}>${label}</text>`);
      if (step.detail)
        labels.push(
          `<text x="466" y="${y + 13}" font-weight="400" font-size="17" fill="#${palette.body}"${fit(step.detail, 428, 17)}>${escapeXmlText(step.detail)}</text>`,
        );
      continue;
    }

    if (!step.bounds) return "";
    const [x, y, x2, y2] = step.bounds;
    const w = x2 - x,
      h = y2 - y,
      cx = x + w / 2,
      cy = y + h / 2;
    if (step.shape === "box" || step.shape === "ellipse") {
      const shape =
        step.shape === "box"
          ? `rect x="${x}" y="${y}" width="${w}" height="${h}" rx="4"`
          : `ellipse cx="${cx}" cy="${cy}" rx="${w / 2}" ry="${h / 2}"`;
      shapes.push(
        `<${shape} stroke="${stroke}" stroke-width="2.5" fill="${fill}"/>`,
      );
      const lines = [step.label];
      if (w < step.label.length * 12 && h >= 60 && step.label.includes(" ")) {
        const split = step.label.indexOf(
          " ",
          Math.floor(step.label.length / 3),
        );
        if (split > 0)
          lines.splice(
            0,
            1,
            step.label.slice(0, split),
            step.label.slice(split + 1),
          );
      }
      lines.forEach((line, i) =>
        labels.push(
          `<text x="${cx}" y="${cy + 7 + 23 * (i - (lines.length - 1) / 2)}" text-anchor="middle"${fit(line, Math.max(20, w - 16), 20)}>${escapeXmlText(line)}</text>`,
        ),
      );
      continue;
    }
    const length = Math.hypot(w, h),
      angle = (Math.atan2(h, w) * 180) / Math.PI;
    const dimension = step.shape === "dimension";
    const colour = step.tone ? stroke : ink;
    const transform = `translate(${x} ${y}) rotate(${angle})`;
    shapes.push(`<g transform="${transform}" fill="${colour}" stroke="${colour}" stroke-width="${dimension ? 2 : 4}">
      <path d="M0 0H${length}"/>
      ${dimension ? `<path d="M0 -10V10M${length} -10v20M0 0l10 -4v8Z"/>` : ""}
      ${step.shape !== "line" ? `<path d="M${length} 0l-10 -4v8Z"/>` : ""}
      </g>`);
    labels.push(
      `<text transform="translate(${cx} ${cy}) rotate(${angle > 90 ? angle - 180 : angle < -90 ? angle + 180 : angle})" y="-10" text-anchor="middle" stroke="#fff" stroke-width="5" paint-order="stroke" font-size="19"${fit(step.label, Math.max(30, length), 19)}>${label}</text>`,
    );
  }
  const description = steps
    .map((s) => [s.label, s.detail].filter(Boolean).join(" — "))
    .join(", ");
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 920 520" width="920" height="520" role="img" aria-label="${escapeXmlText(title)}"><desc>${escapeXmlText(description)}</desc><rect width="920" height="520" fill="#fff"/><g transform="translate(${layers ? "0 0" : "60 35"})" font-family="Arial, sans-serif" font-size="20" font-weight="600" fill="${ink}">${shapes.join("")}${labels.join("")}</g></svg>`;
}

export function renderDiagramSvg(
  diagramType: DocumentDiagramTypeV1,
  steps: readonly DocumentDiagramStepV1[],
  palette: DocumentPaletteTokensV1,
  title?: string,
): string {
  if (steps.length === 0) return "";
  if (diagramType === "schematic" || diagramType === "layers") {
    return drawingSvg(
      steps,
      palette,
      title ?? diagramType,
      diagramType === "layers",
    );
  }
  const safeTitle = title ? `<desc>${escapeXmlText(title)}</desc>` : "";

  if (diagramType === "process" || diagramType === "timeline") {
    const perRow = Math.min(4, Math.max(1, steps.length));
    const boxW = 166;
    const boxH = 74;
    const gapX = 28;
    const gapY = 26;
    const pad = 18;
    const rows = Math.ceil(steps.length / perRow);
    const width = pad * 2 + perRow * boxW + (perRow - 1) * gapX;
    const height = pad * 2 + rows * boxH + (rows - 1) * gapY;
    const nodes: PositionedNode[] = steps.map((step, idx) => {
      const r = Math.floor(idx / perRow);
      const c = idx % perRow;
      return {
        h: boxH,
        id: step.id?.trim() || `step_${idx + 1}`,
        step,
        w: boxW,
        x: pad + c * (boxW + gapX),
        y: pad + r * (boxH + gapY),
      };
    });
    const connectors: string[] = [];
    for (let i = 0; i < nodes.length - 1; i += 1) {
      const a = nodes[i]!;
      const b = nodes[i + 1]!;
      if (a.y === b.y) {
        const y = a.y + a.h / 2;
        connectors.push(
          `<line x1="${a.x + a.w}" y1="${y}" x2="${b.x - 5}" y2="${y}" stroke="#${palette.accent}" stroke-width="1.8" marker-end="url(#arrow)"/>`,
        );
      } else {
        const x1 = a.x + a.w / 2;
        const y1 = a.y + a.h;
        const midY = y1 + gapY / 2;
        const x2 = b.x + b.w / 2;
        connectors.push(
          `<path d="M ${x1} ${y1} L ${x1} ${midY} L ${x2} ${midY} L ${x2} ${b.y - 5}" fill="none" stroke="#${palette.accent}" stroke-width="1.6" marker-end="url(#arrow)"/>`,
        );
      }
    }
    return [
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="${escapeXmlText(title ?? diagramType)}">`,
      safeTitle,
      `<defs><marker id="arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="#${palette.accent}"/></marker></defs>`,
      `<rect width="${width}" height="${height}" fill="#FFFFFF"/>`,
      ...connectors,
      ...nodes.map((n) => renderNodeSvg(n, palette)),
      `</svg>`,
    ].join("");
  }

  // org_chart and flowchart: hierarchical tree layout with orthogonal elbow connectors
  const levels = buildTreeLevels(steps);
  const maxCols = Math.max(...levels.map((l) => l.length), 1);
  const maxLinesInChart = Math.max(
    1,
    ...steps.map((step) => {
      const labelCount = wrapLines(step.label, 22, 2).length;
      const sub = step.detail ?? step.status ?? step.date;
      const subCount = sub ? wrapLines(sub, 26, 3).length : 0;
      return labelCount + subCount;
    }),
  );
  const boxW = maxCols >= 5 ? 140 : 172;
  const boxH = Math.max(72, 26 + maxLinesInChart * 15);
  const gapX = 24;
  const gapY = diagramType === "flowchart" ? 42 : 34;
  const pad = 20;
  const width = Math.max(420, pad * 2 + maxCols * boxW + (maxCols - 1) * gapX);
  const height = pad * 2 + levels.length * boxH + (levels.length - 1) * gapY;

  const byId = new Map<string, PositionedNode>();
  const allNodes: PositionedNode[] = [];
  levels.forEach((level, levelIdx) => {
    const levelWidth = level.length * boxW + (level.length - 1) * gapX;
    const startX = Math.round((width - levelWidth) / 2);
    const y = pad + levelIdx * (boxH + gapY);
    level.forEach((entry, colIdx) => {
      const node: PositionedNode = {
        ...(entry.step.branchLabel
          ? { branchLabel: entry.step.branchLabel }
          : {}),
        h: boxH,
        id: entry.id,
        ...(entry.parentId ? { parentId: entry.parentId } : {}),
        step: entry.step,
        w: boxW,
        x: startX + colIdx * (boxW + gapX),
        y,
      };
      byId.set(node.id, node);
      allNodes.push(node);
    });
  });

  const strokeColor =
    diagramType === "flowchart" ? "#991B1B" : `#${palette.accent}`;
  const connectors: string[] = [];
  const hasExplicitLinks = allNodes.some(
    (n) => n.parentId && byId.has(n.parentId),
  );
  if (hasExplicitLinks) {
    for (const node of allNodes) {
      if (!node.parentId) continue;
      const parent = byId.get(node.parentId);
      if (!parent) continue;
      const x1 = parent.x + parent.w / 2;
      const y1 = parent.y + parent.h;
      const x2 = node.x + node.w / 2;
      const y2 = node.y;
      const midY = Math.round(y1 + (y2 - y1) / 2);
      const marker =
        diagramType === "flowchart" ? ' marker-end="url(#flowArrow)"' : "";
      const targetY = diagramType === "flowchart" ? y2 - 5 : y2;
      connectors.push(
        `<path d="M ${x1} ${y1} L ${x1} ${midY} L ${x2} ${midY} L ${x2} ${targetY}" fill="none" stroke="${strokeColor}" stroke-width="1.6"${marker}/>`,
      );
      if (node.branchLabel) {
        const lx = Math.round((x1 + x2) / 2);
        connectors.push(
          `<rect x="${lx - 32}" y="${midY - 9}" width="64" height="16" rx="3" fill="#FFFFFF"/>`,
          `<text x="${lx}" y="${midY + 3}" text-anchor="middle" font-family="${escapeXmlText(palette.bodyFont)}, Arial, sans-serif" font-size="8.5" font-weight="700" fill="${strokeColor}">${escapeXmlText(node.branchLabel.slice(0, 14))}</text>`,
        );
      }
    }
  } else if (levels.length > 1) {
    // Default hub connectors from first level root to row 2, and vertically downward
    const root = allNodes[0]!;
    const rx = root.x + root.w / 2;
    const ry = root.y + root.h;
    for (let i = 1; i < allNodes.length; i += 1) {
      const child = allNodes[i]!;
      const prevRowEnd = i < 1 + levels[1]!.length;
      if (prevRowEnd) {
        const cx = child.x + child.w / 2;
        const midY = Math.round(ry + (child.y - ry) / 2);
        const targetY = diagramType === "flowchart" ? child.y - 5 : child.y;
        const marker =
          diagramType === "flowchart" ? ' marker-end="url(#flowArrow)"' : "";
        connectors.push(
          `<path d="M ${rx} ${ry} L ${rx} ${midY} L ${cx} ${midY} L ${cx} ${targetY}" fill="none" stroke="${strokeColor}" stroke-width="1.6"${marker}/>`,
        );
      }
    }
  }

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="${escapeXmlText(title ?? diagramType)}">`,
    safeTitle,
    `<defs><marker id="flowArrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="${strokeColor}"/></marker></defs>`,
    `<rect width="${width}" height="${height}" fill="#FFFFFF"/>`,
    ...connectors,
    ...allNodes.map((n) => renderNodeSvg(n, palette)),
    `</svg>`,
  ].join("");
}

/** Wraps an SVG diagram inside a clean, self-contained HTML snippet suitable for PNG rasterisation. */
export function diagramSvgHtmlWrapper(svg: string): string {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:0;background:#fff;}svg{display:block;max-width:100%;height:auto;}</style></head><body>${svg}</body></html>`;
}
