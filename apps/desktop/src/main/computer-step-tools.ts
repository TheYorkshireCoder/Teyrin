import type {
  TrustedChatToolResultV1,
  TrustedChatToolV1,
} from "@teyrin/chat-runtime" with { "resolution-mode": "import" };
import type { JsonObject } from "@teyrin/contracts" with {
  "resolution-mode": "import",
};

import {
  formatKeyComboForDisplay,
  MAX_SCROLL_DELTA,
  MAX_UIA_ELEMENTS,
  parseKeyCombo,
  type ComputerControlManagerV1,
  type ComputerUiaElementV1,
} from "./computer-control.js";
import {
  ALL_CLASSIFICATIONS,
  containsSecretPattern,
  definition,
  formatWindowLabel,
  optionalInt,
  optionalString,
  requiredFiniteNumber,
  requiredString,
  requireToolCallId,
  resolveWindowContext,
  sanitizeInline,
  toolError,
  withLinkedStopSignal,
} from "./computer-tool-helpers.js";
import type { ToolWriteGateV1, ToolWriteRequestV1 } from "./connector-tools.js";

/**
 * Computer tools that do more than one simple thing: a run of steps under
 * one approval that lists them all, dragging, and waiting for an app.
 */

const MAX_STEPS = 12;
const MAX_WAIT_SECONDS = 15;

export interface ComputerStepToolContextV1 {
  readonly gate: ToolWriteGateV1;
  readonly kind: string;
  readonly manager: ComputerControlManagerV1;
  readonly maxResultBytes: number;
  readonly missingPermission: () => TrustedChatToolResultV1 | undefined;
  readonly offerDrag: boolean;
  readonly stepResult: (
    outcome: Awaited<ReturnType<ToolWriteGateV1["run"]>>,
    signal: AbortSignal,
  ) => Promise<TrustedChatToolResultV1>;
}

interface PlannedStepV1 {
  /** How the step reads on the approval card. */
  readonly label: string;
  /** What the safety rules read. */
  readonly payload: JsonObject;
  readonly run: (signal: AbortSignal) => Promise<{
    readonly uipiBlocked: boolean;
    readonly window: { readonly processId: number };
  }>;
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new Error("Computer control was stopped."),
      );
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
}

const sameName = (a: string, b: string) =>
  sanitizeInline(a).toLowerCase() === sanitizeInline(b).toLowerCase();

/**
 * Finds a control again in the window as it is now. The approval named it,
 * so anything but one clear match stops the run.
 */
async function findAgain(
  manager: ComputerControlManagerV1,
  wanted: { readonly name: string; readonly seen?: ComputerUiaElementV1 },
  signal: AbortSignal,
): Promise<ComputerUiaElementV1> {
  const { elements } = await manager.inspectUi(undefined, signal);
  const { name, seen } = wanted;
  const all = elements.filter(
    (el) =>
      sameName(el.name, name) &&
      (seen ? el.controlType === seen.controlType : true),
  );
  // A button and its own label share a name; the button is the one meant.
  const controls = all.filter((el) => el.controlType !== "StaticText");
  const matches = controls.length > 0 ? controls : all;
  const unmoved = seen
    ? matches.find(
        (el) =>
          Math.abs(el.center.x - seen.center.x) <= 4 &&
          Math.abs(el.center.y - seen.center.y) <= 4,
      )
    : undefined;
  const found = unmoved ?? (matches.length === 1 ? matches[0] : undefined);
  if (!found) {
    throw new Error(
      matches.length === 0
        ? `"${name}" is not in the window now.`
        : `There are ${matches.length} controls called "${name}" now.`,
    );
  }
  if (!found.enabled) throw new Error(`"${name}" cannot be used right now.`);
  return found;
}

