import type { MainIpcContext } from "./main-context.js";
import {
  requireIdentifier,
  requireRecord,
  requireText,
} from "./main-ipc-validation.js";
import type {
  CreatePersistentAgentInput,
  PersistentAgentBudgetView,
  PersistentAgentMemoryScope,
  PersistentAgentRoleTemplateId,
  PersistentAgentTriggerKind,
  PersistentAgentTriggerView,
  UpdatePersistentAgentInput,
} from "./persistent-agents.js";

const VALID_ROLE_TEMPLATES = new Set<string>([
  "chief_of_staff",
  "personal_assistant",
  "marketing_manager",
  "sales_outreach",
  "operations_admin",
  "engineering_lead",
  "research_scientist",
  "business_analyst",
  "qa_director",
  "custom",
]);

const VALID_MEMORY_SCOPES = new Set<string>([
  "agent_private",
  "project",
  "user_private",
]);

const VALID_TRIGGER_KINDS = new Set<string>([
  "manual",
  "schedule",
  "heartbeat_email",
  "heartbeat_calendar",
  "heartbeat_github",
  "heartbeat_web",
  "heartbeat_follow_ups",
  "heartbeat_business",
]);

function optionalAgentId(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  return requireIdentifier(value, "agentId");
}

function optionalString(
  value: unknown,
  label: string,
  maxLength: number,
): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || value.length > maxLength) {
    throw new TypeError(`${label} must be a string up to ${maxLength} chars.`);
  }
  return value;
}

function optionalStringArray(
  value: unknown,
  label: string,
  maxItems: number,
): readonly string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length > maxItems) {
    throw new TypeError(
      `${label} must be an array of at most ${maxItems} items.`,
    );
  }
  return value.map((item) => {
    if (typeof item !== "string" || item.trim().length === 0) {
      throw new TypeError(`${label} entries must be non-empty strings.`);
    }
    return item.trim();
  });
}

function optionalBudgetPatch(
  value: unknown,
): Partial<PersistentAgentBudgetView> | undefined {
  if (value === undefined || value === null) return undefined;
  const record = requireRecord(value);
  const out: {
    maxCostUsdCentsPerDay?: number;
    maxCostUsdCentsPerRun?: number;
    maxRunsPerDay?: number;
  } = {};
  for (const key of [
    "maxCostUsdCentsPerRun",
    "maxCostUsdCentsPerDay",
    "maxRunsPerDay",
  ] as const) {
    const raw = record[key];
    if (raw === undefined || raw === null) continue;
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
      throw new TypeError(
        `budget.${key} must be a non-negative finite number.`,
      );
    }
    out[key] = raw;
  }
  return out;
}

function optionalTriggers(
  value: unknown,
): readonly PersistentAgentTriggerView[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length > 16) {
    throw new TypeError("triggers must be an array of at most 16 items.");
  }
  return value.map((entry) => {
    const record = requireRecord(entry);
    const id = requireIdentifier(record["id"], "trigger.id");
    const kind = record["kind"];
    if (typeof kind !== "string" || !VALID_TRIGGER_KINDS.has(kind)) {
      throw new TypeError("trigger.kind is invalid.");
    }
    if (typeof record["enabled"] !== "boolean") {
      throw new TypeError("trigger.enabled must be a boolean.");
    }
    const cooldown = record["cooldownMinutes"];
    if (
      typeof cooldown !== "number" ||
      !Number.isFinite(cooldown) ||
      cooldown < 0
    ) {
      throw new TypeError(
        "trigger.cooldownMinutes must be a non-negative number.",
      );
    }
    const scheduleId =
      record["scheduleId"] !== undefined && record["scheduleId"] !== null
        ? requireIdentifier(record["scheduleId"], "trigger.scheduleId")
        : undefined;
    const lastTriggeredAt =
      typeof record["lastTriggeredAt"] === "string"
        ? record["lastTriggeredAt"]
        : undefined;
    return {
      id,
      kind: kind as PersistentAgentTriggerKind,
      enabled: record["enabled"],
      cooldownMinutes: cooldown,
      ...(scheduleId !== undefined ? { scheduleId } : {}),
      ...(lastTriggeredAt !== undefined ? { lastTriggeredAt } : {}),
    };
  });
}

