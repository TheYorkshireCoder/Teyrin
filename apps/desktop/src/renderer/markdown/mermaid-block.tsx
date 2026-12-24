import { memo, useEffect, useId, useMemo, useState } from "react";

import { parseMermaidDiagram } from "./mermaid-parser";
import type {
  MermaidFlowDiagram,
  MermaidFlowNode,
  MermaidSequenceDiagram,
} from "./mermaid-parser";
import { tokenizeCode } from "./syntax-highlight";

export interface MermaidBlockProps {
  readonly code: string;
  readonly closed?: boolean;
  readonly onCopyCode?: (code: string) => void;
}

function renderFlowNode(node: MermaidFlowNode) {
  const cx = node.x + node.width / 2;
  const cy = node.y + node.height / 2;
  if (node.shape === "diamond") {
    const pts = `${cx},${node.y - 4} ${node.x + node.width + 6},${cy} ${cx},${node.y + node.height + 4} ${node.x - 6},${cy}`;
    return (
      <g key={node.id} className="md-mermaid-node">
        <polygon points={pts} className="md-mermaid-node-shape" />
        <text x={cx} y={cy} className="md-mermaid-node-label">
          {node.label}
        </text>
      </g>
    );
  }
  const rx =
    node.shape === "circle" || node.shape === "stadium"
      ? node.height / 2
      : node.shape === "rounded"
        ? 10
        : 5;
  return (
    <g key={node.id} className="md-mermaid-node">
      <rect
        x={node.x}
        y={node.y}
        width={node.width}
        height={node.height}
        rx={rx}
        ry={rx}
        className="md-mermaid-node-shape"
      />
      <text x={cx} y={cy} className="md-mermaid-node-label">
        {node.label}
      </text>
    </g>
  );
}

function FlowchartSvg({
  diagram,
  markerId,
}: {
  readonly diagram: MermaidFlowDiagram;
  readonly markerId: string;
}) {
  const byId = new Map(diagram.nodes.map((n) => [n.id, n]));
  return (
    <svg
      className="md-mermaid-svg"
      viewBox={`0 0 ${diagram.width} ${diagram.height}`}
      role="img"
      aria-label="Mermaid flowchart diagram"
    >
      <defs>
        <marker
          id={markerId}
          viewBox="0 0 10 10"
          refX="8"
          refY="5"
          markerWidth="7"
          markerHeight="7"
          orient="auto-start-reverse"
        >
          <path d="M 0 1 L 10 5 L 0 9 z" className="md-mermaid-arrow" />
        </marker>
      </defs>
      {diagram.edges.map((edge, idx) => {
        const from = byId.get(edge.from);
        const to = byId.get(edge.to);
        if (!from || !to) return null;
        const horizontal = diagram.direction === "LR";
        const x1 = horizontal ? from.x + from.width : from.x + from.width / 2;
        const y1 = horizontal ? from.y + from.height / 2 : from.y + from.height;
        const x2 = horizontal ? to.x : to.x + to.width / 2;
        const y2 = horizontal ? to.y + to.height / 2 : to.y;
        const mx = (x1 + x2) / 2;
        const my = (y1 + y2) / 2;
        const pathD = horizontal
          ? `M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`
          : `M ${x1} ${y1} C ${x1} ${my}, ${x2} ${my}, ${x2} ${y2}`;
        return (
          <g key={`${edge.from}-${edge.to}-${idx}`} className="md-mermaid-edge">
            <path
              d={pathD}
              className={
                edge.dashed
                  ? "md-mermaid-edge-path md-mermaid-edge-path--dashed"
                  : "md-mermaid-edge-path"
              }
              markerEnd={`url(#${markerId})`}
            />
            {edge.label && (
              <text x={mx} y={my - 5} className="md-mermaid-edge-label">
                {edge.label}
              </text>
            )}
          </g>
        );
      })}
      {diagram.nodes.map(renderFlowNode)}
    </svg>
  );
}

function SequenceSvg({
  diagram,
  markerId,
}: {
  readonly diagram: MermaidSequenceDiagram;
  readonly markerId: string;
}) {
  const xById = new Map(diagram.participants.map((p) => [p.id, p.x]));
  const lifelineBottom = diagram.height - 16;
  return (
    <svg
      className="md-mermaid-svg"
      viewBox={`0 0 ${diagram.width} ${diagram.height}`}
      role="img"
      aria-label="Mermaid sequence diagram"
    >
      <defs>
        <marker
          id={markerId}
          viewBox="0 0 10 10"
          refX="8"
          refY="5"
          markerWidth="7"
          markerHeight="7"
          orient="auto-start-reverse"
        >
          <path d="M 0 1 L 10 5 L 0 9 z" className="md-mermaid-arrow" />
        </marker>
      </defs>
      {diagram.participants.map((p) => (
        <g key={p.id}>
          <line
            x1={p.x}
            y1={48}
            x2={p.x}
            y2={lifelineBottom}
            className="md-mermaid-lifeline"
          />
          <rect
            x={p.x - 56}
            y={14}
            width={112}
            height={34}
            rx={6}
            className="md-mermaid-node-shape"
          />
          <text x={p.x} y={31} className="md-mermaid-node-label">
            {p.label}
          </text>
        </g>
      ))}
      {diagram.messages.map((msg, idx) => {
        const x1 = xById.get(msg.from);
        const x2 = xById.get(msg.to);
        if (x1 === undefined || x2 === undefined) return null;
        const selfLoop = x1 === x2;
        return (
          <g key={`${msg.from}-${msg.to}-${idx}`} className="md-mermaid-edge">
            {selfLoop ? (
              <path
                d={`M ${x1} ${msg.y} H ${x1 + 36} V ${msg.y + 18} H ${x1 + 4}`}
                className={
                  msg.dashed
                    ? "md-mermaid-edge-path md-mermaid-edge-path--dashed"
                    : "md-mermaid-edge-path"
                }
                markerEnd={`url(#${markerId})`}
              />
            ) : (
              <line
                x1={x1}
                y1={msg.y}
                x2={x2}
                y2={msg.y}
                className={
                  msg.dashed
                    ? "md-mermaid-edge-path md-mermaid-edge-path--dashed"
                    : "md-mermaid-edge-path"
                }
                markerEnd={`url(#${markerId})`}
              />
            )}
            {msg.label && (
              <text
                x={selfLoop ? x1 + 42 : (x1 + x2) / 2}
                y={msg.y - 6}
                className="md-mermaid-edge-label"
              >
                {msg.label}
              </text>
            )}
          </g>
        );
      })}
    </svg>
  );
}

