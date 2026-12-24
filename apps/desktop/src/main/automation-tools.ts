/**
 * Scheduling from chat (M10).
 *
 * "Every weekday at 8, brief me on my inbox" in a chat becomes a scheduled
 * task, set up only after the owner approves a card that shows the name,
 * timing, instructions and cost cap (Rule 3). The task then runs the same way
 * as one made on the Automations screen: read-only, within its cost cap.
 */
import { createRequire } from "node:module";
import type {
  TrustedChatToolResultV1,
  TrustedChatToolV1,
} from "@teyrin/chat-runtime" with { "resolution-mode": "import" };
import type * as ContractsModule from "@teyrin/contracts" with {
  "resolution-mode": "import",
};
import type { JsonObject } from "@teyrin/contracts" with {
  "resolution-mode": "import",
};

const contracts = createRequire(__filename)(
  "@teyrin/contracts",
) as typeof ContractsModule;
const assertScheduleModelRouteIdV1: typeof ContractsModule.assertScheduleModelRouteIdV1 =
  contracts.assertScheduleModelRouteIdV1;

import {
  type ToolWriteGateV1,
  type ToolWriteRequestV1,
  writeResult,
} from "./connector-tools.js";

export const AUTOMATION_COST_CAP_CENTS = 25;

const DAY_INDEX: Readonly<Record<string, number>> = {
  fri: 5,
  friday: 5,
  mon: 1,
  monday: 1,
  sat: 6,
  saturday: 6,
  sun: 0,
  sunday: 0,
  thu: 4,
  thursday: 4,
  tue: 2,
  tuesday: 2,
  wed: 3,
  wednesday: 3,
};
const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const CAPABILITIES = ["analyse", "create_artifact", "read", "search"] as const;
type CapabilityV1 = (typeof CAPABILITIES)[number];

export interface AutomationToolContextV1 {
  readonly create: (request: JsonObject) => Promise<{
    readonly name: string;
    readonly nextRunAt?: string;
  }>;
  readonly gate: ToolWriteGateV1;
  readonly now?: () => Date;
  readonly timeZone: string;
}

function text(args: JsonObject, key: string, max: number): string {
  const value = args[key];
  if (typeof value !== "string" || !value.trim()) {
    throw new TypeError(`${key} is required.`);
  }
  if (value.length > max) {
    throw new TypeError(`${key} must be at most ${max} characters.`);
  }
  return value.trim();
}

export function parseAutomationDays(value: unknown): readonly number[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new TypeError('days must list at least one day, such as ["mon"].');
  }
  const days = new Set<number>();
  for (const entry of value) {
    if (typeof entry === "number" && Number.isInteger(entry)) {
      if (entry < 0 || entry > 6) throw new TypeError("Days run 0 (Sun) to 6.");
      days.add(entry);
      continue;
    }
    const key = typeof entry === "string" ? entry.trim().toLowerCase() : "";
    if (key === "weekdays") [1, 2, 3, 4, 5].forEach((day) => days.add(day));
    else if (key === "weekends") [0, 6].forEach((day) => days.add(day));
    else if (key === "everyday" || key === "every day")
      [0, 1, 2, 3, 4, 5, 6].forEach((day) => days.add(day));
    else if (DAY_INDEX[key] !== undefined) days.add(DAY_INDEX[key]);
    else throw new TypeError(`"${String(entry)}" is not a day of the week.`);
  }
  return [...days].sort();
}

