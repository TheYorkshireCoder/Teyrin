import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";

import "../styles/run-progress.css";

import { Icon } from "../components";
import {
  formatToolStepLabel,
  type LivePlanStep,
} from "../services/tool-step-format";
import type {
  RichChatMessage,
  RichToolDraft,
  RichToolStep,
} from "../store/chat-store";
import { orchestrationStatusMeta } from "./OrchestrationCard";

export function formatElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  if (minutes < 60) return `${minutes}m ${totalSeconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/**
 * Providers that summarise their reasoning send short bold headings. The
 * newest one says what the model is working out; plain reasoning text is not
 * a summary, so it is not shown as one.
 */
export function latestThinkingHeading(
  thinking: string | undefined,
): string | undefined {
  if (!thinking) return undefined;
  const heading = [...thinking.matchAll(/\*\*([^*\n]{4,90})\*\*/gu)].at(
    -1,
  )?.[1];
  return heading?.trim();
}

/** What the model is writing out before it can run, and how much so far. */
export function describeDraft(draft: RichToolDraft): string {
  const name = draft.toolName ?? "";
  const writing = /^documents?\.create/u.test(name)
    ? "Writing the document"
    : /^documents?\.edit/u.test(name)
      ? "Writing the changes"
      : /^code\.(?:edit|replace)/u.test(name)
        ? "Writing the code"
        : "Preparing the next step";
  const words = Math.round(draft.characters / 60) * 10;
  return words >= 20 ? `${writing} · about ${words} words` : writing;
}

function describePhase(
  message: RichChatMessage,
  running: RichToolStep | undefined,
  modelLabel: string | undefined,
): string {
  if (message.orchestration) {
    return orchestrationStatusMeta(message.orchestration.status).label;
  }
  if (running) {
    const label = formatToolStepLabel(running)
      .trim()
      .replace(/(?:\.\.\.|…)$/u, "");
    return running.detail ? `${label} · ${running.detail}` : label;
  }
  if (message.draft) return describeDraft(message.draft);
  if (message.content) return "Writing the reply";
  const heading = latestThinkingHeading(message.thinking);
  if (heading) return heading;
  if (message.thinking) return "Thinking";
  return modelLabel ? `Waiting for ${modelLabel}` : "Waiting for the model";
}

/** Past this, the line shows how long the current step alone has taken. */
const STEP_CLOCK_AFTER_MS = 3_000;
const PAUSED_WORDS_AFTER_MS = 2_500;

/**
 * The one line that always says what is happening. It names the current step
 * and how long it has taken, and opens to show every step so far.
 */
export function WorkingStatusLine({
  children,
  message,
  modelLabel,
  stepCount,
}: {
  readonly children?: ReactNode;
  readonly message: RichChatMessage;
  readonly modelLabel: string | undefined;
  readonly stepCount: number;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const running = message.toolSteps?.findLast(
    (step) => step.status === "running",
  );
  // Words that stopped arriving are not "being written".
  const lastWords = useRef({ at: Date.now(), length: 0 });
  if (lastWords.current.length !== message.content.length) {
    lastWords.current = { at: Date.now(), length: message.content.length };
  }
  const described = describePhase(message, running, modelLabel);
  const phase =
    described === "Writing the reply" &&
    now - lastWords.current.at > PAUSED_WORDS_AFTER_MS
      ? "Working out the next part"
      : described;
  // The clock belongs to the step, not to its wording: test counts change the
  // text every moment without starting anything new.
  const phaseKey = running?.id ?? (message.draft ? "draft" : phase);
  const phaseStart = useRef({ at: Date.now(), key: phaseKey });
  if (phaseStart.current.key !== phaseKey) {
    phaseStart.current = {
      at: running?.startedAt ?? Date.now(),
      key: phaseKey,
    };
  }
  const phaseMs = now - phaseStart.current.at;
  const parsedCreated = Date.parse(message.createdAt);
  const start =
    message.startedAt ?? (Number.isFinite(parsedCreated) ? parsedCreated : now);

  const line = (
    <>
      <span aria-hidden="true" className="working-status__dot" />
      <span className="working-status__label working-status__label--shimmer">
        {phase}
      </span>
      {phaseMs >= STEP_CLOCK_AFTER_MS && (
        <span className="working-status__step-time">
          {formatElapsed(phaseMs)}
        </span>
      )}
      <span className="working-status__total">
        {formatElapsed(now - start)}
        {stepCount > 0 && ` · ${stepCount} step${stepCount === 1 ? "" : "s"}`}
      </span>
    </>
  );
  const className = `working-status${message.content ? " working-status--trailing" : ""}`;
  // Announced once per step. The ticking clock would otherwise be read aloud
  // every second.
  const announcement = (
    <span className="sr-only" role="status">
      {running
        ? formatToolStepLabel(running)
        : message.draft
          ? describeDraft({ ...message.draft, characters: 0 })
          : phase}
    </span>
  );
  if (!children) {
    return (
      <div className={className} data-testid="working-status">
        {line}
        {announcement}
      </div>
    );
  }
  return (
    <details className="working-steps">
      <summary
        className={className}
        data-testid="working-status"
        title="Show every step"
      >
        {line}
        <Icon className="working-status__chevron" name="chevron" />
        {announcement}
      </summary>
      {children}
    </details>
  );
}

/** The model's own plan, ticking as it goes. Folds away once finished. */
export function LivePlanCard({
  plan,
  streaming,
}: {
  readonly plan: readonly LivePlanStep[];
  readonly streaming: boolean;
}) {
  const done = plan.filter((step) => step.status === "done").length;
  return (
    <details
      className="live-plan"
      data-testid="live-plan"
      // Remounts when the run ends, so the finished plan starts folded but
      // the owner can still open it.
      key={streaming ? "live" : "finished"}
      open={streaming}
    >
      <summary className="live-plan__summary">
        <span className="live-plan__title">Plan</span>
        <span className="live-plan__count">
          {done} of {plan.length} done
        </span>
        <Icon className="working-status__chevron" name="chevron" />
      </summary>
      <ol className="live-plan__list">
        {plan.map((step, index) => (
          <li
            className={`live-plan__step live-plan__step--${step.status}`}
            key={`${index}-${step.title}`}
          >
            <span aria-hidden="true" className="live-plan__mark">
              {step.status === "done" && <Icon name="check" />}
            </span>
            <span className="live-plan__text">{step.title}</span>
            <span className="sr-only">
              {step.status === "done"
                ? "(done)"
                : step.status === "in_progress"
                  ? streaming
                    ? "(in progress)"
                    : "(not finished)"
                  : "(to do)"}
            </span>
          </li>
        ))}
      </ol>
    </details>
  );
}

export interface ResultCardProps {
  readonly checksPassed: readonly string[];
  readonly costText?: string;
  readonly editedFileCount: number;
  readonly needsVerification: boolean;
  readonly onReview?: () => void;
  /** Shows the web page this reply made. */
  readonly onSeePage?: () => void;
  readonly stopped: boolean;
}

/** What a coding reply left behind: changes, checks, cost, and the way in. */
export function ResultCard({
  checksPassed,
  costText,
  editedFileCount,
  needsVerification,
  onReview,
  onSeePage,
  stopped,
}: ResultCardProps) {
  const files = `${editedFileCount} file${editedFileCount === 1 ? "" : "s"}`;
  const checks =
    checksPassed.length > 0
      ? `Passed: ${checksPassed.join(", ")}`
      : needsVerification || stopped
        ? "No checks have passed yet"
        : undefined;
  return (
    <section
      aria-label="Result"
      className="result-card"
      data-testid="result-card"
    >
      <span
        aria-hidden="true"
        className={
          needsVerification || stopped
            ? "result-card__mark result-card__mark--open"
            : "result-card__mark"
        }
      >
        <Icon name={needsVerification || stopped ? "code" : "check"} />
      </span>
      <div className="result-card__facts">
        <strong>
          {stopped ? `Stopped after changing ${files}` : `Changed ${files}`}
        </strong>
        {(checks || costText) && (
          <span className="result-card__detail">
            {[checks, costText].filter(Boolean).join(" · ")}
          </span>
        )}
      </div>
      {onSeePage && (
        <button className="primary-button" onClick={onSeePage} type="button">
          See the page
        </button>
      )}
      {onReview && (
        <button
          className="secondary-button"
          onClick={onReview}
          title="See each change, and undo any of them"
          type="button"
        >
          Review or undo
        </button>
      )}
    </section>
  );
}
