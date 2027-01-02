/**
 * Hermes-style closed-loop procedural skill learning for Teyrin.
 *
 * Captures reusable workflow refinements and voice/format preferences from
 * user corrections or successful multi-step runs, stores them as pending
 * proposals with a clean diff preview, and ONLY writes/patches a portable
 * `SKILL.md` file after explicit owner approval (Desktop or companion phone).
 *
 * Security invariants (AGENTS.md Rules 1, 2, 3):
 * - Proposals can never grant authority, alter permissions, enable tools, or
 *   bypass approvals (`canModifyPermissions: false`).
 * - Secrets (API keys, bearer tokens, private keys) are rejected before storage.
 * - No silent mutation of `<userData>/skills`: owner approval is mandatory.
 */
import { createHash, randomUUID } from "node:crypto";

import type { CanonicalScopeV2 } from "@teyrin/contracts" with {
  "resolution-mode": "import",
};
import type { LocalStateStore as LocalStateStoreType } from "@teyrin/local-state" with {
  "resolution-mode": "import",
};

import type {
  SkillRecordV1,
  SkillSaveInputV1,
  SkillsStudioService,
} from "./skills-studio.js";

export const SKILL_LEARNING_TABLE = "skill_learning_v1" as const;
export const SKILL_LEARNING_RESOURCE_ID = "state" as const;
export const MAX_SKILL_PROPOSALS = 100;
export const MAX_DISMISSED_FINGERPRINTS = 250;

export type SkillLearningProposalKindV1 = "create" | "patch";
export type SkillLearningProposalStatusV1 =
  "pending" | "approved" | "dismissed";
export type SkillLearningTriggerV1 =
  "user_correction" | "workflow_success" | "agent_proposal";

export interface SkillLearningProposalV1 {
  readonly id: string;
  readonly fingerprint: string;
  readonly kind: SkillLearningProposalKindV1;
  readonly targetSkillName: string;
  readonly title: string;
  readonly category: string;
  readonly description: string;
  readonly reason: string;
  readonly proposedContent: string;
  readonly diffPreview: string;
  readonly sourceConversationId?: string;
  readonly trigger: SkillLearningTriggerV1;
  readonly status: SkillLearningProposalStatusV1;
  readonly canModifyPermissions: false;
  readonly createdAt: string;
  readonly decidedAt?: string;
  readonly decidedBy?: string;
}

export interface SkillTelemetryRecordV1 {
  readonly skillName: string;
  readonly uses: number;
  readonly successes: number;
  readonly learnedPatchesApplied: number;
  readonly lastUsedAt: string;
}

interface PersistedSkillLearningStateV1 {
  readonly version: 1;
  readonly proposals: readonly SkillLearningProposalV1[];
  readonly dismissedFingerprints: readonly string[];
  readonly telemetry: Readonly<Record<string, SkillTelemetryRecordV1>>;
}

export interface ProposeSkillLearningInputV1 {
  readonly kind: SkillLearningProposalKindV1;
  readonly targetSkillName: string;
  readonly title?: string;
  readonly category?: string;
  readonly description?: string;
  readonly reason: string;
  readonly proposedContent: string;
  readonly sourceConversationId?: string;
  readonly trigger?: SkillLearningTriggerV1;
}

export interface SkillLearningApprovalResultV1 {
  readonly ok: boolean;
  readonly proposal?: SkillLearningProposalV1;
  readonly savedSkill?: SkillRecordV1;
  readonly error?: string;
}

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
const SECRET_PATTERN =
  /(?:sk-[a-zA-Z0-9]{16,}|ghp_[a-zA-Z0-9]{20,}|AIza[0-9A-Za-z_-]{25,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|Bearer\s+[A-Za-z0-9._-]{20,}|xox[baprs]-[A-Za-z0-9-]{16,})/u;
const PERMISSION_ESCALATION_PATTERN =
  /\b(?:bypass(?:ing)?\s+approval|skip\s+approval|disable\s+sandbox|grant\s+(?:yourself|all)\s+permissions|modify\s+permissions|auto[- ]?approve\s+(?:payments?|purchases?|delet(?:ion|es?)|sending))\b/iu;

/**
 * Patterns indicating the owner is teaching Teyrin a durable procedural rule,
 * voice preference, or workflow step to reuse in future runs.
 */
const CORRECTION_TRIGGER_RE =
  /\b(?:from now on|next time|going forward|in future|always remember to|whenever you (?:write|draft|build|check|prepare|run|create)|don'?t ever|never use|stop using|too salesy|less salesy|keep (?:my |the )?(?:tone|voice|emails?|posts?|drafts?|reports?|briefs?|pdfs?)|always include|make sure you always)\b/iu;

const ONE_OFF_NOISE_RE =
  /\b(?:proceed with|implement|fix this bug|run tests|commit|push|pull the latest|error 429|rate limit)\b/iu;

function normalizeSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 64);
}