/** Turns the tool's arguments into a schedule request and a plain summary. */
export function buildAutomationRequest(
  args: JsonObject,
  options: {
    readonly idempotencyKey: string;
    readonly now: Date;
    readonly timeZone: string;
  },
): { readonly request: JsonObject; readonly when: string } {
  const name = text(args, "name", 80);
  const prompt = text(args, "instructions", 8_000);
  const repeat = text(args, "repeat", 10);
  const capabilityArg =
    typeof args["kind"] === "string" ? args["kind"] : "analyse";
  if (!(CAPABILITIES as readonly string[]).includes(capabilityArg)) {
    throw new TypeError(`kind must be one of ${CAPABILITIES.join(", ")}.`);
  }
  const taskCapability = capabilityArg as CapabilityV1;
  let cadence: JsonObject;
  let when: string;
  if (repeat === "once") {
    const runAt = text(args, "runAt", 40);
    const parsed = Date.parse(runAt);
    if (!Number.isFinite(parsed) || parsed <= options.now.getTime()) {
      throw new TypeError(
        "runAt must be a future date and time, such as 2026-12-04T09:00.",
      );
    }
    cadence = { kind: "one_off", runAt: new Date(parsed).toISOString() };
    when = `Once, ${new Date(parsed).toLocaleString("en-GB", {
      dateStyle: "medium",
      timeStyle: "short",
      timeZone: options.timeZone,
    })}`;
  } else {
    const localTime = text(args, "time", 5);
    if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(localTime)) {
      throw new TypeError("time must be 24-hour HH:MM, such as 08:00.");
    }
    if (repeat === "daily") {
      cadence = { kind: "daily", localTime };
      when = `Every day at ${localTime}`;
    } else if (repeat === "weekly") {
      const days = parseAutomationDays(args["days"]);
      cadence = { daysOfWeek: [...days], kind: "weekly", localTime };
      when = `${days.map((day) => DAY_NAMES[day]).join(", ")} at ${localTime}`;
    } else {
      throw new TypeError('repeat must be "once", "daily" or "weekly".');
    }
  }
  const modelRouteId =
    typeof args["routeId"] === "string" && args["routeId"].trim().length > 0
      ? args["routeId"].trim()
      : "auto";
  assertScheduleModelRouteIdV1(modelRouteId, "Automation model route");
  const privacyCeiling =
    args["privacyCeiling"] === "confidential"
      ? "confidential"
      : args["privacyCeiling"] === "public"
        ? "public"
        : "internal";
  const maxCostUsdCentsPerRun =
    typeof args["maxCostUsdCentsPerRun"] === "number" &&
    Number.isSafeInteger(args["maxCostUsdCentsPerRun"]) &&
    args["maxCostUsdCentsPerRun"] >= 0 &&
    args["maxCostUsdCentsPerRun"] <= 1_000
      ? args["maxCostUsdCentsPerRun"]
      : AUTOMATION_COST_CAP_CENTS;
  const skillId =
    typeof args["skillId"] === "string" && args["skillId"].trim().length > 0
      ? args["skillId"].trim()
      : undefined;
  const skillVersion =
    typeof args["skillVersion"] === "number" &&
    Number.isSafeInteger(args["skillVersion"]) &&
    args["skillVersion"] >= 1
      ? args["skillVersion"]
      : undefined;
  if ((skillId !== undefined) !== (skillVersion !== undefined)) {
    throw new TypeError("skillId and skillVersion must be provided together.");
  }
  return {
    request: {
      budget: {
        maxCostUsdCentsPerRun,
        maxDurationMs: 300_000,
        maxRunsPerDay: 1,
      },
      cadence,
      idempotencyKey: options.idempotencyKey,
      missedRunPolicy: "coalesce",
      modelRouteId,
      name,
      privacyCeiling,
      prompt,
      requiresLocalDevice: false,
      ...(skillId !== undefined && skillVersion !== undefined
        ? { skillRef: { skillId, skillVersion } }
        : {}),
      sourceIds: [],
      taskCapability,
      timeZone: options.timeZone,
    },
    when: `${when} (${options.timeZone})`,
  };
}