function optionalModelPreference(
  value: unknown,
): { readonly providerId: string; readonly modelId: string } | undefined {
  if (value === undefined || value === null) return undefined;
  const record = requireRecord(value);
  return {
    providerId: requireText(record["providerId"], "modelPreference.providerId"),
    modelId: requireText(record["modelId"], "modelPreference.modelId"),
  };
}

function parseSharedAgentFields(
  record: Record<string, unknown>,
): Omit<UpdatePersistentAgentInput, "name" | "roleTemplate" | "status"> {
  const purpose = optionalString(record["purpose"], "purpose", 2_000);
  const instructions = optionalString(
    record["instructions"],
    "instructions",
    16_000,
  );
  const responsibilities = optionalStringArray(
    record["responsibilities"],
    "responsibilities",
    32,
  );
  const nonGoals = optionalStringArray(record["nonGoals"], "nonGoals", 32);
  const assignedProjectIds = optionalStringArray(
    record["assignedProjectIds"],
    "assignedProjectIds",
    32,
  );
  const permittedFolderIds = optionalStringArray(
    record["permittedFolderIds"],
    "permittedFolderIds",
    32,
  );
  const approvedTools = optionalStringArray(
    record["approvedTools"],
    "approvedTools",
    64,
  );
  const rawScope = record["memoryScope"];
  if (
    rawScope !== undefined &&
    rawScope !== null &&
    (typeof rawScope !== "string" || !VALID_MEMORY_SCOPES.has(rawScope))
  ) {
    throw new TypeError("memoryScope is invalid.");
  }
  const sharedProjectMemoryIds = optionalStringArray(
    record["sharedProjectMemoryIds"],
    "sharedProjectMemoryIds",
    32,
  );
  const budget = optionalBudgetPatch(record["budget"]);
  const rawDepth = record["maxDelegationDepth"];
  if (
    rawDepth !== undefined &&
    rawDepth !== null &&
    (typeof rawDepth !== "number" || !Number.isFinite(rawDepth) || rawDepth < 0)
  ) {
    throw new TypeError("maxDelegationDepth must be a non-negative number.");
  }
  const triggers = optionalTriggers(record["triggers"]);
  const modelPreference = optionalModelPreference(record["modelPreference"]);

  return {
    ...(purpose !== undefined ? { purpose } : {}),
    ...(instructions !== undefined ? { instructions } : {}),
    ...(responsibilities !== undefined ? { responsibilities } : {}),
    ...(nonGoals !== undefined ? { nonGoals } : {}),
    ...(assignedProjectIds !== undefined ? { assignedProjectIds } : {}),
    ...(permittedFolderIds !== undefined ? { permittedFolderIds } : {}),
    ...(approvedTools !== undefined ? { approvedTools } : {}),
    ...(rawScope !== undefined && rawScope !== null
      ? { memoryScope: rawScope as PersistentAgentMemoryScope }
      : {}),
    ...(sharedProjectMemoryIds !== undefined ? { sharedProjectMemoryIds } : {}),
    ...(budget !== undefined ? { budget } : {}),
    ...(rawDepth !== undefined && rawDepth !== null
      ? { maxDelegationDepth: rawDepth }
      : {}),
    ...(triggers !== undefined ? { triggers } : {}),
    ...(modelPreference !== undefined ? { modelPreference } : {}),
  };
}

function validateCreateAgentInput(input: unknown): CreatePersistentAgentInput {
  const record = requireRecord(input);
  const name = requireText(record["name"], "agent name");
  const roleTemplate = record["roleTemplate"];
  if (
    typeof roleTemplate !== "string" ||
    !VALID_ROLE_TEMPLATES.has(roleTemplate)
  ) {
    throw new TypeError("roleTemplate is invalid.");
  }
  return {
    name,
    roleTemplate: roleTemplate as PersistentAgentRoleTemplateId,
    ...parseSharedAgentFields(record),
  };
}