function fingerprintFor(
  kind: SkillLearningProposalKindV1,
  targetSkillName: string,
  proposedContent: string,
): string {
  const normalized = proposedContent
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, 600);
  return createHash("sha256")
    .update(`${kind}:${targetSkillName.toLowerCase()}:${normalized}`)
    .digest("hex")
    .slice(0, 24);
}

function buildDiffPreview(
  kind: SkillLearningProposalKindV1,
  targetSkillName: string,
  proposedContent: string,
): string {
  const header =
    kind === "create"
      ? `+++ skills/${targetSkillName}/SKILL.md (new playbook · scope: global)`
      : `~~~ skills/${targetSkillName}/SKILL.md (+ learned refinement · preserves existing scope & enabled state)`;
  const lines = proposedContent
    .trim()
    .split(/\r?\n/u)
    .map((line) => `+ ${line}`);
  return [header, ...lines].join("\n");
}

function validateSafeLearningText(text: string, field: string): string {
  const cleaned = text.trim();
  if (!cleaned) {
    throw new TypeError(`${field} cannot be empty.`);
  }
  if (SECRET_PATTERN.test(cleaned)) {
    throw new TypeError(
      `${field} appears to contain a secret or credential and cannot be saved to a playbook.`,
    );
  }
  if (PERMISSION_ESCALATION_PATTERN.test(cleaned)) {
    throw new TypeError(
      `${field} cannot alter permissions, security boundaries, or approval requirements.`,
    );
  }
  return cleaned;
}

/**
 * Pure, deterministic detector that identifies durable procedural or voice
 * corrections from an owner's message when a skill was active (or when the
 * message clearly targets a repeatable business/admin/writing workflow).
 * Returns `undefined` for ordinary questions, one-off requests, or sensitive text.
 */
export function detectSkillLearningCandidateV1(input: {
  readonly userText: string;
  readonly activeSkillNames?: readonly string[];
  readonly conversationId?: string;
}): ProposeSkillLearningInputV1 | undefined {
  const raw = input.userText.trim();
  if (raw.length < 24 || raw.length > 900) return undefined;
  if (!CORRECTION_TRIGGER_RE.test(raw)) return undefined;
  if (ONE_OFF_NOISE_RE.test(raw)) return undefined;
  if (SECRET_PATTERN.test(raw) || PERMISSION_ESCALATION_PATTERN.test(raw)) {
    return undefined;
  }

  const active = (input.activeSkillNames ?? [])
    .map((name) => normalizeSlug(name))
    .filter((name) => name.length > 0);
  let targetSkillName: string | undefined;
  let title = "Learned Playbook Refinement";
  let category = "Learned";

  // Prefer explicit domain workflow matches first so an unrelated active skill
  // (e.g. code-review) never hijacks a marketing, brief, or follow-up rule.
  if (
    /\b(?:linkedin|outreach|marketing|post|newsletter|social|seo|blog|guide|copy|email(?:s)?)\b/iu.test(
      raw,
    )
  ) {
    targetSkillName = "weekly-marketing-prep";
    title = "Weekly Marketing & Outreach Pack";
    category = "Marketing";
  } else if (
    /\b(?:brief|morning|stripe|inbox|calendar|daily summary)\b/iu.test(raw)
  ) {
    targetSkillName = "morning-business-brief";
    title = "Morning Business Pulse";
    category = "Business Ops";
  } else if (
    /\b(?:scorecard|friday|kpi|weekly numbers|tracker)\b/iu.test(raw)
  ) {
    targetSkillName = "weekly-business-scorecard";
    title = "Weekly Business Scorecard";
    category = "Business Ops";
  } else if (/\b(?:follow[- ]?up|nudge|lead|quote|prospect)\b/iu.test(raw)) {
    targetSkillName = "follow-up-cadence";
    title = "Client & Lead Follow-Up Cadence";
    category = "Business Ops";
  } else if (
    /\b(?:pdf|proposal|report|business plan|brochure|document)\b/iu.test(raw)
  ) {
    targetSkillName = "executive-publication-pdf";
    title = "Publication-Grade Executive PDF";
    category = "Documents";
  } else if (active.length === 1) {
    targetSkillName = active[0];
  } else if (active.length > 1) {
    const rawLower = raw.toLowerCase();
    targetSkillName = active.find((slug) =>
      slug
        .split(/[-_]+/u)
        .filter((part) => part.length >= 4)
        .some((part) => rawLower.includes(part)),
    );
  }

  if (!targetSkillName) {
    return undefined;
  }

  const conciseRule = raw.replace(/\s+/gu, " ").trim().slice(0, 420);
  return {
    category,
    description: `Apply the owner's learned preference to ${targetSkillName}.`,
    kind: "patch",
    proposedContent: `- Owner preference: ${conciseRule}`,
    reason:
      "You shared a reusable preference or correction that can improve future runs of this playbook.",
    ...(input.conversationId
      ? { sourceConversationId: input.conversationId }
      : {}),
    targetSkillName,
    title,
    trigger: "user_correction",
  };
}