export const MermaidBlock = memo(function MermaidBlock({
  code,
  closed = true,
  onCopyCode,
}: MermaidBlockProps) {
  const [mode, setMode] = useState<"diagram" | "edit" | "source">("diagram");
  const [draftCode, setDraftCode] = useState(code);
  const [copied, setCopied] = useState(false);
  const rawMarkerId = useId();
  const markerId = `md-arrow-${rawMarkerId.replace(/[^a-zA-Z0-9_-]/gu, "")}`;

  useEffect(() => {
    setDraftCode(code);
  }, [code]);

  const diagram = useMemo(() => parseMermaidDiagram(draftCode), [draftCode]);
  const tokens = useMemo(() => tokenizeCode(draftCode, "plain"), [draftCode]);
  const canRenderDiagram = closed && diagram.kind !== "unsupported";
  const isModified = draftCode !== code;

  const handleCopy = () => {
    if (onCopyCode) {
      onCopyCode(draftCode);
    } else if (typeof navigator !== "undefined" && navigator.clipboard) {
      void navigator.clipboard.writeText(draftCode);
    }
    setCopied(true);
    globalThis.setTimeout(() => setCopied(false), 1600);
  };

  return (
    <div className="md-code-block md-mermaid-block" data-testid="mermaid-block">
      <div className="md-code-header">
        <div className="md-code-header-left">
          <span className="md-code-lang">mermaid</span>
          {diagram.kind !== "unsupported" && (
            <span className="md-code-subpill">{diagram.kind}</span>
          )}
        </div>
        <div className="md-code-actions">
          <div className="md-segmented" role="group" aria-label="Mermaid view">
            <button
              type="button"
              className={
                mode === "diagram"
                  ? "md-seg-btn md-seg-btn--active"
                  : "md-seg-btn"
              }
              aria-pressed={mode === "diagram"}
              onClick={() => setMode("diagram")}
            >
              Diagram
            </button>
            <button
              type="button"
              className={
                mode === "edit" ? "md-seg-btn md-seg-btn--active" : "md-seg-btn"
              }
              aria-pressed={mode === "edit"}
              data-testid="mermaid-edit-btn"
              onClick={() => setMode("edit")}
            >
              Edit
            </button>
            <button
              type="button"
              className={
                mode === "source"
                  ? "md-seg-btn md-seg-btn--active"
                  : "md-seg-btn"
              }
              aria-pressed={mode === "source"}
              onClick={() => setMode("source")}
            >
              Source
            </button>
          </div>
          {isModified && (
            <button
              type="button"
              className="md-copy-btn"
              data-testid="mermaid-reset-btn"
              onClick={() => setDraftCode(code)}
            >
              Reset
            </button>
          )}
          <button type="button" className="md-copy-btn" onClick={handleCopy}>
            {copied ? "Copied" : "Copy"}
          </button>
        </div>
      </div>

      {mode === "edit" ? (
        <div className="md-mermaid-editor">
          <textarea
            aria-label="Edit Mermaid diagram source"
            className="md-mermaid-textarea"
            data-testid="mermaid-editor-textarea"
            onChange={(e) => setDraftCode(e.target.value)}
            value={draftCode}
          />
          {canRenderDiagram ? (
            <div className="md-mermaid-canvas">
              {diagram.kind === "flowchart" ? (
                <FlowchartSvg diagram={diagram} markerId={markerId} />
              ) : (
                <SequenceSvg diagram={diagram} markerId={markerId} />
              )}
            </div>
          ) : (
            <div className="md-mermaid-fallback-note">
              Enter valid Mermaid flowchart or sequence syntax to update the
              diagram preview.
            </div>
          )}
        </div>
      ) : mode === "diagram" && canRenderDiagram ? (
        <div className="md-mermaid-canvas">
          {diagram.kind === "flowchart" ? (
            <FlowchartSvg diagram={diagram} markerId={markerId} />
          ) : (
            <SequenceSvg diagram={diagram} markerId={markerId} />
          )}
        </div>
      ) : (
        <div className="md-mermaid-source-wrap">
          {mode === "diagram" && !canRenderDiagram && (
            <div className="md-mermaid-fallback-note">
              {closed
                ? "Visual preview supports flowcharts and sequence diagrams — showing Mermaid source."
                : "Streaming Mermaid diagram source..."}
            </div>
          )}
          <pre className="md-code-pre">
            <code>
              {tokens.map((tok, i) => (
                <span key={i} className={`syn-${tok.type}`}>
                  {tok.value}
                </span>
              ))}
            </code>
          </pre>
        </div>
      )}
    </div>
  );
});
