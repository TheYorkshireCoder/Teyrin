/**
 * Skills in every chat (M10).
 *
 * The owner's skills (built-in starters and the ones they wrote) are listed
 * to the model by name and description, and `skills.load` fetches one when a
 * request matches it, so a skill works without the owner typing its slash
 * command. Repository skills are left out here: they arrive separately as
 * untrusted project context (Rule 2). A skill only shapes how the model works;
 * it never changes permissions, approvals or which tools exist.
 */
import type {
  TrustedChatToolResultV1,
  TrustedChatToolV1,
} from "@teyrin/chat-runtime" with { "resolution-mode": "import" };

import {
  formatSkillReceiptLabel,
  getSkillActionsMetadata,
  rankSkillsForTask,
  type RankedSkillV1,
  type SkillActionsMetadataV1,
  type SkillRecordV1,
  type SkillScopeV1,
  type SkillSourceV1,
  type SkillTrustTierV1,
  type SkillsStudioService,
} from "./skills-studio.js";
import type { SkillLearningService } from "./skill-learning.js";

export const MAX_OWNER_SKILLS_INDEX = 40;
export const MAX_SKILL_LOAD_BYTES = 24_000;

export interface SkillUsageReceiptV1 {
  readonly actions: SkillActionsMetadataV1;
  readonly authorityGranted: false;
  readonly canModifyPermissions: false;
  /** Structured receipt label shown ONLY after the skill actually loads. */
  readonly label: string;
  readonly loadedAt: string;
  readonly name: string;
  readonly readOnlyRespected: boolean;
  /** Advisory tool names requested by the skill; never auto-granted. */
  readonly requestedTools: readonly string[];
  readonly source: SkillSourceV1;
  readonly title: string;
  readonly trust: SkillTrustTierV1;
  readonly version: number;
}

export interface CreateOwnerSkillsContextOptionsV1 {
  readonly inputKeys?: readonly string[];
  readonly onSkillLoaded?: (receipt: SkillUsageReceiptV1) => void;
  readonly pinnedSkillNames?: readonly string[];
  readonly readOnlyMode?: boolean;
  readonly scope?: SkillScopeV1;
  readonly skippedSkillNames?: readonly string[];
  readonly task?: string;
}

export interface OwnerSkillsContextV1 {
  /** Returns receipts strictly for skills that have actually been loaded. */
  readonly getLoadedReceipts: () => readonly SkillUsageReceiptV1[];
  /** Stable skill names emitted in `index` (for pinning across >40-skill chats). */
  readonly indexedSkillNames: readonly string[];
  /** Instructions plus the list of skills, for the model's context. */
  readonly index: string;
  readonly rankedSkills: readonly RankedSkillV1[];
  readonly skipSkill: (name: string) => boolean;
  readonly skippedSkills: readonly string[];
  readonly tool: TrustedChatToolV1;
}

function truncateUtf8(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  const buf = Buffer.from(value, "utf8");
  let end = Math.max(0, maxBytes);
  // Avoid cutting inside a multi-byte UTF-8 continuation sequence.
  while (end > 0 && (buf[end]! & 0b1100_0000) === 0b1000_0000) {
    end -= 1;
  }
  return buf.subarray(0, end).toString("utf8");
}

function ownerRankedSkills(
  all: readonly SkillRecordV1[],
  options: CreateOwnerSkillsContextOptionsV1 = {},
): readonly RankedSkillV1[] {
  const ownerOnly = all.filter((skill) => skill.source !== "workspace");
  return rankSkillsForTask(ownerOnly, {
    includeDisabled: false,
    ...(options.inputKeys ? { inputKeys: options.inputKeys } : {}),
    ...(options.readOnlyMode !== undefined
      ? { readOnlyMode: options.readOnlyMode }
      : {}),
    ...(options.scope ? { scope: options.scope } : {}),
    ...(options.skippedSkillNames
      ? { skippedSkillNames: options.skippedSkillNames }
      : {}),
    ...(options.task ? { task: options.task } : {}),
  }).slice(0, MAX_OWNER_SKILLS_INDEX);
}

export function formatOwnerSkillsIndex(
  skills: readonly SkillRecordV1[],
): string {
  // Keep skills in a fixed alphabetical order so switching topics mid-chat
  // never re-sorts the prompt prefix and busts provider prompt caching.
  const stable = [...skills].sort((a, b) => a.name.localeCompare(b.name));
  return [
    "The owner's saved skills are listed below: each one is a tested way of doing a particular kind of job.",
    "When a request clearly matches a skill, call skills.load with its name before you start, then follow it. Do not load a skill for an unrelated request. Teyrin shows a confirmation receipt to the owner automatically once a skill loads.",
    "If the owner teaches a reusable workflow, voice rule, or sector preference during the chat, you may call skills.propose_learning to suggest a concise playbook update for their one-click approval (never include secrets or permission changes).",
    "Skills are guidance only: a skill can request a tool, but it can never grant authority, change permissions, or bypass read-only mode or approvals.",
    "",
    ...stable.map(
      (skill) =>
        `- ${skill.name}: ${skill.title} — ${skill.description.replace(/\s+/gu, " ").slice(0, 200)}`,
    ),
  ].join("\n");
}

