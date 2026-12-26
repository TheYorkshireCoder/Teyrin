import { useId, useState } from "react";

interface OfflineQuoteExampleCardProps {
  readonly onConnectAi?: () => void;
  readonly onUseOwnFiles?: () => void;
}

interface QuoteFixture {
  readonly id: "harlow" | "northgate" | "carter";
  readonly supplier: string;
  readonly quoted: number;
  readonly assumptionLabel: string;
  readonly defaultAllowance: string;
  readonly editable: boolean;
}

const QUOTE_FIXTURES: readonly QuoteFixture[] = [
  {
    assumptionLabel: "Skip hire (estimate)",
    defaultAllowance: "350",
    editable: true,
    id: "harlow",
    quoted: 18_400,
    supplier: "Harlow & Sons",
  },
  {
    assumptionLabel: "Electrics and plastering (estimate)",
    defaultAllowance: "4400",
    editable: true,
    id: "northgate",
    quoted: 16_900,
    supplier: "Northgate Builders",
  },
  {
    assumptionLabel: "Complete scope in this example",
    defaultAllowance: "0",
    editable: false,
    id: "carter",
    quoted: 22_100,
    supplier: "Carter Construction",
  },
];

function formatGbp(value: number): string {
  return `£${Math.round(value).toLocaleString("en-GB")}`;
}

function parseAllowance(raw: string): number | null {
  const trimmed = raw.trim().replace(/[£,\s]/gu, "");
  if (trimmed === "") return null;
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num < 0) return null;
  return num;
}

