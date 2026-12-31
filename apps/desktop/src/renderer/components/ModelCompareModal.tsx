import { useEffect, useMemo, useRef, useState } from "react";

import "../styles/wave-c-features.css";
import "../styles/workspace-views-polish.css";

import { Dialog, Icon } from "../components";
import { primaryModLabel } from "../utils/platform-shortcuts";
import type { InteractiveArtifactPayload } from "../markdown/artifact-extract";
import { MarkdownContent } from "../markdown/MarkdownContent";
import {
  errorMessage,
  formatUsd,
  parseModelOptionValue,
  type InputSensitivity,
  type ModelOption,
} from "../types/app";

type ChatRouteIdParam = NonNullable<
  Parameters<NonNullable<Window["teyrin"]>["chat"]["start"]>[0]["routeId"]
>;

export interface ModelCompareResult {
  readonly content: string;
  readonly latencyMs?: number;
  readonly costUsd?: number;
  readonly modelLabel?: string;
  readonly error?: string;
}

export interface ModelCompareRunInput {
  readonly prompt: string;
  readonly modelValue: string;
  readonly routeId: string;
  readonly modelId?: string;
  readonly signal: AbortSignal;
  readonly onDelta: (delta: string) => void;
}

export interface ModelComparePreferenceEvent {
  readonly winner: "a" | "b";
  readonly winnerModelValue: string;
  readonly loserModelValue: string;
  readonly prompt: string;
  readonly replyA: ModelCompareResult;
  readonly replyB: ModelCompareResult;
}

export interface ModelCompareModalProps {
  readonly open: boolean;
  readonly modelOptions: readonly ModelOption[];
  readonly initialPrompt?: string;
  readonly initialModelA?: string;
  readonly initialModelB?: string;
  readonly sensitivity?: InputSensitivity;
  readonly onClose: () => void;
  readonly onRunCompare?: (
    input: ModelCompareRunInput,
  ) => Promise<ModelCompareResult>;
  readonly onRecordPreference?: (
    event: ModelComparePreferenceEvent,
  ) => Promise<void> | void;
  readonly onOpenArtifact?: (artifact: InteractiveArtifactPayload) => void;
  readonly onOpenLink?: (url: string) => void;
}

interface ComparePaneState {
  readonly status: "idle" | "running" | "done" | "error";
  readonly content: string;
  readonly latencyMs?: number;
  readonly costUsd?: number;
  readonly modelLabel?: string;
  readonly error?: string;
}

const INITIAL_PANE: ComparePaneState = {
  status: "idle",
  content: "",
};

const COMPARE_WINS_STORAGE_KEY = "teyrin.modelCompare.wins";

