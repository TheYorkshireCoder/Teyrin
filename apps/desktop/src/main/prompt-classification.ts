import type { DataClassification } from "@teyrin/contracts" with {
  "resolution-mode": "import",
};

export interface PromptClassificationDecision {
  readonly classification: DataClassification;
  readonly reasonCode:
    | "explicit_confidential"
    | "explicit_restricted"
    | "large_pasted_material"
    | "main_default"
    | "user_raised";
}

const RESTRICTED_SIGNAL =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token|password|bearer|client[-_ ]?secret)\s*[:=]\s*\S+/i;
const CONFIDENTIAL_SIGNAL =
  /\b(confidential|commercial[- ]in[- ]confidence|do not share|under nda|privileged|personal health|medical record|payroll|settlement proposal|private client|internal only)\b/i;

/**
 * Trusted-main conservative classifier for text typed or pasted by the user.
 * A renderer hint may only raise the classification; it can never lower an
 * automated decision. Keyword absence is not treated as proof of public data.
 */
export function classifyUserPrompt(
  prompt: string,
  requested?: Exclude<DataClassification, "public">,
): PromptClassificationDecision {
  const automatic = automaticClassification(prompt);
  const classification = requested
    ? higherClassification(automatic.classification, requested)
    : automatic.classification;
  return classification !== automatic.classification
    ? { classification, reasonCode: "user_raised" }
    : automatic;
}

function higherClassification(
  left: DataClassification,
  right: DataClassification,
): DataClassification {
  const rank: Readonly<Record<DataClassification, number>> = {
    confidential: 2,
    internal: 1,
    public: 0,
    restricted: 3,
  };
  return rank[right] > rank[left] ? right : left;
}

export const LARGE_PASTE_CHAR_THRESHOLD = 12_000;
export const LARGE_PASTE_LINE_THRESHOLD = 120;

export function describePromptClassificationReason(
  reasonCode: PromptClassificationDecision["reasonCode"],
  classification: DataClassification = "confidential",
): string {
  switch (reasonCode) {
    case "explicit_restricted":
      return "contains restricted credential or secret material";
    case "explicit_confidential":
      return "contains confidential keywords";
    case "large_pasted_material":
      return "large pasted content";
    case "user_raised":
      return classification === "restricted"
        ? "marked Restricted by you"
        : "marked Confidential by you";
    case "main_default":
      return "default workspace policy";
  }
}

function automaticClassification(prompt: string): PromptClassificationDecision {
  if (RESTRICTED_SIGNAL.test(prompt)) {
    return {
      classification: "restricted",
      reasonCode: "explicit_restricted",
    };
  }
  if (CONFIDENTIAL_SIGNAL.test(prompt)) {
    return {
      classification: "confidential",
      reasonCode: "explicit_confidential",
    };
  }
  if (
    prompt.length >= LARGE_PASTE_CHAR_THRESHOLD ||
    prompt.split(/\r?\n/u).length >= LARGE_PASTE_LINE_THRESHOLD
  ) {
    return {
      classification: "confidential",
      reasonCode: "large_pasted_material",
    };
  }
  return { classification: "internal", reasonCode: "main_default" };
}