function validateUpdateAgentInput(patch: unknown): UpdatePersistentAgentInput {
  const record = requireRecord(patch);
  const name =
    record["name"] !== undefined && record["name"] !== null
      ? requireText(record["name"], "agent name")
      : undefined;
  const roleTemplate = record["roleTemplate"];
  if (
    roleTemplate !== undefined &&
    roleTemplate !== null &&
    (typeof roleTemplate !== "string" ||
      !VALID_ROLE_TEMPLATES.has(roleTemplate))
  ) {
    throw new TypeError("roleTemplate is invalid.");
  }
  const status = record["status"];
  if (
    status !== undefined &&
    status !== null &&
    status !== "active" &&
    status !== "paused"
  ) {
    throw new TypeError("status must be 'active' or 'paused'.");
  }
  return {
    ...(name !== undefined ? { name } : {}),
    ...(roleTemplate !== undefined && roleTemplate !== null
      ? { roleTemplate: roleTemplate as PersistentAgentRoleTemplateId }
      : {}),
    ...(status !== undefined && status !== null ? { status } : {}),
    ...parseSharedAgentFields(record),
  };
}

function validateAddMemoryInput(input: unknown): {
  readonly content: string;
  readonly projectId?: string;
} {
  const record = requireRecord(input);
  const content = requireText(record["content"], "memory content");
  const projectId =
    record["projectId"] !== undefined &&
    record["projectId"] !== null &&
    record["projectId"] !== ""
      ? requireIdentifier(record["projectId"], "projectId")
      : undefined;
  return {
    content,
    ...(projectId !== undefined ? { projectId } : {}),
  };
}

function validateDelegateInput(input: unknown): {
  readonly parentAgentId: string;
  readonly targetAgentId: string;
  readonly objective: string;
  readonly approvedByOwner: boolean;
} {
  const record = requireRecord(input);
  const parentAgentId = requireIdentifier(
    record["parentAgentId"],
    "parentAgentId",
  );
  const targetAgentId = requireIdentifier(
    record["targetAgentId"],
    "targetAgentId",
  );
  const objective = requireText(record["objective"], "objective");
  if (typeof record["approvedByOwner"] !== "boolean") {
    throw new TypeError("approvedByOwner must be a boolean.");
  }
  return {
    parentAgentId,
    targetAgentId,
    objective,
    approvedByOwner: record["approvedByOwner"],
  };
}