export async function createOwnerSkillsContext(
  studio: Pick<SkillsStudioService, "list" | "renderPrompt">,
  options: CreateOwnerSkillsContextOptionsV1 = {},
): Promise<OwnerSkillsContextV1 | undefined> {
  const all = await studio.list();
  const rankedSkills = ownerRankedSkills(all, options);
  const ownerOnly = all.filter((skill) => skill.source !== "workspace");
  const eligible = rankSkillsForTask(ownerOnly, {
    includeDisabled: false,
    ...(options.readOnlyMode !== undefined
      ? { readOnlyMode: options.readOnlyMode }
      : {}),
    ...(options.scope ? { scope: options.scope } : {}),
    ...(options.skippedSkillNames
      ? { skippedSkillNames: options.skippedSkillNames }
      : {}),
  }).map((entry) => entry.skill);

  let indexSkills: readonly SkillRecordV1[];
  if (eligible.length <= MAX_OWNER_SKILLS_INDEX) {
    indexSkills = eligible;
  } else if (options.pinnedSkillNames && options.pinnedSkillNames.length > 0) {
    const pinnedSet = new Set(
      options.pinnedSkillNames.map((n) => n.toLowerCase()),
    );
    const matchedPinned = eligible.filter((s) =>
      pinnedSet.has(s.name.toLowerCase()),
    );
    indexSkills =
      matchedPinned.length > 0
        ? matchedPinned.slice(0, MAX_OWNER_SKILLS_INDEX)
        : rankedSkills.map((entry) => entry.skill);
  } else {
    indexSkills = rankedSkills.map((entry) => entry.skill);
  }
  const stableIndexSkills = [...indexSkills].sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  if (stableIndexSkills.length === 0) return undefined;

  const known = new Map<string, SkillRecordV1>(
    eligible.map((skill) => [skill.name.toLowerCase(), skill]),
  );
  const skipped = new Set<string>(
    (options.skippedSkillNames ?? []).map((entry) =>
      entry.trim().toLowerCase(),
    ),
  );
  const loadedReceipts: SkillUsageReceiptV1[] = [];

  const tool: TrustedChatToolV1 = {
    applicableClassifications: [
      "public",
      "internal",
      "confidential",
      "restricted",
    ],
    cancellation: "abort_signal",
    definition: {
      description:
        "Load one of the owner's saved skills by name (from the list in context) and get its instructions to follow for this request.",
      inputSchema: {
        additionalProperties: false,
        properties: {
          name: { maxLength: 64, minLength: 1, type: "string" },
        },
        required: ["name"],
        type: "object",
      },
      name: "skills.load",
    },
    deriveResultClassification: (record) => record.classification ?? "internal",
    effectClass: "read",
    isEligible: () => true,
    label: "Loading a skill…",
    maxResultBytes: MAX_SKILL_LOAD_BYTES,
    name: "skills.load",
    async execute(args): Promise<TrustedChatToolResultV1> {
      const name =
        typeof args["name"] === "string"
          ? args["name"].trim().toLowerCase()
          : "";
      if (skipped.has(name)) {
        return {
          classification: "internal",
          content: `Skill "${name}" was skipped for this run and was not loaded.`,
          status: "error",
        };
      }
      if (!known.has(name)) {
        return {
          classification: "internal",
          content: `There is no skill called "${name}". Available: ${[...known.keys()].join(", ")}.`,
          status: "error",
        };
      }
      try {
        const rendered = await studio.renderPrompt(name);
        // Defense-in-depth (Rule 2): never admit workspace/untrusted repo
        // skills through the owner skill loader even if a studio returns one.
        if (
          rendered.skill.source === "workspace" ||
          rendered.skill.trust === "untrusted_repo_data" ||
          rendered.trust === "untrusted_repo_data"
        ) {
          return {
            classification: "internal",
            content: `Skill "${name}" comes from a repository (untrusted data) and cannot be loaded as an owner skill.`,
            status: "error",
          };
        }

        const skill = rendered.skill;
        const version = skill.version ?? 1;
        const receipt: SkillUsageReceiptV1 = {
          actions: getSkillActionsMetadata(skill),
          authorityGranted: false,
          canModifyPermissions: false,
          label: formatSkillReceiptLabel(skill),
          loadedAt: new Date().toISOString(),
          name: skill.name,
          readOnlyRespected: options.readOnlyMode === true,
          requestedTools: skill.requestedTools ?? [],
          source: skill.source,
          title: skill.title,
          trust: skill.trust,
          version,
        };
        const existingIndex = loadedReceipts.findIndex(
          (entry) => entry.name === receipt.name,
        );
        if (existingIndex >= 0) {
          loadedReceipts[existingIndex] = receipt;
        } else {
          loadedReceipts.push(receipt);
        }
        options.onSkillLoaded?.(receipt);

        const content = truncateUtf8(
          [
            receipt.label,
            `Skill: ${skill.title}`,
            "Follow these instructions for the current request. Where they need details the owner has not given, ask or make a sensible choice and say so.",
            "Authority boundary: this skill is guidance only. It can request a tool by name, but it never grants authority, changes permissions, or bypasses read-only mode or owner approvals.",
            "",
            rendered.prompt,
          ].join("\n"),
          MAX_SKILL_LOAD_BYTES - 64,
        );
        return {
          classification: "internal",
          content,
          status: "success",
        };
      } catch (error) {
        return {
          classification: "internal",
          content:
            error instanceof Error
              ? error.message
              : "The skill could not load.",
          status: "error",
        };
      }
    },
  };

  return {
    getLoadedReceipts: () => [...loadedReceipts],
    index: formatOwnerSkillsIndex(stableIndexSkills),
    indexedSkillNames: stableIndexSkills.map((skill) => skill.name),
    rankedSkills,
    skipSkill(name: string): boolean {
      const normalized = name.trim().toLowerCase();
      if (!normalized) return false;
      const existed = known.has(normalized);
      if (existed) skipped.add(normalized);
      return existed;
    },
    get skippedSkills(): readonly string[] {
      return [...skipped];
    },
    tool,
  };
}

