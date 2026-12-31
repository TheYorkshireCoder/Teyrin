import { memo, useEffect, useId, useMemo, useRef, useState } from "react";
import type { KeyboardEvent, PointerEvent, ReactNode } from "react";

import "./chart-card.css";

type ChartType = "line" | "bar";
type ChartView = ChartType | "table";

interface ChartSeries {
  readonly name: string;
  readonly values: readonly (number | null)[];
}

export interface ChartCardData {
  readonly labels: readonly string[];
  readonly note?: string;
  readonly series: readonly ChartSeries[];
  readonly title?: string;
  readonly type: ChartType;
  readonly unit?: string;
}

const MAX_SERIES = 6;
const MAX_POINTS = 60;
const PLOT_HEIGHT = 220;
const MARGIN = { bottom: 26, left: 52, right: 16, top: 20 } as const;

/** Fixed order, so hiding one series never repaints the others. */
const SERIES_COLOURS = [
  "var(--teyrin-chart-1)",
  "var(--teyrin-chart-2)",
  "var(--teyrin-chart-3)",
  "var(--teyrin-chart-4)",
  "var(--teyrin-chart-5)",
  "var(--teyrin-chart-6)",
] as const;

function shortText(value: unknown, limit: number): string | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const text = String(value).trim();
  if (text.length <= limit) return text || undefined;
  // Cut between words, and show that there was more.
  return `${text.slice(0, limit - 1).replace(/\s+\S*$/u, "")}…`;
}

export function parseChartCardData(raw: string): ChartCardData | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.trim());
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  if (!Array.isArray(record["labels"]) || !Array.isArray(record["series"])) {
    return null;
  }
  const labels = record["labels"]
    .slice(0, MAX_POINTS)
    .map((label) => shortText(label, 60) ?? "");
  if (labels.length < 2) return null;
  const series: ChartSeries[] = [];
  for (const entry of record["series"].slice(0, MAX_SERIES)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const item = entry as Record<string, unknown>;
    if (!Array.isArray(item["values"])) continue;
    const source = item["values"] as readonly unknown[];
    const values = labels.map((_, index) => {
      const value = source[index];
      return typeof value === "number" && Number.isFinite(value) ? value : null;
    });
    if (values.every((value) => value === null)) continue;
    series.push({
      name: shortText(item["name"], 60) ?? `Series ${series.length + 1}`,
      values,
    });
  }
  if (series.length === 0) return null;
  const title = shortText(record["title"], 120);
  const unit = shortText(record["unit"], 16);
  const note = shortText(record["note"], 400);
  return {
    labels,
    ...(note ? { note } : {}),
    series,
    ...(title ? { title } : {}),
    type: record["type"] === "line" ? "line" : "bar",
    ...(unit ? { unit } : {}),
  };
}

export function formatChartValue(
  value: number,
  unit?: string,
  compact = false,
): string {
  const size = Math.abs(value);
  const money = unit !== undefined && /^[£$€¥]$/u.test(unit);
  const shorten = compact && size >= 10_000;
  const text = size.toLocaleString("en-GB", {
    maximumFractionDigits: size >= 1_000 && !shorten ? 0 : 2,
    // Pence are written in full: £0.50, never £0.5.
    ...(money && size < 1_000 && !Number.isInteger(value)
      ? { minimumFractionDigits: 2 }
      : {}),
    ...(shorten ? { notation: "compact" as const } : {}),
  });
  const sign = value < 0 ? "−" : "";
  if (money) return `${sign}${unit}${text}`;
  if (unit === "%" || unit === "°C" || unit === "°F") {
    return `${sign}${text}${unit}`;
  }
  return unit && !compact ? `${sign}${text} ${unit}` : `${sign}${text}`;
}

/** Four or five round gridline values that cover the data. */
export function chartTicks(
  min: number,
  max: number,
  fromZero: boolean,
): readonly number[] {
  let low = fromZero ? Math.min(0, min) : min;
  let high = fromZero ? Math.max(0, max) : max;
  if (low === high) {
    low -= Math.abs(low) || 1;
    high += Math.abs(high) || 1;
  }
  const rough = (high - low) / 4;
  const power = 10 ** Math.floor(Math.log10(rough));
  const step =
    [1, 2, 2.5, 5, 10].map((n) => n * power).find((n) => n >= rough) ??
    10 * power;
  // A line may start above zero, but never dip below it for positive data.
  const first = Math.floor(low / step);
  const last = Math.ceil(high / step);
  const ticks: number[] = [];
  for (let index = first; index <= last; index += 1) {
    ticks.push(Number((index * step).toPrecision(12)));
  }
  return ticks;
}

