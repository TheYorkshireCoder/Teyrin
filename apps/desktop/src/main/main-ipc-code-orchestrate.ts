import {
  app,
  clipboard,
  dialog,
  powerSaveBlocker,
  shell,
  type OpenDialogOptions,
} from "electron";
import { join } from "node:path";
import {
  chromeExtensionPlaces,
  placeChromeExtension,
} from "./chrome-extension-folder.js";
import {
  newStandingToolPermission,
  readStandingToolPermissions,
} from "./standing-tool-permissions.js";

import {
  buildMissionControlDiff,
  buildMissionControlSnapshot,
} from "./companion-bridge.js";
import {
  parseBrowserPaneAction,
  parseBrowserPaneBounds,
} from "./browser-pane.js";
import { connectedServices } from "./connected-services.js";
import { realFolder } from "./founder-runtime-workspaces.js";
import { defaultControlStopHotkeyLabel } from "./control-stop-overlay.js";
import type { HeavyBuildKindV1 } from "./local-resource-manager.js";
import type { OrchestratorKeepAwakeV1 } from "./orchestrator-runtime.js";
import {
  formatScheduledTaskConfirmationDetailV1,
  validateScheduleCreateInputV1,
} from "./scheduled-task-runtime.js";
import type { MainIpcContext } from "./main-context.js";
import {
  optionalApprovalGrantEffect,
  optionalApprovalScope,
  optionalPositiveLimit,
  requireApprovalDecision,
  requireIdentifier,
  requireRecord,
  requireText,
} from "./main-ipc-validation.js";

export function createElectronGoalKeepAwake(): OrchestratorKeepAwakeV1 {
  const activeIds = new Map<string, number>();
  return {
    acquire: (goalRunId: string) => {
      const existing = activeIds.get(goalRunId);
      if (existing !== undefined && powerSaveBlocker.isStarted(existing)) {
        return;
      }
      const id = powerSaveBlocker.start("prevent-app-suspension");
      activeIds.set(goalRunId, id);
    },
    release: (goalRunId: string) => {
      const id = activeIds.get(goalRunId);
      if (id === undefined) return;
      activeIds.delete(goalRunId);
      try {
        if (powerSaveBlocker.isStarted(id)) {
          powerSaveBlocker.stop(id);
        }
      } catch {
        // Ignore cleanup errors during shutdown.
      }
    },
    releaseAll: () => {
      for (const [goalRunId, id] of activeIds.entries()) {
        activeIds.delete(goalRunId);
        try {
          if (powerSaveBlocker.isStarted(id)) {
            powerSaveBlocker.stop(id);
          }
        } catch {
          // Ignore cleanup errors during shutdown.
        }
      }
    },
  };
}

function parseGoalRunIdInput(input: unknown): string {
  if (typeof input === "string") {
    return requireIdentifier(input, "goalRunId");
  }
  const record = requireRecord(input);
  return requireIdentifier(record["goalRunId"], "goalRunId");
}

function parseGoalStepInput(input: unknown): {
  readonly goalRunId: string;
  readonly stepId: string;
  readonly reason?: string;
} {
  const record = requireRecord(input);
  const goalRunId = requireIdentifier(record["goalRunId"], "goalRunId");
  const stepId = requireIdentifier(record["stepId"], "stepId");
  const reason =
    typeof record["reason"] === "string" && record["reason"].trim().length > 0
      ? record["reason"].trim().slice(0, 500)
      : undefined;
  return {
    goalRunId,
    stepId,
    ...(reason ? { reason } : {}),
  };
}