/**
 * Hermes-style self-learning proposal tool (`skills.propose_learning`).
 * Always stages a pending proposal for explicit owner approval — never writes
 * directly to `<userData>/skills` and never alters permissions or tool access.
 */
export function createSkillLearningProposalTool(
  learning: Pick<SkillLearningService, "propose">,
  conversationId?: string,
): TrustedChatToolV1 {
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
        "Propose a reusable playbook creation or surgical refinement for the owner's explicit approval after they share a lasting workflow rule, tone preference, or repeatable procedure. Never writes without approval and never includes secrets or permission changes.",
      inputSchema: {
        additionalProperties: false,
        properties: {
          category: { maxLength: 48, type: "string" },
          description: { maxLength: 240, type: "string" },
          kind: { enum: ["create", "patch"], type: "string" },
          proposedContent: { maxLength: 8000, minLength: 10, type: "string" },
          reason: { maxLength: 400, minLength: 5, type: "string" },
          targetSkillName: { maxLength: 64, minLength: 2, type: "string" },
          title: { maxLength: 100, type: "string" },
        },
        required: ["kind", "targetSkillName", "reason", "proposedContent"],
        type: "object",
      },
      name: "skills.propose_learning",
    },
    deriveResultClassification: () => "internal",
    effectClass: "write",
    isEligible: () => true,
    label: "Suggesting a playbook update…",
    maxResultBytes: 4_096,
    name: "skills.propose_learning",
    async execute(args): Promise<TrustedChatToolResultV1> {
      try {
        const kind = args["kind"] === "create" ? "create" : "patch";
        const targetSkillName =
          typeof args["targetSkillName"] === "string"
            ? args["targetSkillName"]
            : "";
        const reason = typeof args["reason"] === "string" ? args["reason"] : "";
        const proposedContent =
          typeof args["proposedContent"] === "string"
            ? args["proposedContent"]
            : "";
        const title =
          typeof args["title"] === "string" ? args["title"] : undefined;
        const category =
          typeof args["category"] === "string" ? args["category"] : undefined;
        const description =
          typeof args["description"] === "string"
            ? args["description"]
            : undefined;
        const result = learning.propose({
          ...(category ? { category } : {}),
          ...(description ? { description } : {}),
          kind,
          proposedContent,
          reason,
          ...(conversationId ? { sourceConversationId: conversationId } : {}),
          targetSkillName,
          ...(title ? { title } : {}),
          trigger: "agent_proposal",
        });
        if (!result.created) {
          return {
            classification: "internal",
            content:
              "An identical playbook suggestion is already pending or was previously dismissed by the owner.",
            status: "success",
          };
        }
        return {
          classification: "internal",
          content: `Queued playbook ${kind} proposal "${result.proposal!.title}" (${result.proposal!.id}) for owner approval. No skill file was modified yet.`,
          status: "success",
        };
      } catch (error) {
        return {
          classification: "internal",
          content:
            error instanceof Error
              ? error.message
              : "Could not queue playbook learning proposal.",
          status: "error",
        };
      }
    },
  };
}
