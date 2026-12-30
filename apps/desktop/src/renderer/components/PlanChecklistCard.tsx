import { useMemo, useState } from "react";

import "../styles/wave-c-features.css";

import { Icon } from "../components";

export type PlanStepStatus = "pending" | "in_progress" | "done" | "skipped";

export interface PlanStepItem {
  readonly id: string;
  readonly title: string;
  readonly detail?: string;
  readonly status: PlanStepStatus;
  readonly checked: boolean;
}

export interface ExtractedPlan {
  readonly title: string;
  readonly summary?: string;
  readonly steps: readonly PlanStepItem[];
  readonly source: "json" | "markdown";
}

export interface PlanChecklistCardProps {
  readonly plan: ExtractedPlan;
  readonly approved?: boolean;
  readonly disabled?: boolean;
  readonly onApprovePlan?: (planSummary: string) => void;
}

function normalizeStatus(
  value: unknown,
  checkedFallback: boolean,
): PlanStepStatus {
  if (typeof value === "string") {
    const lower = value.trim().toLowerCase();
    if (lower === "done" || lower === "completed" || lower === "complete") {
      return "done";
    }
    if (
      lower === "in_progress" ||
      lower === "in-progress" ||
      lower === "active"
    ) {
      return "in_progress";
    }
    if (lower === "skipped" || lower === "skip") {
      return "skipped";
    }
    if (lower === "pending" || lower === "todo" || lower === "planned") {
      return "pending";
    }
  }
  return checkedFallback ? "done" : "pending";
}

function parseJsonPlanBlock(rawJson: string): ExtractedPlan | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson.trim());
  } catch {
    return null;
  }

  let title = "Execution Plan";
  let summary: string | undefined;
  let rawSteps: unknown[] = [];

  if (Array.isArray(parsed)) {
    rawSteps = parsed;
  } else if (parsed && typeof parsed === "object") {
    const obj = parsed as Record<string, unknown>;
    if (typeof obj.title === "string" && obj.title.trim()) {
      title = obj.title.trim();
    }
    if (typeof obj.summary === "string" && obj.summary.trim()) {
      summary = obj.summary.trim();
    }
    if (Array.isArray(obj.steps)) {
      rawSteps = obj.steps;
    } else if (Array.isArray(obj.items)) {
      rawSteps = obj.items;
    } else if (Array.isArray(obj.tasks)) {
      rawSteps = obj.tasks;
    }
  }

  const steps: PlanStepItem[] = [];
  rawSteps.forEach((entry, idx) => {
    if (typeof entry === "string" && entry.trim()) {
      steps.push({
        id: `step-${idx + 1}`,
        title: entry.trim(),
        status: "pending",
        checked: true,
      });
      return;
    }
    if (!entry || typeof entry !== "object") return;
    const item = entry as Record<string, unknown>;
    const stepTitle =
      typeof item.title === "string"
        ? item.title.trim()
        : typeof item.text === "string"
          ? item.text.trim()
          : typeof item.label === "string"
            ? item.label.trim()
            : "";
    if (!stepTitle) return;
    const detail =
      typeof item.detail === "string" && item.detail.trim()
        ? item.detail.trim()
        : typeof item.description === "string" && item.description.trim()
          ? item.description.trim()
          : undefined;
    const explicitlyChecked =
      typeof item.checked === "boolean"
        ? item.checked
        : typeof item.done === "boolean"
          ? item.done
          : undefined;
    const status = normalizeStatus(item.status, Boolean(explicitlyChecked));
    steps.push({
      id:
        typeof item.id === "string" && item.id.trim()
          ? item.id.trim()
          : `step-${idx + 1}`,
      title: stepTitle,
      ...(detail ? { detail } : {}),
      status,
      checked: explicitlyChecked ?? status !== "skipped",
    });
  });

  if (steps.length === 0) return null;
  return {
    title,
    ...(summary ? { summary } : {}),
    steps,
    source: "json",
  };
}