export function registerCodeAndOrchestrateIpc(ctx: MainIpcContext): void {
  const {
    approvalBroker,
    getCompanionServer,
    getDeveloperRuntime,
    getBrowserPane,
    getChromeBridge,
    getCodePagePreview,
    getPrimaryWindow,
    highRiskAlwaysAllowSet,
    isEmergencyStopShortcutRegistered,
    requireFounderRuntime,
    requireNativeConfirmation,
    requireScheduledTaskRuntime,
    secureHandle,
    trackWorkspaceOperation,
  } = ctx;

  // Schedules, actions, approvals, CLI sessions, and orchestration reconciliation
  secureHandle("teyrin:schedule:list", "schedule.read", () =>
    requireScheduledTaskRuntime().list(),
  );
  secureHandle("teyrin:actions:list", "action.read", () =>
    requireFounderRuntime().getActions(),
  );
  secureHandle(
    "teyrin:actions:approve",
    "action.approve",
    async (actionId: unknown) => {
      await requireNativeConfirmation(
        "Approve action",
        "Approve this exact displayed action? Any change to its destination or content requires a new approval.",
      );
      return requireFounderRuntime().approveAction(actionId);
    },
  );
  secureHandle(
    "teyrin:actions:cancel",
    "action.approve",
    async (actionId: unknown) => {
      await requireNativeConfirmation(
        "Cancel action",
        "Cancel this action before it is executed?",
      );
      return requireFounderRuntime().cancelAction(actionId);
    },
  );
  secureHandle(
    "teyrin:schedule:create",
    "schedule.configure",
    async (input: unknown) => {
      const validated = await validateScheduleCreateInputV1(input);
      await requireNativeConfirmation(
        "Activate scheduled task",
        formatScheduledTaskConfirmationDetailV1(validated),
      );
      return requireScheduledTaskRuntime().create(validated);
    },
  );
  secureHandle(
    "teyrin:schedule:update",
    "schedule.configure",
    async (input: unknown) => {
      const record = requireRecord(input);
      const scheduleId = requireIdentifier(record["scheduleId"], "scheduleId");
      const expectedRevision = record["expectedRevision"];
      if (
        typeof expectedRevision !== "number" ||
        !Number.isSafeInteger(expectedRevision) ||
        expectedRevision < 1
      ) {
        throw new TypeError("Schedule revision is invalid.");
      }
      const validated = await validateScheduleCreateInputV1(record["schedule"]);
      await requireNativeConfirmation(
        "Save changes to scheduled task",
        formatScheduledTaskConfirmationDetailV1(validated),
      );
      return requireScheduledTaskRuntime().update(validated, {
        expectedRevision,
        scheduleId,
      });
    },
  );
  secureHandle(
    "teyrin:schedule:pause",
    "schedule.configure",
    (input: unknown) => requireScheduledTaskRuntime().pause(input),
  );
  secureHandle(
    "teyrin:schedule:resume",
    "schedule.configure",
    (input: unknown) => requireScheduledTaskRuntime().resume(input),
  );
  secureHandle(
    "teyrin:schedule:delete",
    "schedule.configure",
    async (input: unknown) => {
      await requireNativeConfirmation(
        "Delete scheduled task",
        "Stop all future runs? Encrypted run history remains in the local audit trail.",
      );
      return requireScheduledTaskRuntime().delete(input);
    },
  );
  secureHandle(
    "teyrin:schedule:run-now",
    "schedule.configure",
    async (input: unknown) => {
      if (typeof input === "string") {
        return requireFounderRuntime().runScheduleNow(
          requireIdentifier(input, "scheduleId"),
        );
      }
      const record = requireRecord(input);
      if ("expectedRevision" in record) {
        const scheduleId = requireIdentifier(
          record["scheduleId"],
          "scheduleId",
        );
        const expectedRevision = record["expectedRevision"];
        if (
          typeof expectedRevision !== "number" ||
          !Number.isSafeInteger(expectedRevision) ||
          expectedRevision < 1
        ) {
          throw new TypeError("Schedule revision is invalid.");
        }
        const current = requireScheduledTaskRuntime()
          .getRepository()
          .get(scheduleId);
        if (current.revision !== expectedRevision) {
          throw new Error("Schedule revision changed. Refresh and retry.");
        }
        const idempotencyKey =
          typeof record["idempotencyKey"] === "string"
            ? requireIdentifier(record["idempotencyKey"], "idempotencyKey")
            : undefined;
        return requireFounderRuntime().runScheduleNow(
          scheduleId,
          idempotencyKey,
        );
      }
      const scheduleId = requireIdentifier(record["scheduleId"], "scheduleId");
      const idempotencyKey =
        record["idempotencyKey"] !== undefined
          ? requireIdentifier(record["idempotencyKey"], "idempotencyKey")
          : undefined;
      return requireFounderRuntime().runScheduleNow(scheduleId, idempotencyKey);
    },
  );
  secureHandle(
    "teyrin:schedule:run-logs",
    "schedule.read",
    (input: unknown, limitArg?: unknown) => {
      let scheduleId: string;
      let limit: number | undefined;
      if (typeof input === "string") {
        scheduleId = requireIdentifier(input, "scheduleId");
        limit = optionalPositiveLimit(limitArg, 200);
      } else {
        const record = requireRecord(input);
        scheduleId = requireIdentifier(record["scheduleId"], "scheduleId");
        limit = optionalPositiveLimit(record["limit"], 200);
      }
      return requireFounderRuntime().getScheduleRunLogs(scheduleId, limit);
    },
  );
  secureHandle("teyrin:approvals:list", "action.read", () =>
    approvalBroker.listPending(),
  );
  secureHandle(
    "teyrin:approvals:decide",
    "action.approve",
    (input: unknown) => {
      const record = requireRecord(input);
      const approvalId = requireIdentifier(record["approvalId"], "approvalId");
      const nonce = requireText(record["nonce"], "approval nonce");
      const decision = requireApprovalDecision(record["decision"]);
      const pattern =
        typeof record["pattern"] === "string" ? record["pattern"] : undefined;
      const commandPattern =
        typeof record["commandPattern"] === "string"
          ? record["commandPattern"]
          : undefined;
      const expiresAt =
        typeof record["expiresAt"] === "string"
          ? record["expiresAt"]
          : undefined;
      const maxUses = optionalPositiveLimit(record["maxUses"], 10_000);
      const reason =
        typeof record["reason"] === "string" &&
        record["reason"].trim().length > 0
          ? record["reason"].trim().slice(0, 500)
          : undefined;
      const effect = optionalApprovalGrantEffect(record["effect"]);
      const scope = optionalApprovalScope(record["scope"], "scope");
      const rawDenyScope = optionalApprovalScope(
        record["denyScope"],
        "denyScope",
      );
      const denyScope =
        rawDenyScope ??
        (effect === "deny" && decision === "deny" && scope ? scope : undefined);
      if (decision === "always_allow") {
        const pending = approvalBroker
          .listPending()
          .find((item) => item.approvalId === approvalId);
        if (pending && highRiskAlwaysAllowSet.has(pending.toolName)) {
          throw new TypeError(
            `${pending.toolName} is a high-risk action and cannot be set to unscoped always-allow.`,
          );
        }
      }
      return approvalBroker.decide({
        approvalId,
        ...(commandPattern !== undefined ? { commandPattern } : {}),
        decision,
        ...(denyScope !== undefined ? { denyScope } : {}),
        ...(expiresAt !== undefined ? { expiresAt } : {}),
        ...(maxUses !== undefined ? { maxUses } : {}),
        nonce,
        ...(pattern !== undefined ? { pattern } : {}),
        ...(reason !== undefined ? { reason } : {}),
        ...(scope !== undefined && effect !== "deny" ? { scope } : {}),
      });
    },
  );
  secureHandle(
    "teyrin:approvals:grants",
    "action.approve",
    (input?: unknown) => {
      if (input === undefined || input === null) {
        return approvalBroker.listGrants();
      }
      const record = requireRecord(input);
      const action =
        typeof record["action"] === "string" ? record["action"] : "list";
      if (action === "list") {
        const includeInactive = record["includeInactive"] === true;
        return approvalBroker.listGrants(
          includeInactive ? { includeInactive: true } : undefined,
        );
      }
      if (action === "add") {
        const toolName = requireText(record["toolName"], "toolName").trim();
        const effect = optionalApprovalGrantEffect(record["effect"]) ?? "allow";
        const scope = optionalApprovalScope(record["scope"], "scope");
        const reason =
          typeof record["reason"] === "string" &&
          record["reason"].trim().length > 0
            ? record["reason"].trim().slice(0, 500)
            : undefined;
        return approvalBroker.addGrant({
          effect,
          ...(reason !== undefined ? { reason } : {}),
          ...(scope !== undefined ? { scope } : {}),
          toolName,
        });
      }
      if (action === "revoke") {
        const grantId = requireIdentifier(record["grantId"], "grantId");
        return {
          grants: approvalBroker.listGrants(),
          revoked: approvalBroker.revokeGrant(grantId),
        };
      }
      throw new TypeError("Unsupported approval grants action.");
    },
  );
  secureHandle(
    "teyrin:approvals:standing",
    "preferences.write",
    async (input: unknown) => {
      const record = requireRecord(input);
      const runtime = requireFounderRuntime();
      const load = () =>
        readStandingToolPermissions(runtime.loadStandingToolPermissions());
      switch (record["action"]) {
        case "list":
          return load();
        case "add": {
          const permission = newStandingToolPermission(record);
          if (
            permission.toolName.startsWith("code.") &&
            !runtime
              .codeState()
              .workspaces.some(
                (workspace) => workspace.id === permission.resource,
              )
          ) {
            throw new TypeError("Choose an existing Code workspace.");
          }
          await requireNativeConfirmation(
            "Add standing permission",
            `Allow ${permission.toolName} for ${permission.resource} without a new approval each time? You can revoke it in Settings.`,
          );
          if (runtime !== requireFounderRuntime())
            throw new Error(
              "The active workspace changed. Try again from Settings.",
            );
          const current = load();
          if (
            current.some(
              (rule) =>
                rule.toolName === permission.toolName &&
                rule.resource === permission.resource,
            )
          )
            return current;
          const updated = [...current, permission];
          runtime.saveStandingToolPermissions(updated);
          return updated;
        }
        case "revoke": {
          const id = requireIdentifier(record["id"], "permission ID");
          const updated = load().filter((permission) => permission.id !== id);
          runtime.saveStandingToolPermissions(updated);
          return updated;
        }
        default:
          throw new TypeError("Unsupported standing permission action.");
      }
    },
  );
  secureHandle(
    "teyrin:approvals:session-rules",
    "action.approve",
    (input?: unknown) => {
      if (
        input &&
        typeof input === "object" &&
        !Array.isArray(input) &&
        (input as Record<string, unknown>)["action"] === "clear"
      ) {
        return approvalBroker.clearSessionRules();
      }
      return approvalBroker.listSessionRules();
    },
  );
  secureHandle("teyrin:orchestrate:reconciliations", "action.read", () =>
    requireFounderRuntime().listOrchestrationReconciliations(),
  );
  secureHandle("teyrin:orchestrate:goal-runs", "action.read", () =>
    requireFounderRuntime().listGoalRuns(),
  );
  secureHandle("teyrin:orchestrate:mission-control", "action.read", () =>
    buildMissionControlSnapshot(requireFounderRuntime()),
  );
  secureHandle(
    "teyrin:orchestrate:goal-diff",
    "workspace.read",
    (input: unknown) =>
      buildMissionControlDiff(
        requireFounderRuntime(),
        parseGoalRunIdInput(input),
      ),
  );
  secureHandle(
    "teyrin:orchestrate:review",
    "workspace.read",
    (input: unknown) => {
      const record = requireRecord(input);
      return requireFounderRuntime().readOrchestrationReview(
        requireIdentifier(record["workPackageId"], "workPackageId"),
        record["goalRunId"] === undefined
          ? undefined
          : requireIdentifier(record["goalRunId"], "goalRunId"),
      );
    },
  );
  secureHandle(
    "teyrin:orchestrate:pause-goal",
    "action.approve",
    async (input: unknown) => {
      const goalRunId = parseGoalRunIdInput(input);
      const result = await requireFounderRuntime().pauseGoalRun(goalRunId);
      getCompanionServer()?.publishMissionControlChanged(goalRunId);
      return result;
    },
  );
  secureHandle(
    "teyrin:orchestrate:resume-goal",
    "action.approve",
    async (input: unknown) => {
      const goalRunId = parseGoalRunIdInput(input);
      const result = await requireFounderRuntime().resumeGoalRun(goalRunId, {
        background: true,
      });
      getCompanionServer()?.publishMissionControlChanged(goalRunId);
      return result;
    },
  );
  secureHandle(
    "teyrin:orchestrate:stop-goal",
    "action.approve",
    async (input: unknown) => {
      const goalRunId = parseGoalRunIdInput(input);
      const result = await requireFounderRuntime().stopGoalRun(goalRunId);
      getCompanionServer()?.publishMissionControlChanged(goalRunId);
      return result;
    },
  );
  secureHandle(
    "teyrin:orchestrate:dismiss-goal-run",
    "action.approve",
    async (input: unknown) => {
      const goalRunId = parseGoalRunIdInput(input);
      const result = await requireFounderRuntime().dismissGoalRun(goalRunId);
      getCompanionServer()?.publishMissionControlChanged(goalRunId);
      return result;
    },
  );
  secureHandle(
    "teyrin:orchestrate:pause-step",
    "action.approve",
    async (input: unknown) => {
      const { goalRunId, stepId, reason } = parseGoalStepInput(input);
      const result = await requireFounderRuntime().pauseParallelStep(
        goalRunId,
        stepId,
        reason,
      );
      getCompanionServer()?.publishMissionControlChanged(goalRunId);
      return result;
    },
  );
  secureHandle(
    "teyrin:orchestrate:resume-step",
    "action.approve",
    async (input: unknown) => {
      const { goalRunId, stepId } = parseGoalStepInput(input);
      const result = await requireFounderRuntime().resumeParallelStep(
        goalRunId,
        stepId,
      );
      getCompanionServer()?.publishMissionControlChanged(goalRunId);
      return result;
    },
  );
  secureHandle(
    "teyrin:orchestrate:cancel-step",
    "action.approve",
    async (input: unknown) => {
      const { goalRunId, stepId, reason } = parseGoalStepInput(input);
      const result = await requireFounderRuntime().cancelParallelStep(
        goalRunId,
        stepId,
        reason,
      );
      getCompanionServer()?.publishMissionControlChanged(goalRunId);
      return result;
    },
  );
  secureHandle(
    "teyrin:orchestrate:retry-step",
    "action.approve",
    async (input: unknown) => {
      const { goalRunId, stepId } = parseGoalStepInput(input);
      const result = await requireFounderRuntime().retryParallelStep(
        goalRunId,
        stepId,
      );
      getCompanionServer()?.publishMissionControlChanged(goalRunId);
      return result;
    },
  );
  secureHandle(
    "teyrin:orchestrate:merge-goal",
    "action.approve",
    async (input: unknown) => {
      const goalRunId = parseGoalRunIdInput(input);
      const result = await trackWorkspaceOperation(
        requireFounderRuntime().mergeVerifiedGoal(
          goalRunId,
          requireNativeConfirmation,
        ),
      );
      getCompanionServer()?.publishMissionControlChanged(goalRunId);
      return result;
    },
  );
  secureHandle(
    "teyrin:orchestrate:prepare-dependencies",
    "action.approve",
    (input: unknown) =>
      trackWorkspaceOperation(
        requireFounderRuntime().prepareGoalDependencies(
          parseGoalRunIdInput(input),
          requireNativeConfirmation,
        ),
      ),
  );
  secureHandle("teyrin:cli-sessions:list", "action.read", () =>
    requireFounderRuntime().listActiveCliSessions(),
  );
  secureHandle(
    "teyrin:cli-sessions:close",
    "action.approve",
    (input?: unknown) => {
      if (input === undefined || input === null) {
        return requireFounderRuntime().closeCliSession();
      }
      if (typeof input === "string") {
        const key = input.trim();
        if (key.length === 0 || key.length > 512) {
          throw new TypeError("CLI session key is invalid.");
        }
        return requireFounderRuntime().closeCliSession(key);
      }
      const record = requireRecord(input);
      if (
        record["all"] === true ||
        record["sessionKey"] === undefined ||
        record["sessionKey"] === null
      ) {
        return requireFounderRuntime().closeCliSession();
      }
      const key = requireText(record["sessionKey"], "sessionKey").trim();
      if (key.length === 0 || key.length > 512) {
        throw new TypeError("CLI session key is invalid.");
      }
      return requireFounderRuntime().closeCliSession(key);
    },
  );
  secureHandle(
    "teyrin:orchestrate:resolve-reconciliation",
    "action.approve",
    (input: unknown) => {
      const record = requireRecord(input);
      const intentId = requireIdentifier(record["intentId"], "intentId");
      const rawResolution = record["resolution"] ?? record["status"];
      if (rawResolution !== "committed" && rawResolution !== "failed") {
        throw new TypeError(
          'Reconciliation resolution must be "committed" or "failed".',
        );
      }
      const note =
        typeof record["note"] === "string" && record["note"].trim().length > 0
          ? record["note"].trim().slice(0, 500)
          : undefined;
      const actualSpendUsd =
        typeof record["actualSpendUsd"] === "number" &&
        Number.isFinite(record["actualSpendUsd"]) &&
        record["actualSpendUsd"] >= 0
          ? record["actualSpendUsd"]
          : undefined;
      return requireFounderRuntime().resolveOrchestrationReconciliation({
        intentId,
        resolution: rawResolution,
        ...(note !== undefined ? { note } : {}),
        ...(actualSpendUsd !== undefined ? { actualSpendUsd } : {}),
      });
    },
  );

  // The coding agent's workspaces. A folder is granted by picking it in a
  // native dialog main shows; Direct-Folder opens immediately in place with
  // instant Git checkpoints while shell execution remains isolated in WSL.
  secureHandle("teyrin:code:state", "preferences.write", (projectId) =>
    requireFounderRuntime().codeState(
      projectId === undefined || projectId === null
        ? projectId
        : requireIdentifier(projectId, "projectId"),
    ),
  );
  secureHandle(
    "teyrin:code:open-folder",
    "preferences.write",
    async (fromChat, linkId) => {
      const runtime = requireFounderRuntime();
      const projectId = runtime.getCodeProjectId();
      if (fromChat !== undefined && fromChat !== (projectId ?? null)) {
        throw new TypeError(
          "The active project changed. Open the project chat and try again.",
        );
      }
      const linked = projectId
        ? runtime.getProjectSettings(projectId).linkedFolders
        : [];
      // Letting Teyrin edit a read-only folder still goes through the owner's
      // own choice in the picker; this only opens it in the right place.
      const start =
        linked.find(({ id }) => id === linkId) ??
        (linked.length === 1 ? linked[0] : undefined);
      const picker: OpenDialogOptions = {
        properties: ["openDirectory", "createDirectory"],
        title:
          fromChat === undefined
            ? "Choose a folder"
            : "Choose a folder Teyrin can read and edit",
        ...(fromChat !== undefined && start ? { defaultPath: start.path } : {}),
      };
      const primaryWindow = getPrimaryWindow();
      const selection = primaryWindow
        ? await dialog.showOpenDialog(primaryWindow, picker)
        : await dialog.showOpenDialog(picker);
      if (selection.canceled || selection.filePaths.length !== 1)
        return undefined;
      if (runtime !== requireFounderRuntime()) {
        throw new TypeError(
          "The active project changed while choosing a folder. Try again in the project chat.",
        );
      }
      const opened = await runtime.openCodeFolder(selection.filePaths[0]!);
      // One folder, one entry: editing covers reading.
      const chosen = realFolder(selection.filePaths[0]!);
      const same = linked.find(({ path }) => realFolder(path) === chosen);
      if (projectId && same) {
        runtime.removeProjectLink(projectId, "folder", same.id);
      }
      getCompanionServer()?.publishConversationsChanged();
      return opened;
    },
  );
  secureHandle("teyrin:code:set-read-only", "preferences.write", async (id) => {
    const runtime = requireFounderRuntime();
    const projectId = runtime.getCodeProjectId();
    const workspace = runtime
      .codeState()
      .workspaces.find((entry) => entry.id === id);
    if (
      !projectId ||
      !workspace ||
      workspace.mode !== "direct" ||
      workspace.source.kind !== "folder" ||
      !workspace.source.hostPath
    ) {
      throw new TypeError("This folder cannot be made read-only.");
    }
    runtime.addProjectLinkedFolder(projectId, workspace.source.hostPath);
    await runtime.removeCodeWorkspace(workspace.id);
    getCompanionServer()?.publishConversationsChanged();
    return runtime.codeState();
  });
  secureHandle("teyrin:code:open-worktree", "preferences.write", async () => {
    const picker: OpenDialogOptions = {
      properties: ["openDirectory"],
      title: "Choose a local git repository to open in an isolated worktree",
    };
    const primaryWindow = getPrimaryWindow();
    const selection = primaryWindow
      ? await dialog.showOpenDialog(primaryWindow, picker)
      : await dialog.showOpenDialog(picker);
    if (selection.canceled || selection.filePaths.length !== 1)
      return undefined;
    const opened = await requireFounderRuntime().openCodeWorktree(
      selection.filePaths[0]!,
    );
    getCompanionServer()?.publishConversationsChanged();
    return opened;
  });
  secureHandle("teyrin:code:clone", "preferences.write", async (url) => {
    const runtime = requireFounderRuntime();
    const developerRuntime = getDeveloperRuntime();
    const github = (
      await connectedServices({
        ...(developerRuntime ? { developer: developerRuntime } : {}),
      })
    ).github;
    // A GitHub clone uses the connected account, so private repositories
    // work; the token stays in main (see host-git.ts).
    const cloned = await (typeof url === "string" &&
    /^https:\/\/github\.com\//iu.test(url.trim()) &&
    github?.withGitToken
      ? github.withGitToken((token) => runtime.cloneCodeRepository(url, token))
      : runtime.cloneCodeRepository(url));
    getCompanionServer()?.publishConversationsChanged();
    return cloned;
  });
  secureHandle("teyrin:code:select", "preferences.write", (id) => {
    requireFounderRuntime().selectCodeWorkspace(id);
    getCompanionServer()?.publishConversationsChanged();
    return requireFounderRuntime().codeState();
  });
  secureHandle(
    "teyrin:code:set-execution",
    "preferences.write",
    async (id, target) => {
      const runtime = requireFounderRuntime();
      const workspace = runtime
        .codeState()
        .workspaces.find((entry) => entry.id === id);
      if (!workspace) throw new TypeError("Workspace id is invalid.");
      if (target === "host") {
        // Security Rule 4: only the owner, at this computer, turns this on.
        await requireNativeConfirmation(
          "Run commands on this computer",
          `Let Teyrin run commands for ${workspace.name} on this computer, in that folder, with your own tools and network access? Each command is shown for your approval first unless you choose "Always allow" for this folder. You can switch back to the sandbox at any time.`,
        );
      }
      runtime.setCodeExecutionTarget(id, target);
      getCompanionServer()?.publishConversationsChanged();
      return runtime.codeState();
    },
  );
  secureHandle("teyrin:code:remove", "preferences.write", async (id) => {
    const runtime = requireFounderRuntime();
    const workspace = runtime
      .codeState()
      .workspaces.find((entry) => entry.id === id);
    if (!workspace) throw new TypeError("Workspace id is invalid.");
    await requireNativeConfirmation(
      "Remove workspace",
      workspace.mode === "direct"
        ? `Remove ${workspace.name} from Teyrin's workspace list? Your original folder and files on disk are not touched.`
        : `Delete the sandbox copy of ${workspace.name}, with its checkpoints? Anything not pushed is lost. The original folder or repository is not touched.`,
    );
    await runtime.removeCodeWorkspace(id);
    getCompanionServer()?.publishConversationsChanged();
    return runtime.codeState();
  });
  secureHandle("teyrin:code:diff", "preferences.write", (id) =>
    requireFounderRuntime().codeDiff(id),
  );
  secureHandle("teyrin:code:parsed-diff", "preferences.write", (id) =>
    requireFounderRuntime().codeParsedDiff(id),
  );
  // The owner pressed "See the page": it opens in Teyrin's own browser.
  secureHandle(
    "teyrin:code:see-page",
    "workspace.configure",
    async (id, page) => {
      if (typeof page !== "string" || !page.trim() || page.length > 500) {
        throw new TypeError("That page is invalid.");
      }
      const folder = requireFounderRuntime().codeFolderOnThisComputer(id);
      await getBrowserPane().show(
        await getCodePagePreview().addressFor(folder, page.trim()),
      );
    },
  );
  secureHandle("teyrin:code:revert-file", "preferences.write", (id, filePath) =>
    requireFounderRuntime().codeRevertFile(id, filePath),
  );
  secureHandle(
    "teyrin:code:revert-hunk",
    "preferences.write",
    (id, filePath, hunkIndex) =>
      requireFounderRuntime().codeRevertHunk(id, filePath, hunkIndex),
  );
  secureHandle("teyrin:code:export-preview", "preferences.write", (id) =>
    requireFounderRuntime().codeExportPreview(id),
  );
  secureHandle("teyrin:code:export-apply", "preferences.write", (id) =>
    requireFounderRuntime().codeExportApply(id),
  );
  secureHandle("teyrin:code:branches", "preferences.write", (id) =>
    requireFounderRuntime().codeBranches(id),
  );
  secureHandle(
    "teyrin:code:checkout",
    "preferences.write",
    (id, branch, create) =>
      requireFounderRuntime().codeCheckout(id, branch, create),
  );
  secureHandle("teyrin:code:log", "preferences.write", (id, limit) =>
    requireFounderRuntime().codeLog(id, limit),
  );
  secureHandle(
    "teyrin:code:commit",
    "preferences.write",
    (id, message, branch) =>
      requireFounderRuntime().codeCommit(id, message, branch),
  );
  secureHandle("teyrin:code:fetch", "preferences.write", async (id) => {
    const runtime = requireFounderRuntime();
    const remote = await runtime.codeRemote(id);
    const developerRuntime = getDeveloperRuntime();
    const github = (
      await connectedServices({
        ...(developerRuntime ? { developer: developerRuntime } : {}),
      })
    ).github;
    return remote?.github && github?.withGitToken
      ? github.withGitToken((token) => runtime.codeFetch(id, token))
      : runtime.codeFetch(id);
  });
  secureHandle("teyrin:code:pull", "preferences.write", async (id) => {
    const runtime = requireFounderRuntime();
    const remote = await runtime.codeRemote(id);
    const developerRuntime = getDeveloperRuntime();
    const github = (
      await connectedServices({
        ...(developerRuntime ? { developer: developerRuntime } : {}),
      })
    ).github;
    return remote?.github && github?.withGitToken
      ? github.withGitToken((token) => runtime.codePull(id, token))
      : runtime.codePull(id);
  });
  secureHandle("teyrin:code:push", "preferences.write", async (id, branch) => {
    const runtime = requireFounderRuntime();
    const workspace = runtime
      .codeState()
      .workspaces.find((entry) => entry.id === id);
    if (
      !workspace ||
      typeof branch !== "string" ||
      !branch.trim() ||
      branch.length > 100 ||
      /[\r\n]/u.test(branch)
    ) {
      throw new TypeError("Workspace or branch is invalid.");
    }
    const remote = await runtime.codeRemote(id);
    if (!remote) throw new Error("This workspace has no push destination.");
    await requireNativeConfirmation(
      "Push commits to the remote repository",
      `Push branch ${branch.trim()} from ${workspace.name} to ${remote.github ?? "its configured remote"}?`,
    );
    if (
      runtime !== requireFounderRuntime() ||
      (await runtime.codeRemote(id))?.url !== remote.url
    ) {
      throw new Error(
        "The push destination changed while you were reviewing it. Review and try again.",
      );
    }
    const developerRuntime = getDeveloperRuntime();
    const github = (
      await connectedServices({
        ...(developerRuntime ? { developer: developerRuntime } : {}),
      })
    ).github;
    return remote?.github && github?.withGitToken
      ? github.withGitToken((token) => runtime.codePush(id, branch, token))
      : runtime.codePush(id, branch);
  });
  secureHandle(
    "teyrin:code:remote-status",
    "preferences.write",
    (id, refresh) => {
      if (refresh !== undefined && typeof refresh !== "boolean") {
        throw new TypeError("Refresh flag is invalid.");
      }
      return requireFounderRuntime().getCodeRemoteStatus(id, {
        refresh: refresh === true,
      });
    },
  );
  secureHandle("teyrin:code:git-author", "preferences.write", () =>
    requireFounderRuntime().codeGitAuthor(),
  );
  secureHandle(
    "teyrin:code:set-git-author",
    "preferences.write",
    (name, email) => requireFounderRuntime().setCodeGitAuthor(name, email),
  );
  secureHandle("teyrin:code:toolchains", "preferences.write", (workspaceId) =>
    requireFounderRuntime().codeToolchains(workspaceId),
  );
  secureHandle("teyrin:code:provision-toolchains", "preferences.write", () =>
    requireFounderRuntime().provisionCodeToolchains(),
  );
  secureHandle("teyrin:code:diagnostics", "preferences.write", (id, paths) =>
    requireFounderRuntime().codeDiagnostics(id, paths),
  );
  secureHandle("teyrin:code:terminal-start", "preferences.write", (id) =>
    requireFounderRuntime().codeTerminalStart(id),
  );
  secureHandle("teyrin:code:terminal-write", "preferences.write", (id, data) =>
    requireFounderRuntime().codeTerminalWrite(id, data),
  );
  secureHandle("teyrin:code:terminal-stop", "preferences.write", (id) =>
    requireFounderRuntime().codeTerminalStop(id),
  );
  secureHandle("teyrin:code:terminal-buffer", "preferences.write", (id) =>
    requireFounderRuntime().codeTerminalBuffer(id),
  );
  secureHandle("teyrin:code:terminal-clear", "preferences.write", (id) =>
    requireFounderRuntime().codeTerminalClear(id),
  );
  secureHandle("teyrin:code:processes-list", "preferences.write", (id) =>
    requireFounderRuntime().codeProcessesList(id),
  );
  secureHandle("teyrin:code:process-stop", "preferences.write", (processId) =>
    requireFounderRuntime().codeProcessStop(processId),
  );
  secureHandle("teyrin:code:undo", "preferences.write", (id, commit) =>
    requireFounderRuntime().undoCode(id, commit),
  );

  // Browser control, computer control, and local resources
  // The browser inside Teyrin's window. Only the owner's own clicks arrive
  // here; Teyrin's steps go through browser control and its approvals.
  secureHandle("teyrin:browser-pane:state", "workspace.read", () =>
    getBrowserPane().getState(),
  );
  secureHandle("teyrin:browser-pane:act", "workspace.configure", (action) =>
    getBrowserPane().act(parseBrowserPaneAction(action)),
  );
  secureHandle("teyrin:browser-pane:bounds", "workspace.read", (bounds) => {
    getBrowserPane().setBounds(parseBrowserPaneBounds(bounds));
  });
  secureHandle("teyrin:browser-pane:pick-element", "workspace.read", () =>
    getBrowserPane().pickElement(),
  );
  secureHandle("teyrin:browser-chrome:state", "preferences.write", () =>
    getChromeBridge().getState(),
  );
  // The code goes to the clipboard from here; the window never holds it.
  secureHandle("teyrin:browser-chrome:copy-code", "preferences.write", () => {
    clipboard.writeText(getChromeBridge().pairingCode());
  });
  secureHandle("teyrin:browser-chrome:disconnect", "preferences.write", () => {
    getChromeBridge().resetPairing();
  });
  secureHandle(
    "teyrin:browser-chrome:show-extension",
    "preferences.write",
    async () => {
      const folder = await placeChromeExtension(
        chromeExtensionPlaces({
          development: join(__dirname, "..", "..", "chrome-extension"),
          home: app.getPath("home"),
          packaged: app.isPackaged,
          platform: process.platform,
          resources: process.resourcesPath,
        }),
      );
      shell.showItemInFolder(folder);
      return { folder };
    },
  );
  secureHandle(
    "teyrin:browser-control:get-settings",
    "preferences.write",
    () => ({
      place: requireFounderRuntime().getBrowserPlace(),
    }),
  );
  secureHandle(
    "teyrin:browser-control:set-settings",
    "preferences.write",
    async (settings: unknown) => ({
      place: await requireFounderRuntime().setBrowserPlace(
        requireRecord(settings)["place"],
      ),
    }),
  );
  secureHandle("teyrin:browser-control:get-status", "workspace.read", () => {
    const shortcutRegistered = isEmergencyStopShortcutRegistered();
    return {
      ...requireFounderRuntime().getBrowserControlStatus(),
      hotkey: shortcutRegistered
        ? defaultControlStopHotkeyLabel()
        : "Esc in Teyrin",
      shortcutRegistered,
    };
  });
  secureHandle(
    "teyrin:browser-control:stop",
    "workspace.configure",
    async () => {
      await requireFounderRuntime().stopBrowserControl(
        "Stopped by owner from UI",
      );
    },
  );
  secureHandle(
    "teyrin:browser-control:clear-profile",
    "preferences.write",
    async () => {
      await requireNativeConfirmation(
        "Sign Teyrin's browser out of all sites",
        "Delete the sign-ins, cookies and site data saved in Teyrin's browser? Your own Chrome is not touched. Any browser task in progress stops.",
      );
      await requireFounderRuntime().clearBrowserProfile();
    },
  );
  secureHandle("teyrin:computer:state", "action.read", () =>
    requireFounderRuntime().getComputerControlState(),
  );
  secureHandle("teyrin:computer:stop", "action.approve", async () => {
    await requireFounderRuntime().stopComputerControl("Stopped by owner");
  });
  secureHandle("teyrin:local-resources:status", "action.read", () =>
    requireFounderRuntime().getLocalResourceStatus(),
  );
  secureHandle(
    "teyrin:local-resources:set-external-storage",
    "preferences.write",
    (input: unknown) => {
      if (input === null || typeof input === "string") {
        return requireFounderRuntime().setExternalStorageRoot(input);
      }
      if (!input || typeof input !== "object" || Array.isArray(input)) {
        throw new TypeError("External storage root payload is invalid.");
      }
      const record = input as Record<string, unknown>;
      const externalRootPath = record["externalRootPath"];
      if (externalRootPath !== null && typeof externalRootPath !== "string") {
        throw new TypeError(
          "External storage root path must be a string or null.",
        );
      }
      return requireFounderRuntime().setExternalStorageRoot(externalRootPath);
    },
  );
  secureHandle(
    "teyrin:local-resources:prepare-heavy-build",
    "action.approve",
    async (input: unknown) => {
      if (input === undefined || input === null) {
        return requireFounderRuntime().prepareForHeavyBuild();
      }
      if (typeof input !== "object" || Array.isArray(input)) {
        throw new TypeError("Heavy build preparation payload is invalid.");
      }
      const record = input as Record<string, unknown>;
      const kind = record["kind"];
      const validKinds = new Set<HeavyBuildKindV1>([
        "android_emulator",
        "custom",
        "gradle",
        "xcode",
      ]);
      if (
        kind !== undefined &&
        (typeof kind !== "string" || !validKinds.has(kind as HeavyBuildKindV1))
      ) {
        throw new TypeError("Heavy build kind is invalid.");
      }
      const label = record["label"];
      if (label !== undefined && typeof label !== "string") {
        throw new TypeError("Heavy build label must be a string.");
      }
      const force = record["force"];
      if (force !== undefined && typeof force !== "boolean") {
        throw new TypeError("Heavy build force option must be a boolean.");
      }
      const forcePauseLima = record["forcePauseLima"];
      if (forcePauseLima !== undefined && typeof forcePauseLima !== "boolean") {
        throw new TypeError(
          "Heavy build forcePauseLima option must be a boolean.",
        );
      }
      const cooldownMs = record["cooldownMs"];
      if (
        cooldownMs !== undefined &&
        (typeof cooldownMs !== "number" ||
          !Number.isFinite(cooldownMs) ||
          cooldownMs < 0)
      ) {
        throw new TypeError(
          "Heavy build cooldownMs must be a non-negative number.",
        );
      }
      return requireFounderRuntime().prepareForHeavyBuild({
        ...(cooldownMs !== undefined ? { cooldownMs } : {}),
        ...(force !== undefined ? { force } : {}),
        ...(forcePauseLima !== undefined ? { forcePauseLima } : {}),
        ...(kind !== undefined ? { kind: kind as HeavyBuildKindV1 } : {}),
        ...(label !== undefined ? { label } : {}),
      });
    },
  );
}