function linePath(
  values: readonly (number | null)[],
  x: (index: number) => number,
  y: (value: number) => number,
): string {
  let path = "";
  let drawing = false;
  values.forEach((value, index) => {
    if (value === null) {
      drawing = false;
      return;
    }
    path += `${drawing ? "L" : "M"}${x(index).toFixed(1)} ${y(value).toFixed(1)}`;
    drawing = true;
  });
  return path;
}

function columnPath(
  x: number,
  width: number,
  base: number,
  tip: number,
): string {
  const radius = Math.min(4, width / 2, Math.abs(base - tip));
  const dir = tip <= base ? 1 : -1;
  return `M${x} ${base}V${tip + dir * radius}Q${x} ${tip} ${x + radius} ${tip}H${x + width - radius}Q${x + width} ${tip} ${x + width} ${tip + dir * radius}V${base}Z`;
}

/** Shows only as many labels as fit side by side, always including the last. */
function labelStride(labels: readonly string[], plotWidth: number): number {
  const longest = Math.min(
    14,
    labels.reduce((max, label) => Math.max(max, label.length), 1),
  );
  const fits = Math.max(1, Math.floor(plotWidth / (longest * 7 + 14)));
  return Math.max(1, Math.ceil(labels.length / fits));
}

export const ChartCard = memo(function ChartCard({
  closed,
  code,
  fallback,
}: {
  readonly closed: boolean;
  readonly code: string;
  readonly fallback: ReactNode;
}) {
  const data = useMemo(
    () => (closed ? parseChartCardData(code) : null),
    [closed, code],
  );
  if (!closed) {
    return (
      <div className="rich-card-loading" role="status">
        Drawing the chart…
      </div>
    );
  }
  if (!data) return <>{fallback}</>;
  return <ChartFigure data={data} />;
});