/** A plan step is plain text: no bold marks and no source codes. */
function plainStepTitle(raw: string): string {
  return raw
    .replace(/\[\[(?:cite|source):[^\]]*\]\]/giu, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1")
    .replace(/(\*\*|__|`)(.+?)\1/gu, "$2")
    .replace(/\s{2,}/gu, " ")
    .replace(/\s+([.,;:])/gu, "$1")
    .trim();
}

function parseMarkdownHeadingPlan(
  content: string,
  allowOrderedSteps: boolean,
): ExtractedPlan | null {
  const lines = content.replace(/\r\n?/gu, "\n").split("\n");
  let headingIdx = -1;
  let headingLevel = 0;
  let title = "Plan";

  for (let i = 0; i < lines.length; i += 1) {
    const match = /^(#{1,4})\s+(.+?)\s*$/u.exec(lines[i]!);
    if (!match) continue;
    const headingText = match[2]!.replace(/\s+#+\s*$/u, "").trim();
    if (/\bplan\b/iu.test(headingText)) {
      headingIdx = i;
      headingLevel = match[1]!.length;
      title = headingText;
      break;
    }
  }

  if (headingIdx < 0) return null;

  const taskSteps: PlanStepItem[] = [];
  const orderedSteps: PlanStepItem[] = [];
  let inCodeFence = false;

  for (let i = headingIdx + 1; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (/^\s*(?:`{3,}|~{3,})/u.test(line)) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence) continue;
    const nextHeading = /^(#{1,6})\s+/u.exec(line);
    if (nextHeading && nextHeading[1]!.length <= headingLevel) {
      break;
    }
    const taskMatch = /^\s*(?:[-*+]|\d+[.)])\s+\[([ xX])\]\s+(.+?)\s*$/u.exec(
      line,
    );
    if (taskMatch) {
      const done = taskMatch[1]!.toLowerCase() === "x";
      taskSteps.push({
        id: `md-step-${taskSteps.length + 1}`,
        title: plainStepTitle(taskMatch[2]!),
        status: done ? "done" : "pending",
        checked: true,
      });
      continue;
    }
    if (allowOrderedSteps) {
      const ordMatch = /^\s*(\d+)[.)]\s+(.+?)\s*$/u.exec(line);
      if (ordMatch) {
        orderedSteps.push({
          id: `md-ord-${orderedSteps.length + 1}`,
          title: plainStepTitle(ordMatch[2]!),
          status: "pending",
          checked: true,
        });
      }
    }
  }

  const chosen =
    taskSteps.length > 0
      ? taskSteps
      : allowOrderedSteps && orderedSteps.length >= 2
        ? orderedSteps
        : [];
  if (chosen.length === 0) return null;

  return {
    title,
    steps: chosen,
    source: "markdown",
  };
}

export function extractPlanFromMarkdown(
  content: string,
  options?: { readonly allowHeadingChecklist?: boolean },
): ExtractedPlan | null {
  if (!content.trim()) return null;

  const fencedPlanRe = /```(?:plan|teyrin-plan)\s*\n([\s\S]*?)```/iu;
  const fencedMatch = fencedPlanRe.exec(content);
  if (fencedMatch?.[1]) {
    const parsed = parseJsonPlanBlock(fencedMatch[1]);
    if (parsed) return parsed;
  }

  // Outside Plan mode only an explicit plan block becomes a card: an ordinary
  // answer with a checklist under a "plan" heading stays plain text.
  if (!options?.allowHeadingChecklist) return null;
  return parseMarkdownHeadingPlan(content, true);
}

export function formatApprovedPlanSummary(
  title: string,
  steps: readonly PlanStepItem[],
): string {
  const included = steps.filter((step) => step.checked);
  const targetSteps = included.length > 0 ? included : steps;
  const lines = targetSteps.map(
    (step, idx) =>
      `${idx + 1}. ${step.title}${step.detail ? ` — ${step.detail}` : ""}`,
  );
  return `Approved plan (${title}):\n${lines.join("\n")}`;
}

function statusPillLabel(status: PlanStepStatus): string {
  switch (status) {
    case "done":
      return "Done";
    case "in_progress":
      return "In progress";
    case "skipped":
      return "Skipped";
    default:
      return "Planned";
  }
}