export function registerPersistentAgentsIpc(ctx: MainIpcContext): void {
  const { requireFounderRuntime, secureHandle } = ctx;

  secureHandle("teyrin:agents:list", "workspace.read", () =>
    requireFounderRuntime().persistentAgents.list(),
  );
  secureHandle("teyrin:agents:templates", "workspace.read", () =>
    requireFounderRuntime().persistentAgents.templates(),
  );
  secureHandle(
    "teyrin:agents:create",
    "workspace.configure",
    (input: unknown) =>
      requireFounderRuntime().persistentAgents.create(
        validateCreateAgentInput(input),
      ),
  );
  secureHandle(
    "teyrin:agents:update",
    "workspace.configure",
    (agentId: unknown, patch: unknown) =>
      requireFounderRuntime().persistentAgents.update(
        requireIdentifier(agentId, "agentId"),
        validateUpdateAgentInput(patch),
      ),
  );
  secureHandle(
    "teyrin:agents:delete",
    "workspace.configure",
    (agentId: unknown) =>
      requireFounderRuntime().persistentAgents.delete(
        requireIdentifier(agentId, "agentId"),
      ),
  );
  secureHandle(
    "teyrin:agents:pause",
    "workspace.configure",
    (agentId: unknown) =>
      requireFounderRuntime().persistentAgents.pause(
        requireIdentifier(agentId, "agentId"),
      ),
  );
  secureHandle(
    "teyrin:agents:resume",
    "workspace.configure",
    (agentId: unknown) =>
      requireFounderRuntime().persistentAgents.resume(
        requireIdentifier(agentId, "agentId"),
      ),
  );
  secureHandle("teyrin:agents:pause-all", "workspace.configure", () =>
    requireFounderRuntime().persistentAgents.pauseAll(),
  );
  secureHandle(
    "teyrin:agents:revoke-permissions",
    "workspace.configure",
    (agentId: unknown) =>
      requireFounderRuntime().persistentAgents.revokePermissions(
        requireIdentifier(agentId, "agentId"),
      ),
  );
  secureHandle("teyrin:agents:memory:list", "memory.read", (agentId: unknown) =>
    requireFounderRuntime().persistentAgents.listMemories(
      requireIdentifier(agentId, "agentId"),
    ),
  );
  secureHandle(
    "teyrin:agents:memory:add",
    "memory.write",
    (agentId: unknown, input: unknown) =>
      requireFounderRuntime().persistentAgents.addMemory(
        requireIdentifier(agentId, "agentId"),
        validateAddMemoryInput(input),
      ),
  );
  secureHandle(
    "teyrin:agents:memory:delete",
    "memory.write",
    (agentId: unknown, memoryId: unknown) =>
      requireFounderRuntime().persistentAgents.deleteMemory(
        requireIdentifier(agentId, "agentId"),
        requireIdentifier(memoryId, "memoryId"),
      ),
  );
  secureHandle(
    "teyrin:agents:activity:list",
    "workspace.read",
    (agentId?: unknown) =>
      requireFounderRuntime().persistentAgents.listActivity(
        optionalAgentId(agentId),
      ),
  );
  secureHandle(
    "teyrin:agents:run",
    "chat.stream",
    (agentId: unknown, objective: unknown) => {
      const runtime = requireFounderRuntime();
      const validAgentId = requireIdentifier(agentId, "agentId");
      const validObjective = requireText(objective, "objective");
      return Promise.resolve(
        runtime.persistentAgents.run(validAgentId, validObjective),
      ).then((result) => {
        if (result.activity.status === "completed") {
          runtime.notifyMobileTaskFinished?.(result.activity.id);
        }
        return result;
      });
    },
  );
  secureHandle(
    "teyrin:agents:chief-of-staff:review",
    "workspace.read",
    (agentId?: unknown) => {
      const runtime = requireFounderRuntime();
      const validAgentId = optionalAgentId(agentId);
      return Promise.resolve(
        runtime.persistentAgents.chiefOfStaffReview(validAgentId),
      ).then((briefing) => {
        runtime.notifyMobileTaskFinished?.(
          `briefing_${briefing.generatedAt.replace(/[^A-Za-z0-9_-]+/gu, "_")}`,
        );
        return briefing;
      });
    },
  );
  secureHandle("teyrin:agents:chief-of-staff:latest", "workspace.read", () =>
    requireFounderRuntime().persistentAgents.getLatestChiefOfStaffBriefing(),
  );
  secureHandle(
    "teyrin:agents:chief-of-staff:approve-proposal",
    "chat.stream",
    (proposalId: unknown) => {
      const runtime = requireFounderRuntime();
      const validProposalId = requireIdentifier(proposalId, "proposalId");
      return Promise.resolve(
        runtime.persistentAgents.approveChiefOfStaffProposal(validProposalId, {
          actor: "desktop",
        }),
      ).then((outcome) => {
        if (outcome.ok && outcome.status === "completed") {
          runtime.notifyMobileTaskFinished?.(
            outcome.result?.activity.id ?? validProposalId,
          );
        }
        return outcome;
      });
    },
  );
  secureHandle(
    "teyrin:agents:chief-of-staff:hide-proposal-result",
    "workspace.configure",
    (proposalId: unknown) =>
      requireFounderRuntime().persistentAgents.hideChiefOfStaffProposalResult(
        requireIdentifier(proposalId, "proposalId"),
      ),
  );
  secureHandle(
    "teyrin:agents:chief-of-staff:dismiss-proposal",
    "workspace.configure",
    (proposalId: unknown) =>
      requireFounderRuntime().persistentAgents.dismissChiefOfStaffProposal(
        requireIdentifier(proposalId, "proposalId"),
      ),
  );
  secureHandle("teyrin:agents:delegate", "chat.stream", (input: unknown) =>
    requireFounderRuntime().persistentAgents.delegate(
      validateDelegateInput(input),
    ),
  );
}
