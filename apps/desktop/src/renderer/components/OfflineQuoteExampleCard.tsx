import { useId, useState } from "react";

interface OfflineQuoteExampleCardProps {
  readonly onConnectAi?: () => void;
  readonly onDismiss?: () => void;
  readonly onUseOwnFiles?: () => void;
}

interface QuoteFixture {
  readonly id: "harlow" | "northgate" | "carter";
  readonly supplier: string;
  /** Exact quoted price in integer pennies. */
  readonly quotedPence: number;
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
    quotedPence: 1_840_000,
    supplier: "Harlow & Sons",
  },
  {
    assumptionLabel: "Electrics and plastering (estimate)",
    defaultAllowance: "4400",
    editable: true,
    id: "northgate",
    quotedPence: 1_690_000,
    supplier: "Northgate Builders",
  },
  {
    assumptionLabel: "Complete scope in this example",
    defaultAllowance: "0",
    editable: false,
    id: "carter",
    quotedPence: 2_210_000,
    supplier: "Carter Construction",
  },
];

type ParsedAllowance =
  | { readonly kind: "empty" }
  | { readonly kind: "invalid"; readonly message: string }
  | { readonly kind: "valid"; readonly pence: number };

const VALID_GBP_PATTERN = /^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.(\d{1,2}))?$/u;

export function parseAllowancePence(raw: string): ParsedAllowance {
  const cleaned = raw.trim().replace(/^£\s*/u, "");
  if (cleaned === "") return { kind: "empty" };
  if (cleaned.startsWith("-")) {
    return {
      kind: "invalid",
      message:
        "Enter zero or a positive amount (for example 1,850 or 1849.99).",
    };
  }
  const match = VALID_GBP_PATTERN.exec(cleaned);
  if (!match) {
    return {
      kind: "invalid",
      message:
        "Check the formatting — use whole pounds or pounds and pence (for example 1,850 or 1849.99).",
    };
  }
  const [wholePart, fracPart = ""] = cleaned.replaceAll(",", "").split(".");
  const pounds = Number(wholePart);
  const pence = Number(fracPart.padEnd(2, "0"));
  const totalPence = pounds * 100 + pence;
  if (!Number.isSafeInteger(totalPence) || totalPence < 0) {
    return {
      kind: "invalid",
      message: "Enter a realistic GBP allowance.",
    };
  }
  return { kind: "valid", pence: totalPence };
}

export function formatGbpPence(
  pence: number,
  options?: { readonly forcePence?: boolean },
): string {
  const negative = pence < 0;
  const abs = Math.abs(pence);
  const pounds = Math.floor(abs / 100);
  const rem = abs % 100;
  const showPence = options?.forcePence === true || rem !== 0;
  const whole = pounds.toLocaleString("en-GB");
  const frac = showPence ? `.${String(rem).padStart(2, "0")}` : "";
  return `${negative ? "-" : ""}£${whole}${frac}`;
}