function ChartFigure({ data }: { readonly data: ChartCardData }) {
  const [view, setView] = useState<ChartView>(data.type);
  const [hidden, setHidden] = useState<ReadonlySet<number>>(() => new Set());
  const [active, setActive] = useState<number | null>(null);
  const [width, setWidth] = useState(640);
  const plotRef = useRef<HTMLDivElement>(null);
  const titleId = useId();

  useEffect(() => {
    const element = plotRef.current;
    if (!element || typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(([entry]) => {
      const next = Math.round(entry?.contentRect.width ?? 0);
      if (next > 0) setWidth(next);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [view]);

  const shown = data.series
    .map((series, index) => ({ index, series }))
    .filter(({ index }) => !hidden.has(index));
  const numbers = shown.flatMap(({ series }) =>
    series.values.filter((value): value is number => value !== null),
  );
  const ticks = chartTicks(
    Math.min(...numbers),
    Math.max(...numbers),
    view === "bar",
  );
  const low = ticks[0] ?? 0;
  const high = ticks.at(-1) ?? 1;
  const plotWidth = Math.max(80, width - MARGIN.left - MARGIN.right);
  const innerHeight = PLOT_HEIGHT - MARGIN.top - MARGIN.bottom;
  const band = plotWidth / data.labels.length;
  const x = (index: number) =>
    view === "bar"
      ? MARGIN.left + band * (index + 0.5)
      : MARGIN.left + (plotWidth * index) / (data.labels.length - 1);
  const y = (value: number) =>
    MARGIN.top + innerHeight * (1 - (value - low) / (high - low || 1));
  const stride = labelStride(data.labels, plotWidth);
  const last = data.labels.length - 1;
  // A long label is only cut short when the next one would run into it.
  const labelRoom = Math.max(
    14,
    Math.floor((band * stride) / (view === "bar" ? 6.5 : 10)),
  );
  const describe = (index: number) =>
    `${data.labels[index]}: ${shown
      .map(({ series }) => {
        const value = series.values[index] ?? null;
        return `${series.name} ${value === null ? "no figure" : formatChartValue(value, data.unit)}`;
      })
      .join(", ")}`;

  const toggleSeries = (index: number) => {
    setHidden((current) => {
      const next = new Set(current);
      if (next.has(index)) next.delete(index);
      // One series always stays, or there is nothing to look at.
      else if (next.size < data.series.length - 1) next.add(index);
      return next;
    });
  };
  const followPointer = (event: PointerEvent<SVGSVGElement>) => {
    const left = event.currentTarget.getBoundingClientRect().left;
    const offset = event.clientX - left - MARGIN.left;
    const index =
      view === "bar"
        ? Math.floor(offset / band)
        : Math.round((offset / plotWidth) * last);
    setActive(Math.max(0, Math.min(last, index)));
  };
  const followKey = (event: KeyboardEvent<SVGSVGElement>) => {
    const from = active ?? (event.key === "ArrowLeft" ? last + 1 : -1);
    const next =
      event.key === "ArrowRight"
        ? from + 1
        : event.key === "ArrowLeft"
          ? from - 1
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? last
              : null;
    if (next === null) return;
    event.preventDefault();
    setActive(Math.max(0, Math.min(last, next)));
  };

  const columnWidth = Math.max(
    2,
    Math.min(24, (band * 0.72) / shown.length - 2),
  );
  const zeroLine = y(Math.max(low, Math.min(high, 0)));

  return (
    <figure
      aria-labelledby={data.title ? titleId : undefined}
      className="chart-card"
      data-testid="chart-card"
    >
      <div className="chart-card__head">
        {data.title && (
          <figcaption className="chart-card__title" id={titleId}>
            {data.title}
            {/* The scale has no room for a unit in words, so it goes here. */}
            {data.unit && /\p{L}{2,}/u.test(data.unit) && (
              <span className="chart-card__unit"> ({data.unit})</span>
            )}
          </figcaption>
        )}
        <div aria-label="Chart view" className="chart-card__views" role="group">
          {(["line", "bar", "table"] as const).map((option) => (
            <button
              aria-pressed={view === option}
              className="chart-card__view"
              key={option}
              onClick={() => {
                setView(option);
                setActive(null);
              }}
              type="button"
            >
              {option === "line" ? "Line" : option === "bar" ? "Bars" : "Table"}
            </button>
          ))}
        </div>
      </div>

      {data.series.length > 1 && view !== "table" && (
        <div aria-label="Series" className="chart-card__legend" role="group">
          {data.series.map((series, index) => (
            <button
              aria-pressed={!hidden.has(index)}
              className="chart-card__key"
              key={series.name}
              onClick={() => toggleSeries(index)}
              title={hidden.has(index) ? "Show" : "Hide"}
              type="button"
            >
              <span
                aria-hidden="true"
                className={`chart-card__swatch chart-card__swatch--${view}`}
                style={{ background: SERIES_COLOURS[index] }}
              />
              {series.name}
            </button>
          ))}
        </div>
      )}

      {view === "table" ? (
        <div className="chart-card__table-wrap">
          <table className="chart-card__table">
            <thead>
              <tr>
                <th scope="col">
                  <span className="sr-only">Label</span>
                </th>
                {data.series.map((series) => (
                  <th key={series.name} scope="col">
                    {series.name}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {data.labels.map((label, index) => (
                <tr key={`${label}-${index}`}>
                  <th scope="row">{label}</th>
                  {data.series.map((series) => {
                    const value = series.values[index] ?? null;
                    return (
                      <td key={series.name}>
                        {value === null
                          ? "–"
                          : formatChartValue(value, data.unit)}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="chart-card__plot" ref={plotRef}>
          <svg
            aria-label={`${data.title ?? "Chart"}. Use the left and right arrow keys to read each point.`}
            className="chart-card__svg"
            height={PLOT_HEIGHT}
            onBlur={() => setActive(null)}
            onKeyDown={followKey}
            onPointerLeave={() => setActive(null)}
            onPointerMove={followPointer}
            onPointerDown={followPointer}
            role="application"
            tabIndex={0}
            viewBox={`0 0 ${width} ${PLOT_HEIGHT}`}
            width={width}
          >
            {ticks.map((tick) => (
              <g key={tick}>
                <line
                  className="chart-card__grid"
                  x1={MARGIN.left}
                  x2={width - MARGIN.right}
                  y1={y(tick)}
                  y2={y(tick)}
                />
                <text
                  className="chart-card__tick"
                  dominantBaseline="middle"
                  textAnchor="end"
                  x={MARGIN.left - 8}
                  y={y(tick)}
                >
                  {formatChartValue(tick, data.unit, true)}
                </text>
              </g>
            ))}
            {data.labels.map((label, index) =>
              (last - index) % stride === 0 ? (
                <text
                  className="chart-card__tick"
                  key={`${label}-${index}`}
                  textAnchor={
                    view === "bar"
                      ? "middle"
                      : index === last
                        ? "end"
                        : index === 0
                          ? "start"
                          : "middle"
                  }
                  x={x(index)}
                  y={PLOT_HEIGHT - 8}
                >
                  {label.length > labelRoom
                    ? `${label.slice(0, labelRoom - 1)}…`
                    : label}
                </text>
              ) : null,
            )}

            {view === "bar"
              ? shown.map(({ index: seriesIndex, series }, position) =>
                  series.values.map((value, index) =>
                    value === null || value === 0 ? null : (
                      <path
                        className="chart-card__bar"
                        d={columnPath(
                          x(index) -
                            (shown.length * (columnWidth + 2) - 2) / 2 +
                            position * (columnWidth + 2),
                          columnWidth,
                          zeroLine,
                          y(value),
                        )}
                        data-dimmed={
                          active !== null && active !== index
                            ? "true"
                            : undefined
                        }
                        fill={SERIES_COLOURS[seriesIndex]}
                        key={`${seriesIndex}-${index}`}
                      />
                    ),
                  ),
                )
              : shown.map(({ index: seriesIndex, series }) => (
                  <g key={series.name}>
                    {shown.length === 1 &&
                      series.values.every((value) => value !== null) && (
                        <path
                          className="chart-card__wash"
                          d={`${linePath(series.values, x, y)}L${x(last)} ${y(low)}L${x(0)} ${y(low)}Z`}
                          fill={SERIES_COLOURS[seriesIndex]}
                        />
                      )}
                    <path
                      className="chart-card__line"
                      d={linePath(series.values, x, y)}
                      stroke={SERIES_COLOURS[seriesIndex]}
                    />
                  </g>
                ))}

            {view === "bar" &&
              shown.length === 1 &&
              data.labels.length <= 8 &&
              shown[0]?.series.values.map((value, index) =>
                value === null ? null : (
                  <text
                    className="chart-card__value"
                    key={index}
                    textAnchor="middle"
                    x={x(index)}
                    y={value < 0 ? y(value) + 14 : y(value) - 6}
                  >
                    {formatChartValue(value, data.unit, true)}
                  </text>
                ),
              )}

            {active !== null && view === "line" && (
              <line
                className="chart-card__crosshair"
                x1={x(active)}
                x2={x(active)}
                y1={MARGIN.top}
                y2={PLOT_HEIGHT - MARGIN.bottom}
              />
            )}
            {view === "line" &&
              shown.map(({ index: seriesIndex, series }) => {
                const at = active ?? last;
                const value = series.values[at] ?? null;
                return value === null ? null : (
                  <circle
                    className="chart-card__dot"
                    cx={x(at)}
                    cy={y(value)}
                    fill={SERIES_COLOURS[seriesIndex]}
                    key={series.name}
                    r={4.5}
                  />
                );
              })}
          </svg>
          {active !== null && (
            <div
              className="chart-card__tooltip"
              data-side={x(active) > width / 2 ? "left" : "right"}
              style={{ left: x(active) }}
            >
              <span className="chart-card__tooltip-label">
                {data.labels[active]}
              </span>
              {shown.map(({ index: seriesIndex, series }) => {
                const value = series.values[active] ?? null;
                return (
                  <span className="chart-card__tooltip-row" key={series.name}>
                    <span
                      aria-hidden="true"
                      className="chart-card__swatch chart-card__swatch--line"
                      style={{ background: SERIES_COLOURS[seriesIndex] }}
                    />
                    <strong>
                      {value === null
                        ? "No figure"
                        : formatChartValue(value, data.unit)}
                    </strong>
                    {data.series.length > 1 && <span>{series.name}</span>}
                  </span>
                );
              })}
            </div>
          )}
          <span aria-live="polite" className="sr-only">
            {active === null ? "" : describe(active)}
          </span>
        </div>
      )}
      {data.note && <p className="chart-card__note">{data.note}</p>}
    </figure>
  );
}