function statusPillClass(status: PlanStepStatus): string {
  switch (status) {
    case "done":
      return "pill pill--success";
    case "in_progress":
      return "pill pill--accent";
    case "skipped":
      return "pill";
    default:
      return "pill";
  }
}

export function PlanChecklistCard({
  plan,
  approved = false,
  disabled = false,
  onApprovePlan,
}: PlanChecklistCardProps) {
  const [checkedById, setCheckedById] = useState<
    Readonly<Record<string, boolean>>
  >(() =>
    Object.fromEntries(plan.steps.map((step) => [step.id, step.checked])),
  );
  const [approvedLocally, setApprovedLocally] = useState(false);
  const [copied, setCopied] = useState(false);

  const effectiveSteps = useMemo(
    () =>
      plan.steps.map((step) => {
        const checked = checkedById[step.id] ?? step.checked;
        return {
          ...step,
          checked,
          status:
            !checked && step.status === "pending" ? "skipped" : step.status,
        };
      }),
    [checkedById, plan.steps],
  );

  const selectedCount = effectiveSteps.filter((step) => step.checked).length;
  const isApproved = approved || approvedLocally;

  function toggleStep(stepId: string) {
    setCheckedById((prev) => ({
      ...prev,
      [stepId]: !(prev[stepId] ?? true),
    }));
  }

  function handleCopyPlan() {
    const text = formatApprovedPlanSummary(plan.title, effectiveSteps);
    if (typeof navigator !== "undefined" && navigator.clipboard) {
      void navigator.clipboard.writeText(text);
    }
    setCopied(true);
    globalThis.setTimeout(() => setCopied(false), 1500);
  }

  function handleApprove() {
    if (!onApprovePlan || disabled) return;
    const summary = formatApprovedPlanSummary(plan.title, effectiveSteps);
    setApprovedLocally(true);
    onApprovePlan(summary);
  }

  return (
    <section aria-label={`Plan checklist: ${plan.title}`} className="plan-card">
      <header className="plan-card__head">
        <div className="plan-card__title-group">
          <span className="pill pill--accent">Plan</span>
          <h3 className="plan-card__title">{plan.title}</h3>
        </div>
        <span className="plan-card__count">
          {selectedCount} of {effectiveSteps.length} step
          {effectiveSteps.length === 1 ? "" : "s"} selected
        </span>
      </header>

      {plan.summary && <p className="plan-card__summary">{plan.summary}</p>}

      <ol className="plan-card__list">
        {effectiveSteps.map((step, idx) => (
          <li
            className={
              step.checked
                ? "plan-card__item"
                : "plan-card__item plan-card__item--unchecked"
            }
            key={step.id}
          >
            <label className="plan-card__row">
              <input
                aria-label={`Include step ${idx + 1}: ${step.title}`}
                checked={step.checked}
                className="plan-card__checkbox"
                disabled={disabled}
                onChange={() => toggleStep(step.id)}
                type="checkbox"
              />
              <span className="plan-card__num">{idx + 1}</span>
              <span className="plan-card__content">
                <span className="plan-card__step-title">{step.title}</span>
                {step.detail && (
                  <span className="plan-card__step-detail">{step.detail}</span>
                )}
              </span>
              <span className={statusPillClass(step.status)}>
                {statusPillLabel(step.status)}
              </span>
            </label>
          </li>
        ))}
      </ol>

      <footer className="plan-card__footer">
        <span className="plan-card__hint">
          {isApproved
            ? "Plan approved — switched to Build mode."
            : "Uncheck any step you want to skip before building."}
        </span>
        <div className="plan-card__actions">
          <button
            className="text-button"
            onClick={handleCopyPlan}
            type="button"
          >
            <Icon name={copied ? "check" : "copy"} />
            <span>{copied ? "Copied" : "Copy plan"}</span>
          </button>
          {onApprovePlan && (
            <button
              className="primary-button plan-card__approve-btn"
              disabled={disabled || selectedCount === 0}
              onClick={handleApprove}
              type="button"
            >
              <Icon name={isApproved ? "check" : "play"} />
              <span>{isApproved ? "Approved" : "Approve & Build"}</span>
            </button>
          )}
        </div>
      </footer>
    </section>
  );
}