export function buildComputerStepTools(
  context: ComputerStepToolContextV1,
): readonly TrustedChatToolV1[] {
  const { gate, kind, manager, maxResultBytes, stepResult } = context;

  const planStep = (raw: unknown): PlannedStepV1 => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new TypeError("Each step must say what to do.");
    }
    const step = raw as JsonObject;
    switch (step["action"]) {
      case "click": {
        const index = optionalInt(step, "elementIndex", 1, MAX_UIA_ELEMENTS);
        const seen =
          index === undefined
            ? undefined
            : manager
                .getLastInspection()
                ?.elements.find((el) => el.index === index);
        if (index !== undefined && !seen) {
          throw new Error(`Element #${index} was not in the last look.`);
        }
        const name = seen?.name.trim() || optionalString(step, "name", 160);
        if (!name) {
          throw new TypeError(
            "A click in a run of steps needs a control with a name.",
          );
        }
        return {
          label: `Click ${seen ? `${seen.controlType} ` : ""}"${sanitizeInline(name)}"`,
          payload: { action: "computer.click", elementName: name },
          run: async (signal) => {
            const { center } = await findAgain(
              manager,
              { name, ...(seen ? { seen } : {}) },
              signal,
            );
            return manager.click(
              { coordinateSpace: "physical", x: center.x, y: center.y },
              signal,
            );
          },
        };
      }
      case "type": {
        const text = step["text"];
        if (typeof text !== "string" || !text || text.length > 4_000) {
          throw new TypeError("A typing step needs its text.");
        }
        if (containsSecretPattern(text).matched) {
          throw new Error(
            "Refused to type text that looks like a password, key or token. The owner should enter it themselves.",
          );
        }
        return {
          label: `Type: ${text}`,
          payload: { action: "computer.type", text },
          run: (signal) => manager.typeText(text, signal),
        };
      }
      case "key": {
        const { combo, ...parsed } = parseKeyCombo(
          requiredString(step, "combo", 64),
        );
        return {
          label: `Press ${formatKeyComboForDisplay({ combo, ...parsed })}`,
          payload: { action: "computer.key", combo },
          run: (signal) => manager.pressKey(combo, signal),
        };
      }
      case "scroll": {
        const deltaY = optionalInt(
          step,
          "deltaY",
          -MAX_SCROLL_DELTA,
          MAX_SCROLL_DELTA,
        );
        if (!deltaY) throw new TypeError("A scroll step needs its deltaY.");
        return {
          label: `Scroll ${deltaY > 0 ? "up" : "down"}`,
          payload: { action: "computer.scroll", deltaY },
          run: (signal) => manager.scroll({ deltaY }, signal),
        };
      }
      default:
        throw new TypeError("A step must be click, type, key or scroll.");
    }
  };

  const steps: TrustedChatToolV1 = {
    applicableClassifications: ALL_CLASSIFICATIONS,
    cancellation: "abort_signal",
    definition: definition({
      description:
        "Do several steps in the app in one go, in order: click a control by its name or by its number from the last look, type, press keys, scroll. Use this whenever you already know the next few steps, such as filling in a form. The owner approves the whole list once. Stops at the first step that does not go as listed, and returns what the window then shows.",
      name: "computer.steps",
      properties: {
        steps: {
          items: {
            additionalProperties: false,
            properties: {
              action: {
                enum: ["click", "type", "key", "scroll"],
                type: "string",
              },
              combo: { maxLength: 64, type: "string" },
              deltaY: {
                description: "Positive scrolls up, negative down.",
                maximum: MAX_SCROLL_DELTA,
                minimum: -MAX_SCROLL_DELTA,
                type: "integer",
              },
              elementIndex: {
                maximum: MAX_UIA_ELEMENTS,
                minimum: 1,
                type: "integer",
              },
              name: {
                description:
                  "The control's name, for one that only appears after an earlier step.",
                maxLength: 160,
                type: "string",
              },
              text: { maxLength: 4_000, type: "string" },
            },
            required: ["action"],
            type: "object",
          },
          maxItems: MAX_STEPS,
          minItems: 1,
          type: "array",
        },
        summary: {
          description: "Brief plain-English summary of what the steps do.",
          maxLength: 240,
          minLength: 1,
          type: "string",
        },
      },
      required: ["steps"],
    }),
    deriveResultClassification: (record) =>
      record.classification ?? "confidential",
    effectClass: "write",
    isEligible: () => true,
    label: "Working in the app…",
    maxResultBytes,
    name: "computer.steps",
    async execute(args, signal, metadata) {
      const blocked = context.missingPermission();
      if (blocked) return blocked;
      return withLinkedStopSignal(manager, signal, async (linkedSignal) => {
        try {
          const raw = args["steps"];
          if (!Array.isArray(raw) || !raw.length || raw.length > MAX_STEPS) {
            throw new TypeError(`Give between 1 and ${MAX_STEPS} steps.`);
          }
          const toolCallId = requireToolCallId(metadata?.toolCallId);
          const plan = raw.map(planStep);
          const summary = optionalString(args, "summary", 240);
          const win = await resolveWindowContext(manager, linkedSignal);
          const target = manager.getTarget()?.processId;
          const request: ToolWriteRequestV1 = {
            destination: `Computer · ${win.title}`,
            fields: [
              { label: "Window", value: formatWindowLabel(win) },
              ...plan.map((step, at) => ({
                label: `Step ${at + 1}`,
                value: step.label,
              })),
              ...(summary ? [{ label: "Summary", value: summary }] : []),
            ],
            kind,
            payload: {
              action: "computer.steps",
              app: win.processName,
              steps: plan.map((step) => step.payload),
              windowTitle: win.title,
            },
            question: `Allow Teyrin to do ${plan.length === 1 ? "this step" : `these ${plan.length} steps`} in "${win.title}"?`,
            revalidateBeforeExecute: async () =>
              linkedSignal.aborted
                ? "Computer control was stopped before the steps began."
                : undefined,
            toolCallId,
            toolName: "computer.steps",
          };
          const outcome = await gate.run(
            request,
            async () => {
              for (const [at, step] of plan.entries()) {
                const did = at === 0 ? "None" : `The first ${at}`;
                try {
                  const result = await step.run(linkedSignal);
                  if (result.uipiBlocked) {
                    throw new Error("Windows blocked input to that window.");
                  }
                  if (
                    target !== undefined &&
                    result.window.processId !== target &&
                    at < plan.length - 1
                  ) {
                    return {
                      message: `Stopped after step ${at + 1} of ${plan.length}: another app came to the front.`,
                    };
                  }
                } catch (error) {
                  if (linkedSignal.aborted) throw error;
                  return {
                    message: `${did} of ${plan.length} steps done. Stopped at step ${at + 1}: ${error instanceof Error ? error.message : "it did not work."}`,
                  };
                }
              }
              return { message: `All ${plan.length} steps done.` };
            },
            linkedSignal,
          );
          return stepResult(outcome, linkedSignal);
        } catch (error) {
          return toolError(error);
        }
      });
    },
  };

  const wait: TrustedChatToolV1 = {
    applicableClassifications: ALL_CLASSIFICATIONS,
    cancellation: "abort_signal",
    definition: definition({
      description:
        "Wait for the app to catch up, then return what its window shows. Give text to return as soon as that text appears.",
      name: "computer.wait",
      properties: {
        seconds: {
          description: `The longest to wait (1–${MAX_WAIT_SECONDS}).`,
          maximum: MAX_WAIT_SECONDS,
          minimum: 1,
          type: "integer",
        },
        text: { maxLength: 160, minLength: 1, type: "string" },
      },
      required: ["seconds"],
    }),
    deriveResultClassification: (record) =>
      record.classification ?? "confidential",
    effectClass: "read",
    isEligible: () => true,
    label: "Waiting for the app…",
    maxResultBytes,
    name: "computer.wait",
    async execute(args, signal) {
      const blocked = context.missingPermission();
      if (blocked) return blocked;
      return withLinkedStopSignal(manager, signal, async (linkedSignal) => {
        try {
          const seconds =
            optionalInt(args, "seconds", 1, MAX_WAIT_SECONDS) ?? 1;
          const text = optionalString(args, "text", 160);
          const until = Date.now() + seconds * 1_000;
          let appeared = false;
          while (!appeared && Date.now() < until) {
            await pause(
              Math.min(text ? 500 : seconds * 1_000, until - Date.now()),
              linkedSignal,
            );
            if (!text) break;
            const { elements } = await manager.inspectUi(
              undefined,
              linkedSignal,
            );
            appeared = elements.some((el) =>
              el.name.toLowerCase().includes(text.toLowerCase()),
            );
          }
          return stepResult(
            {
              message: !text
                ? `Waited ${seconds} seconds.`
                : appeared
                  ? `"${text}" appeared.`
                  : `"${text}" did not appear within ${seconds} seconds.`,
              status: "done",
            } as Awaited<ReturnType<ToolWriteGateV1["run"]>>,
            linkedSignal,
          );
        } catch (error) {
          return toolError(error);
        }
      });
    },
  };

  const drag: TrustedChatToolV1 = {
    applicableClassifications: ALL_CLASSIFICATIONS,
    cancellation: "abort_signal",
    definition: definition({
      description:
        "Drag from one place on the screen to another: move something, draw, select or resize. The app comes to the front for a moment. Always asks the owner.",
      name: "computer.drag",
      properties: {
        fromX: { type: "number" },
        fromY: { type: "number" },
        summary: {
          description: "Brief plain-English summary of what this drag does.",
          maxLength: 240,
          minLength: 1,
          type: "string",
        },
        toX: { type: "number" },
        toY: { type: "number" },
      },
      required: ["fromX", "fromY", "toX", "toY", "summary"],
    }),
    deriveResultClassification: (record) =>
      record.classification ?? "confidential",
    effectClass: "write",
    isEligible: () => true,
    label: "Dragging…",
    maxResultBytes,
    name: "computer.drag",
    async execute(args, signal, metadata) {
      const blocked = context.missingPermission();
      if (blocked) return blocked;
      return withLinkedStopSignal(manager, signal, async (linkedSignal) => {
        try {
          const toolCallId = requireToolCallId(metadata?.toolCallId);
          const from = {
            x: requiredFiniteNumber(args, "fromX"),
            y: requiredFiniteNumber(args, "fromY"),
          };
          const to = {
            x: requiredFiniteNumber(args, "toX"),
            y: requiredFiniteNumber(args, "toY"),
          };
          const summary = requiredString(args, "summary", 240);
          const win = await resolveWindowContext(manager, linkedSignal);
          const place = (point: { x: number; y: number }) => {
            const name = sanitizeInline(manager.elementAt(point)?.name ?? "");
            return `${name ? `"${name}" at ` : ""}(${point.x}, ${point.y})`;
          };
          const ontoName = manager.elementAt(to)?.name;
          const outcome = await gate.run(
            {
              destination: `Computer · ${win.title}`,
              fields: [
                { label: "Window", value: formatWindowLabel(win) },
                { label: "Action", value: "drag" },
                { label: "From", value: place(from) },
                { label: "To", value: place(to) },
                { label: "Summary", value: summary },
              ],
              kind,
              payload: {
                action: "computer.drag",
                app: win.processName,
                from,
                to,
                windowTitle: win.title,
                ...(ontoName ? { ontoName } : {}),
              },
              question: `Allow Teyrin to drag in "${win.title}"?`,
              revalidateBeforeExecute: async () =>
                linkedSignal.aborted
                  ? "Computer control was stopped before dragging."
                  : undefined,
              toolCallId,
              toolName: "computer.drag",
            },
            async () => {
              await manager.drag(from, to, linkedSignal);
              return { message: `Dragged to (${to.x}, ${to.y}).` };
            },
            linkedSignal,
          );
          return stepResult(outcome, linkedSignal);
        } catch (error) {
          return toolError(error);
        }
      });
    },
  };

  return [steps, wait, ...(context.offerDrag ? [drag] : [])];
}