function readStoredWins(): Record<string, number> {
  try {
    const raw = window.localStorage?.getItem(COMPARE_WINS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function recordStoredWin(modelValue: string): Record<string, number> {
  const current = readStoredWins();
  const next = {
    ...current,
    [modelValue]: (current[modelValue] ?? 0) + 1,
  };
  try {
    window.localStorage?.setItem(
      COMPARE_WINS_STORAGE_KEY,
      JSON.stringify(next),
    );
  } catch {
    // Ignore storage quota / privacy mode errors.
  }
  return next;
}

function formatLatency(ms: number | undefined): string | undefined {
  if (ms === undefined || !Number.isFinite(ms)) return undefined;
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${Math.round(ms)}ms`;
}

function getConcreteModelOptions(
  modelOptions: readonly ModelOption[],
): readonly ModelOption[] {
  const seen = new Set<string>();
  const concrete: ModelOption[] = [];
  for (const option of modelOptions) {
    if (
      !option.value ||
      option.value === "auto" ||
      option.value.startsWith("auto:") ||
      option.routeId === "auto" ||
      option.routeId.startsWith("auto:")
    ) {
      continue;
    }
    if (seen.has(option.value)) continue;
    seen.add(option.value);
    concrete.push(option);
  }
  return concrete;
}

function formatResolvedRoute(option: ModelOption | undefined): string {
  if (!option) return "Not selected";
  const provider = option.provider.trim();
  const label = option.label.trim();
  if (!provider || provider.toLowerCase() === label.toLowerCase()) {
    return label || provider || option.value;
  }
  return `${provider} · ${label}`;
}

function pickDistinctDefaultModels(
  concreteModels: readonly ModelOption[],
  initialModelA?: string,
  initialModelB?: string,
): { readonly a: string; readonly b: string } {
  if (concreteModels.length === 0) return { a: "", b: "" };
  const validValues = new Set(concreteModels.map((opt) => opt.value));
  const first =
    (initialModelA && validValues.has(initialModelA)
      ? initialModelA
      : concreteModels[0]?.value) ?? "";
  if (concreteModels.length < 2) {
    return { a: first, b: "" };
  }
  const firstOption = concreteModels.find((opt) => opt.value === first);
  const second =
    (initialModelB && validValues.has(initialModelB) && initialModelB !== first
      ? initialModelB
      : (concreteModels.find(
          (opt) =>
            opt.value !== first &&
            (!firstOption || opt.provider !== firstOption.provider),
        )?.value ??
        concreteModels.find((opt) => opt.value !== first)?.value)) ?? "";
  return { a: first, b: second };
}

async function runViaDesktopChatBridge(
  input: ModelCompareRunInput,
  sensitivity: InputSensitivity,
): Promise<ModelCompareResult> {
  const chatApi = window.teyrin?.chat;
  if (!chatApi) {
    throw new Error(
      "Model comparison requires the Teyrin desktop runtime or a custom compare runner.",
    );
  }

  const startedAt = performance.now();
  let accumulated = "";
  let costUsd: number | undefined;
  let modelLabel: string | undefined;

  return new Promise<ModelCompareResult>((resolve, reject) => {
    let settled = false;
    let control: ChatStreamControlV1 | undefined;

    const finish = (
      outcome:
        | { readonly ok: true; readonly result: ModelCompareResult }
        | { readonly ok: false; readonly err: Error },
    ) => {
      if (settled) return;
      settled = true;
      input.signal.removeEventListener("abort", handleAbort);
      control?.dispose();
      if (outcome.ok) resolve(outcome.result);
      else reject(outcome.err);
    };

    const handleAbort = () => {
      void control?.stop().catch(() => false);
      finish({
        ok: true,
        result: {
          content: accumulated,
          latencyMs: Math.round(performance.now() - startedAt),
          ...(costUsd !== undefined ? { costUsd } : {}),
          ...(modelLabel ? { modelLabel } : {}),
          error: "Stopped before finishing.",
        },
      });
    };

    if (input.signal.aborted) {
      handleAbort();
      return;
    }
    input.signal.addEventListener("abort", handleAbort);

    void chatApi
      .start(
        {
          intent: "chat",
          // Two runs of one question are a test, not chats to keep.
          privacyMode: "incognito",
          prompt: input.prompt,
          routeId: (input.routeId || "auto") as ChatRouteIdParam,
          ...(input.modelId ? { modelId: input.modelId } : {}),
          ...(sensitivity === "auto" ? {} : { sensitivity }),
        },
        (raw) => {
          if (settled || !raw || typeof raw !== "object") return;
          const payload = raw as {
            readonly error?: string;
            readonly chatEvent?: {
              readonly content?: string;
              readonly route?: {
                readonly displayName?: string;
                readonly model?: string;
              };
              readonly type?: string;
              readonly usage?: {
                readonly costUsd?: number;
                readonly model?: string;
              };
            };
          };
          if (typeof payload.error === "string") {
            finish({
              ok: true,
              result: {
                content: accumulated,
                latencyMs: Math.round(performance.now() - startedAt),
                ...(costUsd !== undefined ? { costUsd } : {}),
                ...(modelLabel ? { modelLabel } : {}),
                error: payload.error,
              },
            });
            return;
          }
          const ev = payload.chatEvent;
          if (!ev) return;
          if (ev.type === "chat.routed") {
            modelLabel = ev.route?.model ?? ev.route?.displayName ?? modelLabel;
          } else if (
            ev.type === "chat.delta" &&
            typeof ev.content === "string"
          ) {
            accumulated += ev.content;
            input.onDelta(ev.content);
          } else if (ev.type === "chat.response_reset") {
            accumulated = "";
          } else if (ev.type === "chat.completed") {
            if (typeof ev.usage?.costUsd === "number") {
              costUsd = ev.usage.costUsd;
            }
            if (ev.usage?.model) {
              modelLabel = ev.usage.model;
            }
            finish({
              ok: true,
              result: {
                content: accumulated,
                latencyMs: Math.round(performance.now() - startedAt),
                ...(costUsd !== undefined ? { costUsd } : {}),
                ...(modelLabel ? { modelLabel } : {}),
              },
            });
          }
        },
      )
      .then((ctrl) => {
        control = ctrl;
        if (settled) {
          ctrl.dispose();
        }
      })
      .catch((error: unknown) => {
        finish({
          ok: false,
          err:
            error instanceof Error
              ? error
              : new Error(errorMessage(error, "Could not start model run.")),
        });
      });
  });
}

function GroupedModelSelect({
  ariaLabel,
  disabled,
  emptyLabel,
  modelOptions,
  onChange,
  value,
}: {
  readonly ariaLabel: string;
  readonly disabled: boolean;
  readonly emptyLabel: string;
  readonly modelOptions: readonly ModelOption[];
  readonly onChange: (value: string) => void;
  readonly value: string;
}) {
  const grouped = useMemo(() => {
    const ungrouped: ModelOption[] = [];
    const groups: {
      readonly label: string;
      readonly items: ModelOption[];
    }[] = [];
    const byLabel = new Map<string, ModelOption[]>();
    for (const option of modelOptions) {
      if (!option.group) {
        ungrouped.push(option);
      } else {
        let bucket = byLabel.get(option.group);
        if (!bucket) {
          bucket = [];
          byLabel.set(option.group, bucket);
          groups.push({ label: option.group, items: bucket });
        }
        bucket.push(option);
      }
    }
    return { ungrouped, groups };
  }, [modelOptions]);

  const hasMatchingValue = modelOptions.some((opt) => opt.value === value);

  return (
    <select
      aria-label={ariaLabel}
      className="composer-select compare-modal__select"
      disabled={disabled || modelOptions.length === 0}
      onChange={(event) => onChange(event.target.value)}
      value={hasMatchingValue ? value : ""}
    >
      {!hasMatchingValue && (
        <option disabled value="">
          {emptyLabel}
        </option>
      )}
      {grouped.ungrouped.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
      {grouped.groups.map((group) => (
        <optgroup key={group.label} label={group.label}>
          {group.items.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </optgroup>
      ))}
    </select>
  );
}

export function ModelCompareModal({
  open,
  modelOptions,
  initialPrompt = "",
  initialModelA,
  initialModelB,
  sensitivity = "auto",
  onClose,
  onRunCompare,
  onRecordPreference,
  onOpenArtifact,
  onOpenLink,
}: ModelCompareModalProps) {
  const concreteModels = useMemo(
    () => getConcreteModelOptions(modelOptions),
    [modelOptions],
  );
  const defaults = useMemo(
    () =>
      pickDistinctDefaultModels(concreteModels, initialModelA, initialModelB),
    [concreteModels, initialModelA, initialModelB],
  );
  const [modelA, setModelA] = useState(defaults.a);
  const [modelB, setModelB] = useState(defaults.b);
  const userChosenARef = useRef(false);
  const userChosenBRef = useRef(false);
  const [prompt, setPrompt] = useState(initialPrompt);
  const [paneA, setPaneA] = useState<ComparePaneState>(INITIAL_PANE);
  const [paneB, setPaneB] = useState<ComparePaneState>(INITIAL_PANE);
  const [preferred, setPreferred] = useState<"a" | "b" | null>(null);
  const [preferenceNote, setPreferenceNote] = useState<string | null>(null);
  const [copiedSide, setCopiedSide] = useState<"a" | "b" | null>(null);
  const [winsByModel, setWinsByModel] = useState<Record<string, number>>(() =>
    readStoredWins(),
  );
  const abortRef = useRef<AbortController | null>(null);

  // When model discovery completes or updates, populate two distinct concrete
  // models while preserving any valid choice the owner has already made (F6/U3).
  useEffect(() => {
    const validConcrete = new Set(concreteModels.map((opt) => opt.value));
    const currentAValid = Boolean(modelA) && validConcrete.has(modelA);
    const currentBValid = Boolean(modelB) && validConcrete.has(modelB);

    let nextA = modelA;
    if (!userChosenARef.current || !currentAValid) {
      nextA = defaults.a;
    }

    let nextB = modelB;
    if (
      !userChosenBRef.current ||
      !currentBValid ||
      (concreteModels.length < 2 && nextB === nextA)
    ) {
      if (defaults.b && defaults.b !== nextA && validConcrete.has(defaults.b)) {
        nextB = defaults.b;
      } else {
        const nextAOpt = concreteModels.find((opt) => opt.value === nextA);
        nextB =
          concreteModels.find(
            (opt) =>
              opt.value !== nextA &&
              (!nextAOpt || opt.provider !== nextAOpt.provider),
          )?.value ??
          concreteModels.find((opt) => opt.value !== nextA)?.value ??
          "";
      }
    }

    if (nextA !== modelA) setModelA(nextA);
    if (nextB !== modelB) setModelB(nextB);
  }, [concreteModels, defaults.a, defaults.b, modelA, modelB]);

  useEffect(() => {
    if (!open) return;
    if (initialPrompt.trim() && !prompt.trim()) {
      setPrompt(initialPrompt);
    }
  }, [open, initialPrompt, prompt]);

  useEffect(() => {
    if (!open) {
      abortRef.current?.abort();
      abortRef.current = null;
    }
  }, [open]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  if (!open) return null;

  const isRunning = paneA.status === "running" || paneB.status === "running";
  const resolvedOptionA = concreteModels.find((opt) => opt.value === modelA);
  const resolvedOptionB = concreteModels.find((opt) => opt.value === modelB);
  const hasEnoughModels = concreteModels.length >= 2;
  const hasSameSelection =
    hasEnoughModels &&
    Boolean(resolvedOptionA && resolvedOptionB) &&
    resolvedOptionA!.value === resolvedOptionB!.value;
  const hasDistinctConcreteSelection = Boolean(
    hasEnoughModels &&
    resolvedOptionA &&
    resolvedOptionB &&
    resolvedOptionA.value !== resolvedOptionB.value,
  );
  const canCompare =
    !isRunning && Boolean(prompt.trim()) && hasDistinctConcreteSelection;
  const labelFor = (val: string) =>
    formatResolvedRoute(concreteModels.find((opt) => opt.value === val));

  function handleSelectModelA(nextValue: string) {
    userChosenARef.current = true;
    setModelA(nextValue);
  }

  function handleSelectModelB(nextValue: string) {
    userChosenBRef.current = true;
    setModelB(nextValue);
  }

  async function runSingleSide(
    side: "a" | "b",
    modelValue: string,
    trimmedPrompt: string,
    signal: AbortSignal,
  ) {
    const setPane = side === "a" ? setPaneA : setPaneB;
    const { routeId, modelId } = parseModelOptionValue(modelValue);
    const startedAt = performance.now();
    setPane({ status: "running", content: "" });

    try {
      const runner = onRunCompare
        ? onRunCompare
        : (input: ModelCompareRunInput) =>
            runViaDesktopChatBridge(input, sensitivity);
      const result = await runner({
        prompt: trimmedPrompt,
        modelValue,
        routeId,
        modelId,
        signal,
        onDelta: (delta) => {
          setPane((prev) => ({
            ...prev,
            status: "running",
            content: prev.content + delta,
          }));
        },
      });
      const elapsed =
        result.latencyMs ?? Math.round(performance.now() - startedAt);
      setPane({
        status: result.error ? "error" : "done",
        content: result.content,
        latencyMs: elapsed,
        ...(result.costUsd !== undefined ? { costUsd: result.costUsd } : {}),
        ...(result.modelLabel ? { modelLabel: result.modelLabel } : {}),
        ...(result.error ? { error: result.error } : {}),
      });
    } catch (error) {
      const elapsed = Math.round(performance.now() - startedAt);
      setPane((prev) => ({
        ...prev,
        status: "error",
        latencyMs: elapsed,
        error: errorMessage(error, "Model run failed."),
      }));
    }
  }

  async function handleRunBoth() {
    const trimmed = prompt.trim();
    if (!trimmed || isRunning || !hasDistinctConcreteSelection) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setPreferred(null);
    setPreferenceNote(null);

    await Promise.all([
      runSingleSide("a", modelA, trimmed, controller.signal),
      runSingleSide("b", modelB, trimmed, controller.signal),
    ]);
  }

  function handleStopBoth() {
    abortRef.current?.abort();
    abortRef.current = null;
  }

  async function handlePrefer(winner: "a" | "b") {
    const winnerValue = winner === "a" ? modelA : modelB;
    const loserValue = winner === "a" ? modelB : modelA;
    setPreferred(winner);
    const updatedWins = recordStoredWin(winnerValue);
    setWinsByModel(updatedWins);
    setPreferenceNote(
      `Recorded win for ${labelFor(winnerValue)} (${updatedWins[winnerValue] ?? 1} total)`,
    );
    if (onRecordPreference) {
      await onRecordPreference({
        winner,
        winnerModelValue: winnerValue,
        loserModelValue: loserValue,
        prompt: prompt.trim(),
        replyA: {
          content: paneA.content,
          latencyMs: paneA.latencyMs,
          costUsd: paneA.costUsd,
          modelLabel: paneA.modelLabel,
          error: paneA.error,
        },
        replyB: {
          content: paneB.content,
          latencyMs: paneB.latencyMs,
          costUsd: paneB.costUsd,
          modelLabel: paneB.modelLabel,
          error: paneB.error,
        },
      });
    }
  }

  function handleCopyReply(side: "a" | "b", content: string) {
    if (!content) return;
    if (typeof navigator !== "undefined" && navigator.clipboard) {
      void navigator.clipboard.writeText(content);
    }
    setCopiedSide(side);
    globalThis.setTimeout(() => setCopiedSide(null), 1500);
  }

  const canPrefer =
    !isRunning &&
    (paneA.content.trim().length > 0 || paneB.content.trim().length > 0);

  const renderPane = (
    side: "a" | "b",
    title: string,
    selectedValue: string,
    pane: ComparePaneState,
  ) => {
    const isWinner = preferred === side;
    const latencyLabel = formatLatency(pane.latencyMs);
    const winsCount = winsByModel[selectedValue] ?? 0;

    return (
      <section
        aria-label={`${title} response`}
        className={
          isWinner ? "compare-pane compare-pane--winner" : "compare-pane"
        }
      >
        <header className="compare-pane__head">
          <div className="compare-pane__identity">
            <span className={isWinner ? "pill pill--success" : "pill"}>
              {title}
            </span>
            <strong className="compare-pane__model">
              {labelFor(selectedValue)}
            </strong>
          </div>
          <div className="compare-pane__badges">
            {pane.status === "running" && (
              <span className="pill pill--accent">Streaming…</span>
            )}
            {latencyLabel && <span className="pill">{latencyLabel}</span>}
            {pane.costUsd !== undefined && pane.costUsd > 0 && (
              <span className="pill">{formatUsd(pane.costUsd)}</span>
            )}
            {winsCount > 0 && (
              <span className="pill" title="Recorded preference wins">
                {winsCount} win{winsCount === 1 ? "" : "s"}
              </span>
            )}
          </div>
        </header>

        <div className="compare-pane__body">
          {pane.error && (
            <div className="msg__error" role="alert">
              <span>{pane.error}</span>
            </div>
          )}
          {pane.content ? (
            <MarkdownContent
              content={pane.content}
              onOpenArtifact={onOpenArtifact}
              onOpenLink={onOpenLink}
              streaming={pane.status === "running"}
            />
          ) : pane.status === "running" ? (
            <p className="muted">Waiting for first token…</p>
          ) : (
            <p className="muted">
              Run a prompt to compare this model&apos;s response side-by-side.
            </p>
          )}
        </div>

        <footer className="compare-pane__footer">
          <button
            className="text-button"
            disabled={!pane.content}
            onClick={() => handleCopyReply(side, pane.content)}
            type="button"
          >
            <Icon name={copiedSide === side ? "check" : "copy"} />
            <span>{copiedSide === side ? "Copied" : "Copy"}</span>
          </button>
          <button
            aria-pressed={isWinner}
            className={isWinner ? "primary-button" : "secondary-button"}
            disabled={!canPrefer}
            onClick={() => void handlePrefer(side)}
            type="button"
          >
            <Icon name="check" />
            <span>{isWinner ? `Preferred ${title}` : `Prefer ${title}`}</span>
          </button>
        </footer>
      </section>
    );
  };

  return (
    <Dialog
      ariaLabel="Compare two models side-by-side"
      className="compare-modal"
      onClose={onClose}
    >
      <header className="compare-modal__header">
        <div>
          <h2 className="compare-modal__title">Compare models</h2>
          <p className="compare-modal__subtitle">
            Run the same prompt against two models side-by-side and record your
            preference.
          </p>
        </div>
        <button
          aria-label="Close model comparison"
          className="icon-button"
          onClick={onClose}
          type="button"
        >
          <Icon name="close" />
        </button>
      </header>

      <div className="compare-modal__controls">
        <div className="compare-modal__pickers">
          <label className="compare-modal__picker">
            <span>Model A</span>
            <GroupedModelSelect
              ariaLabel="Model A"
              disabled={isRunning}
              emptyLabel="No eligible models available"
              modelOptions={concreteModels}
              onChange={handleSelectModelA}
              value={modelA}
            />
          </label>
          <span aria-hidden="true" className="compare-modal__vs">
            vs
          </span>
          <label className="compare-modal__picker">
            <span>Model B</span>
            <GroupedModelSelect
              ariaLabel="Model B"
              disabled={isRunning || !hasEnoughModels}
              emptyLabel={
                concreteModels.length === 1
                  ? "Add another model in Models & Keys"
                  : "No eligible models available"
              }
              modelOptions={concreteModels}
              onChange={handleSelectModelB}
              value={modelB}
            />
          </label>
        </div>

        <div
          aria-label="Resolved model routes"
          className="compare-modal__routes"
        >
          <span className="compare-modal__route-item">
            <span>Model A:</span>
            <strong className="compare-modal__route-value">
              {formatResolvedRoute(resolvedOptionA)}
            </strong>
          </span>
          <span aria-hidden="true" className="compare-modal__route-sep">
            vs
          </span>
          <span className="compare-modal__route-item">
            <span>Model B:</span>
            <strong className="compare-modal__route-value">
              {formatResolvedRoute(resolvedOptionB)}
            </strong>
          </span>
        </div>

        {!hasEnoughModels && (
          <div className="compare-modal__notice" role="status">
            <Icon name="warning" />
            <span>
              {concreteModels.length === 0
                ? "No eligible models are ready to compare yet. Add an API key, enable a local Ollama model, or connect a subscription CLI in Settings → Models & Keys to unlock comparison."
                : `Only 1 eligible model (${formatResolvedRoute(concreteModels[0])}) is available. Add or enable at least one more model in Settings → Models & Keys to compare two models side-by-side.`}
            </span>
          </div>
        )}

        {hasSameSelection && (
          <div className="compare-modal__notice" role="status">
            <Icon name="warning" />
            <span>
              Both selectors point to the same model. Choose two different
              models to compare side-by-side.
            </span>
          </div>
        )}

        <div className="compare-modal__prompt-row">
          <textarea
            aria-label="Comparison prompt"
            className="compare-modal__prompt"
            data-autofocus
            disabled={isRunning}
            onChange={(event) => setPrompt(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                void handleRunBoth();
              }
            }}
            placeholder={`Enter a prompt to test both models… (${primaryModLabel()}+Enter to run)`}
            rows={2}
            value={prompt}
          />
          {isRunning ? (
            <button
              className="secondary-button danger-button"
              onClick={handleStopBoth}
              type="button"
            >
              <Icon name="stop" />
              <span>Stop both</span>
            </button>
          ) : (
            <button
              className="primary-button"
              disabled={!canCompare}
              onClick={() => void handleRunBoth()}
              type="button"
            >
              <Icon name="play" />
              <span>Compare</span>
            </button>
          )}
        </div>

        {preferenceNote && (
          <div className="compare-modal__status" role="status">
            <Icon name="check" />
            <span>{preferenceNote}</span>
          </div>
        )}
      </div>

      <div className="compare-grid">
        {renderPane("a", "Model A", modelA, paneA)}
        {renderPane("b", "Model B", modelB, paneB)}
      </div>
    </Dialog>
  );
}
