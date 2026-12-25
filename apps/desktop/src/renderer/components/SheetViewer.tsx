import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";

/** The live sheet: what a spreadsheet shows, and the formula behind a cell. */

type WorkbookView = WorkbookPreviewView;
type Sheet = WorkbookView["sheets"][number];
type Cell = Sheet["rows"][number]["cells"][number];
type Look = Sheet["styles"][number];

const USUAL_ROW = 20;
const LEAST_ROWS = 12;

function columnName(index: number): string {
  let name = "";
  for (let at = index; at > 0; at = Math.floor((at - 1) / 26))
    name = String.fromCharCode(65 + ((at - 1) % 26)) + name;
  return name;
}

function lookCss(look: Look, cell: Cell): CSSProperties {
  const align =
    look.align ??
    (cell.kind === "number"
      ? "right"
      : cell.kind === "other"
        ? "center"
        : "left");
  const pad = 4 + (look.indent ?? 0) * 9;
  return {
    alignItems:
      look.valign === "middle"
        ? "center"
        : look.valign === "top"
          ? "flex-start"
          : "flex-end",
    color: cell.color
      ? `#${cell.color}`
      : look.color
        ? `#${look.color}`
        : undefined,
    fontFamily: look.font
      ? `"${look.font.replace(/["\\]/gu, "")}", Calibri, Carlito, sans-serif`
      : undefined,
    fontSize: look.size ? `${(look.size * 4) / 3}px` : undefined,
    fontStyle: look.italic ? "italic" : undefined,
    fontWeight: look.bold ? 700 : undefined,
    justifyContent:
      align === "right"
        ? "flex-end"
        : align === "center"
          ? "center"
          : undefined,
    paddingLeft: align === "right" ? 4 : pad,
    paddingRight: align === "right" ? pad : 4,
    textAlign: align,
    textDecoration:
      [look.underline && "underline", look.strike && "line-through"]
        .filter(Boolean)
        .join(" ") || undefined,
    whiteSpace: look.wrap ? "pre-wrap" : "pre",
  };
}

