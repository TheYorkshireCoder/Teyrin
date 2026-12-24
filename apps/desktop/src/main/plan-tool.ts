import type {
  TrustedChatToolResultV1,
  TrustedChatToolV1,
} from "@teyrin/chat-runtime" with { "resolution-mode": "import" };

export const PLAN_TOOL_NAME = "plan.update";
export const MAX_PLAN_STEPS = 10;
export const MAX_PLAN_STEP_CHARS = 70;
/** Room for a full plan, so the saved copy is never cut mid-step. */
export const PLAN_PREVIEW_CHARS = 1_800;

const STATUSES = ["pending", "in_progress", "done"] as const;

/**
 * Lets a model show the owner its plan and tick it off as it goes. It changes
 * nothing but the display: the chat draws the newest call, so there is no
 * state here to keep or restore.
 */
export function planUpdateTool(): TrustedChatToolV1 {
  return {
    applicableClassifications: [
      "public",
      "internal",
      "confidential",
      "restricted",
    ],
    cancellation: "abort_signal",
    definition: {
      description:
        "Show the owner a short live plan and tick it off. Use it for work with three or more steps, sending the whole list each time: once at the start, then as each step finishes. Always send it in the same turn as other tool calls, never alone. Keep titles short and in plain words, with at most one step in_progress.",
      inputSchema: {
        additionalProperties: false,
        properties: {
          steps: {
            items: {
              additionalProperties: false,
              properties: {
                status: { enum: [...STATUSES], type: "string" },
                title: {
                  maxLength: MAX_PLAN_STEP_CHARS,
                  minLength: 1,
                  type: "string",
                },
              },
              required: ["title", "status"],
              type: "object",
            },
            maxItems: MAX_PLAN_STEPS,
            minItems: 1,
            type: "array",
          },
        },
        required: ["steps"],
        type: "object",
      },
      name: PLAN_TOOL_NAME,
    },
    deriveResultClassification: (record) => record.classification ?? "internal",
    effectClass: "read",
    isEligible: () => true,
    label: "Updating the plan…",
    maxResultBytes: 1_024,
    name: PLAN_TOOL_NAME,
    async execute(args): Promise<TrustedChatToolResultV1> {
      const steps = Array.isArray(args["steps"]) ? args["steps"] : [];
      const done = steps.filter(
        (step) =>
          step !== null &&
          typeof step === "object" &&
          !Array.isArray(step) &&
          step["status"] === "done",
      ).length;
      return {
        classification: "internal",
        content: `Plan shown: ${done} of ${steps.length} done.`,
        status: "success",
      };
    },
  };
}