export function buildAutomationTools(
  context: AutomationToolContextV1,
): readonly TrustedChatToolV1[] {
  const now = context.now ?? (() => new Date());
  const failure = (error: unknown): TrustedChatToolResultV1 => ({
    classification: "internal",
    content: error instanceof Error ? error.message : "That did not work.",
    status: "error",
  });
  return [
    {
      applicableClassifications: [
        "public",
        "internal",
        "confidential",
        "restricted",
      ],
      cancellation: "abort_signal",
      definition: {
        description:
          "Set up a scheduled task that runs on its own later or on a repeat, such as a morning briefing or a weekly report. Use it when the person asks for something to happen at a time or regularly. They approve it first. Scheduled runs can read, search and write documents, but never send, post or delete.",
        inputSchema: {
          additionalProperties: false,
          properties: {
            days: {
              description:
                'For weekly: days such as ["mon","wed"], or ["weekdays"].',
              items: { maxLength: 12, minLength: 2, type: "string" },
              maxItems: 7,
              type: "array",
            },
            instructions: {
              description:
                "What to do on each run, written as a complete request.",
              maxLength: 8000,
              minLength: 1,
              type: "string",
            },
            kind: {
              description:
                "analyse (default), search (connected tools), read, or create_artifact (make a document).",
              enum: [...CAPABILITIES],
              type: "string",
            },
            maxCostUsdCentsPerRun: {
              description:
                "Optional per-run cost cap in US cents (default 25).",
              maximum: 1000,
              minimum: 0,
              type: "integer",
            },
            name: { maxLength: 80, minLength: 1, type: "string" },
            privacyCeiling: {
              enum: ["public", "internal", "confidential"],
              type: "string",
            },
            repeat: { enum: ["once", "daily", "weekly"], type: "string" },
            routeId: {
              description:
                "Optional model route (auto, auto:economy, auto:balanced, auto:maximum, auto:local, auto:custom, or approved provider id).",
              maxLength: 128,
              minLength: 1,
              type: "string",
            },
            runAt: {
              description: "For once: local date and time, YYYY-MM-DDTHH:MM.",
              maxLength: 40,
              type: "string",
            },
            skillId: {
              description: "Optional owner skill slug to bind by version.",
              maxLength: 128,
              minLength: 1,
              type: "string",
            },
            skillVersion: {
              description: "Exact positive integer version of skillId.",
              minimum: 1,
              type: "integer",
            },
            time: {
              description: "For daily or weekly: 24-hour HH:MM.",
              maxLength: 5,
              type: "string",
            },
          },
          required: ["instructions", "name", "repeat"],
          type: "object",
        },
        name: "automations.schedule",
      },
      deriveResultClassification: (record) =>
        record.classification ?? "internal",
      effectClass: "write",
      isEligible: () => true,
      label: "Setting up a scheduled task…",
      maxResultBytes: 8_000,
      name: "automations.schedule",
      async execute(args, signal, metadata) {
        const toolCallId = metadata?.toolCallId;
        if (!toolCallId) return failure(new TypeError("Missing tool call id."));
        let built: ReturnType<typeof buildAutomationRequest>;
        try {
          built = buildAutomationRequest(args, {
            idempotencyKey: `schedule_chat_${toolCallId.replace(/[^A-Za-z0-9_-]/gu, "").slice(0, 60)}`,
            now: now(),
            timeZone: context.timeZone,
          });
        } catch (error) {
          return failure(error);
        }
        const request: ToolWriteRequestV1 = {
          destination: "Automations on this computer",
          fields: [
            { label: "Task", value: String(built.request["name"]) },
            { label: "When", value: built.when },
            { label: "Instructions", value: String(built.request["prompt"]) },
            {
              label: "Cost cap",
              value: `$${(AUTOMATION_COST_CAP_CENTS / 100).toFixed(2)} per run`,
            },
          ],
          kind: "automation.schedule",
          payload: built.request,
          question:
            "Set up this scheduled task? It runs unattended within these limits and cannot send, post or delete anything.",
          toolCallId,
          toolName: "automations.schedule",
        };
        return writeResult(
          await context.gate.run(
            request,
            async () => {
              const created = await context.create(built.request);
              return {
                message: `Scheduled "${created.name}": ${built.when}.${
                  created.nextRunAt
                    ? ` First run ${new Date(created.nextRunAt).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: context.timeZone })}.`
                    : ""
                } The person can pause or change it on the Automations screen.`,
              };
            },
            signal,
          ),
        );
      },
    },
  ];
}