export function OfflineQuoteExampleCard({
  onConnectAi,
  onDismiss,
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
    const parsed = fixture.editable
      ? parseAllowancePence(raw)
      : ({ kind: "valid", pence: 0 } as const);
    const adjustedPence =
      parsed.kind === "valid" ? fixture.quotedPence + parsed.pence : null;
    return { ...fixture, adjustedPence, parsed, raw };
  });

  const cheapestQuoted = [...rows].sort(
    (a, b) => a.quotedPence - b.quotedPence,
  )[0]!;
  const unresolvedCount = rows.filter(
    (row) => row.parsed.kind === "empty",
  ).length;
  const invalidCount = rows.filter(
    (row) => row.parsed.kind === "invalid",
  ).length;
  const rankingPaused = unresolvedCount > 0 || invalidCount > 0 || vatConflict;

  const sortedAdjusted = rankingPaused
    ? []
    : [...rows].sort((a, b) => a.adjustedPence! - b.adjustedPence!);
  const leader = sortedAdjusted[0];
  const runnerUp = sortedAdjusted[1];
  const isTie =
    leader !== undefined &&
    runnerUp !== undefined &&
    leader.adjustedPence === runnerUp.adjustedPence;
  const gapPence =
    leader !== undefined && runnerUp !== undefined
      ? runnerUp.adjustedPence! - leader.adjustedPence!
      : 0;
  const showMarginPence =
    gapPence % 100 !== 0 ||
    (leader?.adjustedPence ?? 0) % 100 !== 0 ||
    (runnerUp?.adjustedPence ?? 0) % 100 !== 0;

  return (
    <section
      aria-labelledby={headingId}
      className="state-card offline-quote-example"
      data-testid="offline-quote-example"
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "0.75rem",
        maxWidth: "60rem",
        padding: "1rem 1.15rem",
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
            : invalidCount > 0
              ? "Check allowance formatting · ranking paused"
              : unresolvedCount > 0
                ? `Unresolved scope (${unresolvedCount}) · ranking paused`
                : "Review two estimates before deciding"}
        </span>
      </div>

      <div>
        <h2 id={headingId} style={{ fontSize: "1.2rem", margin: 0 }}>
          Compare three quotes
        </h2>
        <p
          className="muted"
          style={{ fontSize: "0.9rem", margin: "0.2rem 0 0" }}
        >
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
          padding: "0.65rem 0.85rem",
        }}
      >
        <strong>Cheapest quoted:</strong> {cheapestQuoted.supplier} (
        {formatGbpPence(cheapestQuoted.quotedPence)}) ·{" "}
        {rankingPaused ? (
          <span>
            <strong>Adjusted ranking paused:</strong>{" "}
            {vatConflict
              ? "confirm whether all quotes share the same VAT basis before comparing."
              : invalidCount > 0
                ? "fix the highlighted allowance format before comparing."
                : "fill in the unresolved allowance above (never assumed to be £0)."}
          </span>
        ) : isTie ? (
          <span>
            <strong>Tie on adjusted total:</strong> {leader!.supplier} and{" "}
            {runnerUp!.supplier} at{" "}
            {formatGbpPence(leader!.adjustedPence!, {
              forcePence: showMarginPence,
            })}
            .
          </span>
        ) : (
          <span>
            <strong>Cheapest adjusted:</strong> {leader!.supplier} by{" "}
            {formatGbpPence(gapPence, { forcePence: showMarginPence })} (
            {formatGbpPence(leader!.adjustedPence!, {
              forcePence: showMarginPence,
            })}{" "}
            vs{" "}
            {formatGbpPence(runnerUp!.adjustedPence!, {
              forcePence: showMarginPence,
            })}
            ).
          </span>
        )}
      </div>

      <div
        style={{
          display: "grid",
          gap: "0.65rem",
          gridTemplateColumns: "repeat(auto-fit, minmax(210px, 1fr))",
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
              gap: "0.45rem",
              padding: "0.75rem",
            }}
          >
            <div
              style={{
                alignItems: "flex-start",
                display: "flex",
                flexDirection: "column",
                gap: "0.3rem",
              }}
            >
              <strong>{row.supplier}</strong>
              {row.parsed.kind === "empty" ? (
                <span className="pill pill--warning">Unresolved scope</span>
              ) : row.parsed.kind === "invalid" ? (
                <span className="pill pill--warning">Check amount</span>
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
                {formatGbpPence(row.quotedPence)}
              </span>
            </div>

            <label
              style={{
                display: "flex",
                flexDirection: "column",
                gap: "0.25rem",
              }}
            >
              <span className="muted" style={{ fontSize: "0.82rem" }}>
                Inferred allowance: {row.assumptionLabel}
              </span>
              {row.editable ? (
                <>
                  <input
                    aria-invalid={row.parsed.kind === "invalid"}
                    aria-label={`${row.supplier} inferred allowance in GBP`}
                    className="text-input"
                    data-testid={`quote-allowance-${row.id}`}
                    inputMode="decimal"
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
                  {row.parsed.kind === "invalid" && (
                    <span
                      data-testid={`quote-error-${row.id}`}
                      role="alert"
                      style={{
                        color: "var(--teyrin-danger)",
                        fontSize: "0.8rem",
                      }}
                    >
                      {row.parsed.message}
                    </span>
                  )}
                </>
              ) : (
                <span data-testid={`quote-allowance-${row.id}`}>£0</span>
              )}
            </label>

            <div
              style={{
                borderTop: "1px solid var(--teyrin-border)",
                display: "flex",
                justifyContent: "space-between",
                marginTop: "auto",
                paddingTop: "0.4rem",
                gap: "0.5rem",
              }}
            >
              <strong>Adjusted total</strong>
              <strong data-testid={`quote-adjusted-${row.id}`}>
                {row.adjustedPence === null
                  ? "Unresolved"
                  : formatGbpPence(row.adjustedPence)}
              </strong>
            </div>
          </article>
        ))}
      </div>

      <div
        style={{
          alignItems: "center",
          display: "flex",
          flexWrap: "wrap",
          gap: "0.75rem",
          justifyContent: "space-between",
        }}
      >
        <label
          style={{
            alignItems: "center",
            display: "flex",
            gap: "0.5rem",
            fontSize: "0.88rem",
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
          style={{ display: "flex", flexWrap: "wrap", gap: "0.5rem" }}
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
          {onDismiss && (
            <button
              className="text-button"
              data-testid="offline-example-close"
              onClick={onDismiss}
              type="button"
            >
              Close example
            </button>
          )}
        </div>
      </div>
    </section>
  );
}