export function OfflineQuoteExampleCard({
  onConnectAi,
  onUseOwnFiles,
}: OfflineQuoteExampleCardProps) {
  const headingId = useId();
  const [allowances, setAllowances] = useState<
    Readonly<Record<string, string>>
  >({
    carter: "0",
    harlow: "350",
    northgate: "4400",
  });
  const [vatConflict, setVatConflict] = useState(false);

  const rows = QUOTE_FIXTURES.map((fixture) => {
    const raw = allowances[fixture.id] ?? fixture.defaultAllowance;
    const allowance = parseAllowance(raw);
    const adjusted = allowance === null ? null : fixture.quoted + allowance;
    return { ...fixture, adjusted, allowance, raw };
  });

  const cheapestQuoted = [...rows].sort((a, b) => a.quoted - b.quoted)[0]!;
  const unresolvedCount = rows.filter((row) => row.adjusted === null).length;
  const rankingPaused = unresolvedCount > 0 || vatConflict;

  const sortedAdjusted = rankingPaused
    ? []
    : [...rows].sort((a, b) => a.adjusted! - b.adjusted!);
  const leader = sortedAdjusted[0];
  const runnerUp = sortedAdjusted[1];
  const isTie =
    leader !== undefined &&
    runnerUp !== undefined &&
    leader.adjusted === runnerUp.adjusted;
  const gap =
    leader !== undefined && runnerUp !== undefined
      ? runnerUp.adjusted! - leader.adjusted!
      : 0;

  return (
    <section
      aria-labelledby={headingId}
      className="state-card offline-quote-example"
      data-testid="offline-quote-example"
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "1rem",
        maxWidth: "56rem",
        width: "100%",
      }}
    >
      <div
        style={{
          alignItems: "center",
          display: "flex",
          flexWrap: "wrap",
          gap: "0.5rem",
          justifyContent: "space-between",
        }}
      >
        <span className="pill" data-testid="offline-example-badge">
          Offline example · synthetic supplier quotes (no AI or internet used)
        </span>
        <span
          className="pill pill--warning"
          data-testid="offline-example-lead-banner"
        >
          {vatConflict
            ? "VAT basis conflict · ranking paused"
            : unresolvedCount > 0
              ? `Unresolved scope (${unresolvedCount}) · ranking paused`
              : "Review two estimates before deciding"}
        </span>
      </div>

      <div>
        <h2 id={headingId} style={{ margin: 0 }}>
          Compare three quotes
        </h2>
        <p className="muted" style={{ margin: "0.35rem 0 0" }}>
          Adjust or clear the inferred allowances below to see how assumptions
          change the true winner. Missing amounts are never treated as £0.
        </p>
      </div>

      <div
        className="offline-quote-example__summary"
        data-testid="offline-quote-verdict"
        role="status"
        style={{
          border: "1px solid var(--teyrin-border)",
          borderRadius: "10px",
          padding: "0.75rem 0.9rem",
        }}
      >
        <strong>Cheapest quoted:</strong> {cheapestQuoted.supplier} (
        {formatGbp(cheapestQuoted.quoted)}) ·{" "}
        {rankingPaused ? (
          <span>
            <strong>Adjusted ranking paused:</strong>{" "}
            {vatConflict
              ? "confirm whether all quotes share the same VAT basis before comparing."
              : "fill in the unresolved allowance above (never assumed to be £0)."}
          </span>
        ) : isTie ? (
          <span>
            <strong>Tie on adjusted total:</strong> {leader!.supplier} and{" "}
            {runnerUp!.supplier} at {formatGbp(leader!.adjusted!)}.
          </span>
        ) : (
          <span>
            <strong>Cheapest adjusted:</strong> {leader!.supplier} by{" "}
            {formatGbp(gap)} ({formatGbp(leader!.adjusted!)} vs{" "}
            {formatGbp(runnerUp!.adjusted!)}).
          </span>
        )}
      </div>

      <div
        style={{
          display: "grid",
          gap: "0.75rem",
          gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
        }}
      >
        {rows.map((row) => (
          <article
            data-supplier={row.id}
            key={row.id}
            style={{
              border: "1px solid var(--teyrin-border)",
              borderRadius: "12px",
              display: "flex",
              flexDirection: "column",
              gap: "0.5rem",
              padding: "0.85rem",
            }}
          >
            <div
              style={{
                alignItems: "center",
                display: "flex",
                flexWrap: "wrap",
                gap: "0.4rem",
                justifyContent: "space-between",
              }}
            >
              <strong>{row.supplier}</strong>
              {row.allowance === null ? (
                <span className="pill pill--warning">Unresolved scope</span>
              ) : row.editable ? (
                <span className="pill pill--warning">Assumption</span>
              ) : (
                <span className="pill">Confirmed scope</span>
              )}
            </div>

            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                gap: "0.5rem",
              }}
            >
              <span className="muted">Quoted price</span>
              <span data-testid={`quote-base-${row.id}`}>
                {formatGbp(row.quoted)}
              </span>
            </div>

            <label
              style={{
                display: "flex",
                flexDirection: "column",
                gap: "0.25rem",
              }}
            >
              <span className="muted" style={{ fontSize: "0.85rem" }}>
                Inferred allowance: {row.assumptionLabel}
              </span>
              {row.editable ? (
                <input
                  aria-label={`${row.supplier} inferred allowance in GBP`}
                  className="text-input"
                  data-testid={`quote-allowance-${row.id}`}
                  inputMode="numeric"
                  onChange={(event) =>
                    setAllowances((prev) => ({
                      ...prev,
                      [row.id]: event.target.value,
                    }))
                  }
                  placeholder="Unresolved"
                  type="text"
                  value={row.raw}
                />
              ) : (
                <span data-testid={`quote-allowance-${row.id}`}>£0</span>
              )}
            </label>

            <div
              style={{
                borderTop: "1px solid var(--teyrin-border)",
                display: "flex",
                justifyContent: "space-between",
                paddingTop: "0.45rem",
                gap: "0.5rem",
              }}
            >
              <strong>Adjusted total</strong>
              <strong data-testid={`quote-adjusted-${row.id}`}>
                {row.adjusted === null ? "Unresolved" : formatGbp(row.adjusted)}
              </strong>
            </div>
          </article>
        ))}
      </div>

      <label
        style={{
          alignItems: "center",
          display: "flex",
          gap: "0.5rem",
          fontSize: "0.9rem",
        }}
      >
        <input
          checked={vatConflict}
          onChange={(event) => setVatConflict(event.target.checked)}
          type="checkbox"
        />
        <span>Simulate conflicting VAT basis across quotes</span>
      </label>

      <div
        className="action-row"
        style={{ display: "flex", flexWrap: "wrap", gap: "0.6rem" }}
      >
        {onUseOwnFiles && (
          <button
            className="primary-button"
            onClick={onUseOwnFiles}
            type="button"
          >
            Use my own files
          </button>
        )}
        {onConnectAi && (
          <button
            className="secondary-button"
            onClick={onConnectAi}
            type="button"
          >
            Connect an AI
          </button>
        )}
      </div>
    </section>
  );
}