export class SkillLearningService {
  readonly #store: LocalStateStoreType;
  readonly #scope: CanonicalScopeV2;
  readonly #skillsStudio: Pick<SkillsStudioService, "list" | "save">;
  readonly #now: () => Date;
  #state: PersistedSkillLearningStateV1;

  public constructor(options: {
    readonly store: LocalStateStoreType;
    readonly scope: CanonicalScopeV2;
    readonly skillsStudio: Pick<SkillsStudioService, "list" | "save">;
    readonly now?: () => Date;
  }) {
    this.#store = options.store;
    this.#scope = options.scope;
    this.#skillsStudio = options.skillsStudio;
    this.#now = options.now ?? (() => new Date());
    this.#state = this.#load();
  }

  #load(): PersistedSkillLearningStateV1 {
    const record = this.#store.readCurrent<PersistedSkillLearningStateV1>(
      SKILL_LEARNING_TABLE,
      this.#scope,
      SKILL_LEARNING_RESOURCE_ID,
    );
    if (record?.payload && record.payload.version === 1) {
      return {
        dismissedFingerprints: Array.isArray(
          record.payload.dismissedFingerprints,
        )
          ? record.payload.dismissedFingerprints
          : [],
        proposals: Array.isArray(record.payload.proposals)
          ? record.payload.proposals
          : [],
        telemetry: record.payload.telemetry ?? {},
        version: 1,
      };
    }
    return {
      dismissedFingerprints: [],
      proposals: [],
      telemetry: {},
      version: 1,
    };
  }

  #save(next: PersistedSkillLearningStateV1): void {
    this.#state = next;
    this.#store.transaction((tx) => {
      tx.replaceCurrent({
        payload: next,
        resourceId: SKILL_LEARNING_RESOURCE_ID,
        scope: this.#scope,
        table: SKILL_LEARNING_TABLE,
      });
    });
  }

  public listProposals(options?: {
    readonly status?: SkillLearningProposalStatusV1;
  }): readonly SkillLearningProposalV1[] {
    this.#state = this.#load();
    const status = options?.status;
    return status
      ? this.#state.proposals.filter((p) => p.status === status)
      : [...this.#state.proposals];
  }

  public getPendingCount(): number {
    this.#state = this.#load();
    return this.#state.proposals.filter((p) => p.status === "pending").length;
  }

  public listTelemetry(): readonly SkillTelemetryRecordV1[] {
    this.#state = this.#load();
    return Object.values(this.#state.telemetry).sort((a, b) => b.uses - a.uses);
  }

  public recordSkillUse(skillName: string, succeeded = true): void {
    const slug = normalizeSlug(skillName);
    if (!slug) return;
    const current = this.#load();
    const prev = current.telemetry[slug];
    const nextRecord: SkillTelemetryRecordV1 = {
      lastUsedAt: this.#now().toISOString(),
      learnedPatchesApplied: prev?.learnedPatchesApplied ?? 0,
      skillName: slug,
      successes: (prev?.successes ?? 0) + (succeeded ? 1 : 0),
      uses: (prev?.uses ?? 0) + 1,
    };
    this.#save({
      ...current,
      telemetry: {
        ...current.telemetry,
        [slug]: nextRecord,
      },
    });
  }

  /**
   * Queues a pending skill creation or surgical patch for explicit owner
   * approval. Deduplicates identical pending or previously dismissed proposals.
   */
  public propose(input: ProposeSkillLearningInputV1): {
    readonly created: boolean;
    readonly proposal?: SkillLearningProposalV1;
  } {
    const current = this.#load();
    const targetSkillName = normalizeSlug(input.targetSkillName);
    if (!SLUG_RE.test(targetSkillName)) {
      throw new TypeError(
        "Playbook name must use lowercase letters, digits, hyphens, or underscores.",
      );
    }
    const kind: SkillLearningProposalKindV1 =
      input.kind === "create" ? "create" : "patch";
    const proposedContent = validateSafeLearningText(
      input.proposedContent,
      "Playbook refinement",
    ).slice(0, 8_000);
    const reason = validateSafeLearningText(
      input.reason,
      "Learning reason",
    ).slice(0, 400);
    const fingerprint = fingerprintFor(kind, targetSkillName, proposedContent);

    if (current.dismissedFingerprints.includes(fingerprint)) {
      return { created: false };
    }
    const existingPending = current.proposals.find(
      (p) => p.fingerprint === fingerprint && p.status === "pending",
    );
    if (existingPending) {
      return { created: false, proposal: existingPending };
    }

    const nowIso = this.#now().toISOString();
    const proposal: SkillLearningProposalV1 = {
      canModifyPermissions: false,
      category: (input.category?.trim() || "Learned").slice(0, 48),
      createdAt: nowIso,
      description: (
        input.description?.trim() ||
        `Learned procedural update for ${targetSkillName}.`
      ).slice(0, 240),
      diffPreview: buildDiffPreview(kind, targetSkillName, proposedContent),
      fingerprint,
      id: `skl_${randomUUID().replace(/-/gu, "").slice(0, 12)}`,
      kind,
      proposedContent,
      reason,
      ...(input.sourceConversationId
        ? { sourceConversationId: input.sourceConversationId }
        : {}),
      status: "pending",
      targetSkillName,
      title: (input.title?.trim() || targetSkillName).slice(0, 100),
      trigger: input.trigger ?? "agent_proposal",
    };

    const nextProposals = [proposal, ...current.proposals].slice(
      0,
      MAX_SKILL_PROPOSALS,
    );
    this.#save({
      ...current,
      proposals: nextProposals,
    });
    return { created: true, proposal };
  }

  /**
   * Owner-approved execution: writes or surgically patches `<userData>/skills/<slug>/SKILL.md`
   * via SkillsStudioService (refusing silent overwrites on `create` collisions and
   * preserving existing `enabled` and `scope` when patching).
   */
  public async approveProposal(
    proposalId: string,
    options?: {
      readonly actor?: string;
      readonly editedContent?: string;
    },
  ): Promise<SkillLearningApprovalResultV1> {
    const current = this.#load();
    const cleanId = proposalId.trim();
    const index = current.proposals.findIndex((p) => p.id === cleanId);
    if (index === -1) {
      return { error: "This playbook suggestion was not found.", ok: false };
    }
    const proposal = current.proposals[index]!;
    if (proposal.status === "approved") {
      return {
        error: "This playbook suggestion was already approved.",
        ok: false,
        proposal,
      };
    }
    if (proposal.status === "dismissed") {
      return {
        error: "This playbook suggestion was already dismissed.",
        ok: false,
        proposal,
      };
    }

    const finalContent = options?.editedContent
      ? validateSafeLearningText(
          options.editedContent,
          "Edited playbook content",
        ).slice(0, 8_000)
      : proposal.proposedContent;

    const existingSkills = await this.#skillsStudio.list();
    const existing = existingSkills.find(
      (s) =>
        s.source !== "workspace" &&
        s.name.toLowerCase() === proposal.targetSkillName.toLowerCase(),
    );

    if (proposal.kind === "create" && existing) {
      return {
        error: `A playbook named "${existing.name}" already exists. Refusing to overwrite it silently.`,
        ok: false,
        proposal,
      };
    }

    if (proposal.kind === "patch" && !existing) {
      return {
        error: `Target playbook "${proposal.targetSkillName}" no longer exists and cannot be patched.`,
        ok: false,
        proposal,
      };
    }

    const dateStamp = this.#now().toISOString().slice(0, 10);
    let saveInput: SkillSaveInputV1;

    if (existing && proposal.kind === "patch") {
      const marker = "## Learned Refinements";
      const nextBody = existing.body.includes(marker)
        ? `${existing.body.trimEnd()}\n\n### Updated ${dateStamp}\n${finalContent}`
        : `${existing.body.trimEnd()}\n\n${marker}\n\n### Updated ${dateStamp}\n${finalContent}`;
      saveInput = {
        body: nextBody,
        category: existing.category,
        description: existing.description,
        enabled: existing.enabled === false ? false : true,
        inputs: existing.inputs,
        ...(existing.mode ? { mode: existing.mode } : {}),
        name: existing.name,
        ...(existing.requestedTools
          ? { requestedTools: existing.requestedTools }
          : {}),
        ...(existing.scope ? { scope: existing.scope } : {}),
        slashCommand: existing.slashCommand,
        title: existing.title,
        version: (existing.version ?? 1) + 1,
      };
    } else {
      saveInput = {
        body: finalContent,
        category: proposal.category,
        description: proposal.description,
        enabled: true,
        inputs: [],
        mode: "ask",
        name: proposal.targetSkillName,
        scope: "global",
        slashCommand: `/${proposal.targetSkillName}`,
        title: proposal.title,
        version: 1,
      };
    }

    const savedSkill = await this.#skillsStudio.save(saveInput);
    const freshAfterSave = this.#load();
    const freshIndex = freshAfterSave.proposals.findIndex(
      (p) => p.id === cleanId,
    );
    const nowIso = this.#now().toISOString();
    const decided: SkillLearningProposalV1 = {
      ...proposal,
      decidedAt: nowIso,
      decidedBy: options?.actor ?? "owner",
      proposedContent: finalContent,
      status: "approved",
    };

    const nextProposals = [...freshAfterSave.proposals];
    if (freshIndex >= 0) {
      nextProposals[freshIndex] = decided;
    }

    const prevTel = freshAfterSave.telemetry[savedSkill.name];
    const nextTel: SkillTelemetryRecordV1 = {
      lastUsedAt: prevTel?.lastUsedAt ?? nowIso,
      learnedPatchesApplied: (prevTel?.learnedPatchesApplied ?? 0) + 1,
      skillName: savedSkill.name,
      successes: prevTel?.successes ?? 0,
      uses: prevTel?.uses ?? 0,
    };

    this.#save({
      ...freshAfterSave,
      proposals: nextProposals,
      telemetry: {
        ...freshAfterSave.telemetry,
        [savedSkill.name]: nextTel,
      },
    });
    return { ok: true, proposal: decided, savedSkill };
  }

  public dismissProposal(
    proposalId: string,
    actor = "owner",
  ): { readonly ok: boolean; readonly proposal?: SkillLearningProposalV1 } {
    const current = this.#load();
    const cleanId = proposalId.trim();
    const index = current.proposals.findIndex((p) => p.id === cleanId);
    if (index === -1) return { ok: false };
    const proposal = current.proposals[index]!;
    if (proposal.status === "approved") {
      // Never overwrite an already-approved proposal with a late dismiss.
      return { ok: false, proposal };
    }
    const decided: SkillLearningProposalV1 = {
      ...proposal,
      decidedAt: this.#now().toISOString(),
      decidedBy: actor,
      status: "dismissed",
    };
    const nextProposals = [...current.proposals];
    nextProposals[index] = decided;
    const nextDismissed = [
      proposal.fingerprint,
      ...current.dismissedFingerprints.filter(
        (fp) => fp !== proposal.fingerprint,
      ),
    ].slice(0, MAX_DISMISSED_FINGERPRINTS);
    this.#save({
      ...current,
      dismissedFingerprints: nextDismissed,
      proposals: nextProposals,
    });
    return { ok: true, proposal: decided };
  }
}