export function SheetViewer({
  initialSheet = 0,
  view,
  zoom = 1,
}: {
  readonly initialSheet?: number;
  readonly view: WorkbookView;
  readonly zoom?: number;
}) {
  const [sheetIndex, setSheetIndex] = useState(initialSheet);
  const [chosen, setChosen] = useState<{ column: number; row: number }>();
  const gridRef = useRef<HTMLDivElement>(null);
  const sheet = view.sheets[Math.min(sheetIndex, view.sheets.length - 1)];

  useEffect(() => {
    setSheetIndex(initialSheet);
    setChosen(undefined);
  }, [initialSheet, view]);

  const rows = useMemo(
    () => new Map(sheet?.rows.map((row) => [row.row, row])),
    [sheet],
  );
  const lastRow = Math.max(
    LEAST_ROWS,
    ...(sheet?.rows.map((row) => row.row) ?? []),
    // Row numbers run on beside a chart, as they do in Excel.
    ...(sheet?.charts.map(
      (chart) => chart.row + Math.ceil(chart.height / USUAL_ROW) + 1,
    ) ?? []),
  );
  const tops = useMemo(() => {
    const out = [0];
    for (let row = 1; row <= lastRow; row += 1)
      out.push(out[row - 1]! + (rows.get(row)?.height ?? USUAL_ROW));
    return out;
  }, [lastRow, rows]);

  if (!sheet) return null;

  const covered = new Set<string>();
  const width = sheet.columns.reduce((sum, at) => sum + at, 0);
  const chartTop = (row: number) =>
    row - 1 < tops.length
      ? tops[row - 1]!
      : tops[tops.length - 1]! + (row - tops.length) * USUAL_ROW;
  const tall = Math.max(
    tops[tops.length - 1]!,
    ...sheet.charts.map((chart) => chartTop(chart.row) + chart.height + 12),
  );
  const wide = Math.max(
    width,
    ...sheet.charts.map(
      (chart) =>
        sheet.columns.slice(0, chart.column - 1).reduce((a, b) => a + b, 0) +
        chart.width,
    ),
  );
  const active = chosen
    ? rows.get(chosen.row)?.cells.find((cell) => cell.column === chosen.column)
    : undefined;
  const hidden =
    sheet.moreRows > 0 || sheet.moreColumns > 0
      ? `${[
          sheet.moreRows > 0 && `${sheet.moreRows.toLocaleString()} more rows`,
          sheet.moreColumns > 0 && `${sheet.moreColumns} more columns`,
        ]
          .filter(Boolean)
          .join(" and ")} in the file. Open it to see them all.`
      : "";

  const move = (columns: number, down: number) => {
    const next = {
      column: Math.min(
        sheet.columns.length,
        Math.max(1, (chosen?.column ?? 1) + (chosen ? columns : 0)),
      ),
      row: Math.min(
        lastRow,
        Math.max(1, (chosen?.row ?? 1) + (chosen ? down : 0)),
      ),
    };
    setChosen(next);
    gridRef.current
      ?.querySelector(`[data-cell="${columnName(next.column)}${next.row}"]`)
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  };

  return (
    <div className="sheet-view" data-testid="sheet-view">
      <div aria-live="polite" className="sheet-view__bar">
        <span className="sheet-view__ref">
          {chosen ? `${columnName(chosen.column)}${chosen.row}` : "Cell"}
        </span>
        <span className="sheet-view__formula" data-testid="sheet-formula">
          {chosen
            ? active?.formula
              ? `=${active.formula}`
              : (active?.text ?? "")
            : "Choose a cell to see its formula or full text"}
        </span>
        {active?.formula ? (
          <span className="sheet-view__answer">{active.text}</span>
        ) : null}
      </div>
      <div
        aria-label={`${sheet.name} sheet`}
        className="sheet-view__scroll"
        onKeyDown={(event) => {
          const step = {
            ArrowDown: [0, 1],
            ArrowLeft: [-1, 0],
            ArrowRight: [1, 0],
            ArrowUp: [0, -1],
          }[event.key];
          if (!step) return;
          event.preventDefault();
          move(step[0]!, step[1]!);
        }}
        ref={gridRef}
        role="region"
        tabIndex={0}
      >
        <div className="sheet-view__paper" style={{ zoom }}>
          <table
            className="sheet-view__grid"
            data-lines={sheet.gridLines}
            style={{ width: width + 40 }}
          >
            <colgroup>
              <col style={{ width: 40 }} />
              {sheet.columns.map((size, index) => (
                <col key={index} style={{ width: size }} />
              ))}
            </colgroup>
            <thead>
              <tr>
                <th aria-label="Row" />
                {sheet.columns.map((_, index) => (
                  <th
                    data-active={chosen?.column === index + 1}
                    key={index}
                    scope="col"
                  >
                    {columnName(index + 1)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {Array.from({ length: lastRow }, (_, index) => {
                const row = index + 1;
                const height = rows.get(row)?.height ?? USUAL_ROW;
                const frozen = row <= sheet.frozenRows;
                const cells = new Map(
                  rows.get(row)?.cells.map((cell) => [cell.column, cell]),
                );
                return (
                  <tr key={row} style={{ height }}>
                    <th
                      data-active={chosen?.row === row}
                      data-frozen={frozen}
                      scope="row"
                      style={frozen ? { top: 22 + tops[index]! } : undefined}
                    >
                      {row}
                    </th>
                    {sheet.columns.map((_, at) => {
                      const column = at + 1;
                      if (covered.has(`${column}:${row}`)) return null;
                      const cell = cells.get(column);
                      const look = cell ? sheet.styles[cell.style] : undefined;
                      const across = cell?.columnSpan ?? 1;
                      const down = cell?.rowSpan ?? 1;
                      if (across > 1 || down > 1)
                        for (let r = row; r < row + down; r += 1)
                          for (let c = column; c < column + across; c += 1)
                            covered.add(`${c}:${r}`);
                      const isChosen =
                        chosen?.column === column && chosen.row === row;
                      const spills =
                        cell?.kind === "text" &&
                        !look?.wrap &&
                        !cells.get(column + across)?.text;
                      return (
                        <td
                          colSpan={across > 1 ? across : undefined}
                          data-cell={`${columnName(column)}${row}`}
                          data-chosen={isChosen}
                          data-frozen={frozen}
                          key={column}
                          onClick={() => setChosen({ column, row })}
                          rowSpan={down > 1 ? down : undefined}
                          style={{
                            background: look?.fill
                              ? `#${look.fill}`
                              : undefined,
                            borderBottom: look?.borderBottom,
                            borderLeft: look?.borderLeft,
                            borderRight: look?.borderRight,
                            borderTop: look?.borderTop,
                            ...(frozen ? { top: 22 + tops[index]! } : {}),
                          }}
                        >
                          {cell && look ? (
                            <div
                              className="sheet-view__cell"
                              data-spills={spills}
                              style={{
                                ...lookCss(look, cell),
                                height:
                                  tops[Math.min(lastRow, index + down)]! -
                                  tops[index]!,
                              }}
                            >
                              <span>{cell.text}</span>
                            </div>
                          ) : null}
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
            </tbody>
          </table>
          {sheet.charts.map((chart, index) => (
            <img
              alt={`Chart: ${chart.title}`}
              className="sheet-view__chart"
              key={index}
              src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(chart.svg)}`}
              style={{
                background: chart.background ?? "var(--teyrin-paper)",
                height: chart.height,
                left:
                  40 +
                  sheet.columns
                    .slice(0, chart.column - 1)
                    .reduce((a, b) => a + b, 0),
                top: 22 + chartTop(chart.row),
                width: chart.width,
              }}
            />
          ))}
          <div
            aria-hidden="true"
            style={{
              height: Math.max(0, tall - tops[tops.length - 1]!),
              width: wide + 40,
            }}
          />
        </div>
      </div>
      <div className="sheet-view__foot">
        <div aria-label="Sheets" className="sheet-view__tabs" role="tablist">
          {view.sheets.map((entry, index) => (
            <button
              aria-selected={entry === sheet}
              key={entry.name}
              onClick={() => {
                setSheetIndex(index);
                setChosen(undefined);
              }}
              role="tab"
              type="button"
            >
              {entry.name}
            </button>
          ))}
        </div>
        {hidden ? <span className="sheet-view__more">{hidden}</span> : null}
      </div>
    </div>
  );
}
