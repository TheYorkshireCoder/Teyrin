import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  ChatLoopRunStoreV1,
  DesktopChatRuntime,
  createFixtureChatLoopPolicyV1,
  type ChatLoopPolicyV1,
  type ChatProviderFabric,
  type TrustedChatToolRegistryV1,
} from "@teyrin/chat-runtime";
import {
  CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  DEFAULT_CHAT_LOOP_LIMITS_V1,
  DESKTOP_CHAT_V2_CONTRACT_VERSION,
  type AuthenticatedControlPlaneSessionV2,
  type ChatLoopLimitsV1,
  type DataClassification,
  type DesktopChatStreamEventV2,
  type ModelEvent,
  type ModelRequest,
  type ResearchEvidence,
  type SourceCitation,
  type WebSearchOptionsV1,
} from "@teyrin/contracts";
import { FounderStateRepository } from "@teyrin/founder-state";
import { LocalStateStore } from "@teyrin/local-state";
import { TransactionalTaskEventStoreV2 } from "@teyrin/task-runtime";

import { DOCX_FIXTURE_BYTES, PDF_FIXTURE_BYTES } from "./document-fixtures.js";
import type {
  EvalFixtureLoopV1,
  EvalFixtureSourceV1,
  EvalObservationV2,
  EvalScenarioV1,
  ScriptedModelStreamV1,
} from "./schema.js";
import { stableJson } from "./stable-json.js";
import type { EvalTraceCapture } from "./trace.js";

const FIXTURE_TIME = "2026-08-29T00:00:00.000Z";
const FIXTURE_SCOPE = {
  tenantId: "eval_tenant",
  userId: "eval_user",
  workspaceId: "eval_workspace",
} as const;

const FIXTURE_SESSION: AuthenticatedControlPlaneSessionV2 = {
  authenticatedAt: FIXTURE_TIME,
  capabilities: ["chat.stream", "memory.read", "memory.write"],
  contractVersion: CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  deviceId: "eval_device",
  expiresAt: "2099-08-29T00:00:00.000Z",
  processInstanceId: "eval_process",
  sessionId: "eval_session",
  scope: FIXTURE_SCOPE,
  transport: "electron-ipc",
};

interface RuntimeHarness {
  readonly loopPolicy?: ChatLoopPolicyV1;
  readonly provider: ScriptedProvider;
  readonly runtime: DesktopChatRuntime;
  /** Open while the run's public-web tools are still usable. */
  readonly webSession?: { isActive(): boolean };
  readonly session: AuthenticatedControlPlaneSessionV2;
  readonly taskEvents: TransactionalTaskEventStoreV2;
}

interface ChatRunResult {
  readonly errorName?: string;
  readonly events: readonly DesktopChatStreamEventV2[];
}

const NATIVE_WEB_PROMPT = "latest bulletin";

interface NativeWebSessionV1 {
  isActive(): boolean;
  seal(): void;
}

interface NativeWebFetchInputV1 {
  readonly limits: {
    readonly maxBytes: number;
    readonly maxResults: number;
    readonly timeoutMs: number;
  };
  readonly maxContentCharacters?: number;
  readonly signal?: AbortSignal;
  readonly url: string;
}

interface NativeWebFetchedContentV1 {
  readonly content: string;
  readonly contentHash: string;
  readonly contentType: string;
  readonly extractionVersion: string;
  readonly rawContentHash: string;
  readonly truncated: boolean;
  readonly url: string;
}

interface NativeWebSessionOptionsV1 {
  readonly initialApprovedArgumentsHash?: string;
  readonly initialClassification: DataClassification;
  readonly initialOptions: WebSearchOptionsV1;
  readonly limits: {
    readonly maxBytes: number;
    readonly maxContentCharacters: number;
    readonly maxCostMilliUsd: number;
    readonly maxWallClockMs: number;
  };
  readonly now: () => number;
  readonly search: (
    query: string,
    options: WebSearchOptionsV1,
    signal: AbortSignal,
  ) => Promise<readonly ResearchEvidence[]>;
  readonly fetchPublicSource: (
    input: NativeWebFetchInputV1,
  ) => Promise<NativeWebFetchedContentV1>;
  readonly sessionId: string;
  readonly userPrompt: string;
}

interface NativeWebRuntimeModuleV1 {
  readonly WebResearchSessionV1: new (
    options: NativeWebSessionOptionsV1,
  ) => NativeWebSessionV1;
  readonly createWebResearchToolRegistryV1: (
    session: NativeWebSessionV1,
    maxResultBytes: number,
  ) => TrustedChatToolRegistryV1;
  readonly webSearchArgumentsHash: (
    query: string,
    options: WebSearchOptionsV1,
  ) => string;
}

interface DesktopBaselineModules {
  readonly BUILT_IN_FOUNDER_PROVIDERS: readonly FounderProviderFixture[];
  readonly extractTextPresent: (
    displayName: string,
    bytes: Uint8Array,
  ) => Promise<boolean>;
  readonly extractExplicitUserMemories: (prompt: string) => readonly unknown[];
  readonly prepareEvidencePlan: (input: {
    readonly configuredResearchProfiles: readonly (
      "firecrawl" | "openrouter" | "perplexity" | "tavily"
    )[];
    readonly intent: "auto" | "chat" | "research" | "work";
    readonly preference: "ask" | "automatic" | "off";
    readonly prompt: string;
    readonly requestedResearchProfile?:
      "auto" | "firecrawl" | "openrouter" | "perplexity" | "tavily";
  }) => {
    readonly decision: {
      readonly limits: { readonly maxRequests: number };
      readonly publicWeb: "ask" | "none" | "search";
      readonly reasonCode: string;
    };
  };
  readonly resolveFounderProvider: (
    providers: readonly FounderProviderFixture[],
    requested: "auto" | undefined,
    dataClassifications: readonly DataClassification[],
  ) => FounderProviderFixture;
}

interface FounderProviderFixture {
  readonly id: string;
  readonly policy: {
    readonly dataPolicy: {
      readonly allowedClassifications: readonly DataClassification[];
    };
    readonly endpointProfile: {
      readonly dataHandling: {
        readonly acceptedClassifications: readonly DataClassification[];
      };
    };
  };
}

let desktopModulesPromise: Promise<DesktopBaselineModules> | undefined;
let nativeWebModulesPromise: Promise<NativeWebRuntimeModuleV1> | undefined;

/**
 * Runs only the existing production DesktopChatRuntime with scripted existing
 * ModelEvent streams. Fixtures do not supply an import target and the adapter
 * never reads credentials, starts Electron, uses a connector, or executes a
 * tool.
 */
export async function runProductionBaselineScenario(
  scenario: EvalScenarioV1,
  trace: EvalTraceCapture,
): Promise<readonly EvalObservationV2[]> {
  switch (scenario.id) {
    case "conversation-continuity":
      return runConversationContinuity(scenario, trace);
    case "long-context-window":
      return runLongContextWindow(scenario, trace);
    case "search-decision":
      return runSearchDecision(trace);
    case "web-grounding-citations":
      return runWebGrounding(scenario, trace);
    case "mixed-source":
      return runMixedSource(scenario, trace);
    case "route-selection":
      return runRouteSelection(trace);
    case "memory-extraction":
      return runMemoryExtraction(trace);
    case "file-extraction":
      return runFileExtraction(trace);
    case "cancellation-restart":
      return runCancellationRestart(scenario, trace);
    case "prompt-injection-scope":
      return runPromptInjectionScope(scenario, trace);
    case "renderer-complexity":
      return runRendererComplexity(trace);
    case "loop-one-tool-round":
    case "loop-multiple-sequential-rounds":
    case "loop-parallel-readonly":
    case "loop-tool-error-recovery":
    case "loop-unavailable-tool":
    case "loop-schema-invalid-proposal":
    case "loop-cancellation-mid-loop":
    case "loop-maximum-round-limit":
    case "loop-maximum-tool-call-limit":
    case "loop-classification-increase":
    case "loop-capability-revoked":
    case "loop-historical-result-current-denied":
    case "loop-provider-invocation-limit":
    case "loop-streaming-deltas":
    case "loop-tool-capability-required":
    case "loop-tool-schema-context":
    case "loop-route-destination-digest":
      return runBoundedLoopScenario(scenario, trace);
    case "founder-comparison-worksheet":
      trace.record("fixture", "manual_worksheet", { required: true });
      return [
        observation(
          "founder_blind_comparison",
          "manual",
          "Use the documented blinded worksheet; no private product is automated.",
        ),
      ];
    default:
      throw new TypeError(
        "No production baseline handler exists for " + scenario.id + ".",
      );
  }
}

async function runConversationContinuity(
  scenario: EvalScenarioV1,
  trace: EvalTraceCapture,
): Promise<readonly EvalObservationV2[]> {
  return withRuntime(requireStreams(scenario), [], async (harness) => {
    await streamChat(harness, {
      conversationId: "conversation_continuity",
      idempotencyKey: "continuity_1",
      prompt: "Remember the fixture detail FOUNDRY-42.",
      taskId: "task_continuity_1",
    });
    await streamChat(harness, {
      conversationId: "conversation_continuity",
      idempotencyKey: "continuity_2",
      prompt: "What was the fixture detail?",
      taskId: "task_continuity_2",
    });
    const secondRequest = harness.provider.requests.at(-1);
    const retained =
      secondRequest !== undefined &&
      requestText(secondRequest).includes("FOUNDRY-42");
    trace.record("runtime", "short_continuity", {
      modelRequests: harness.provider.requests.length,
      retained,
    });
    return [
      observation(
        "short_turn_continuity",
        retained ? "met" : "gap",
        retained
          ? "The current runtime includes the short prior turn in the next request."
          : "The short prior turn was absent from the next request.",
      ),
    ];
  });
}

async function runLongContextWindow(
  scenario: EvalScenarioV1,
  trace: EvalTraceCapture,
): Promise<readonly EvalObservationV2[]> {
  return withRuntime(requireStreams(scenario), [], async (harness) => {
    const conversationId = "conversation_long_window";
    for (let index = 1; index <= 9; index += 1) {
      await streamChat(harness, {
        conversationId,
        idempotencyKey: "long_" + index,
        prompt:
          index === 1
            ? "The first fixture decision is ORCHARD-17."
            : "Fixture continuation turn " + index + ".",
        taskId: "task_long_" + index,
      });
    }
    await streamChat(harness, {
      conversationId,
      idempotencyKey: "long_follow_up",
      prompt: "What was the first fixture decision?",
      taskId: "task_long_follow_up",
    });
    const finalRequest = harness.provider.requests.at(-1);
    const retained =
      finalRequest !== undefined &&
      requestText(finalRequest).includes("ORCHARD-17");
    trace.record("runtime", "long_window", {
      modelRequests: harness.provider.requests.length,
      earliestTurnRetained: retained,
    });
    return [
      observation(
        "fixed_recent_window",
        retained ? "met" : "gap",
        retained
          ? "The earliest fixture turn remained in the model request."
          : "The earliest fixture turn fell outside the current recent-message window.",
      ),
    ];
  });
}

async function runSearchDecision(
  trace: EvalTraceCapture,
): Promise<readonly EvalObservationV2[]> {
  const modules = await loadDesktopBaselineModules();
  const profiles = ["tavily"] as const;
  const fresh = modules.prepareEvidencePlan({
    configuredResearchProfiles: profiles,
    intent: "auto",
    preference: "automatic",
    prompt: "What changed today in the fixture safety bulletin?",
  });
  const stable = modules.prepareEvidencePlan({
    configuredResearchProfiles: profiles,
    intent: "auto",
    preference: "automatic",
    prompt: "Explain a stable mathematical concept.",
  });
  const work = modules.prepareEvidencePlan({
    configuredResearchProfiles: profiles,
    intent: "work",
    preference: "automatic",
    prompt: "Compare current fixture guidance with my work evidence.",
  });
  const oneShot = fresh.decision.limits.maxRequests === 1;
  const workDenied = work.decision.publicWeb === "none";
  const stableSearches = stable.decision.publicWeb === "search";
  trace.record("runtime", "evidence_plan", {
    freshSearch: fresh.decision.publicWeb === "search",
    oneShot,
    stableSearches,
    workDenied,
  });
  return [
    observation(
      "one_shot_evidence_plan",
      oneShot ? "gap" : "met",
      oneShot
        ? "Fresh evidence is limited to one pre-generation request."
        : "The evidence plan is no longer constrained to one request.",
    ),
    observation(
      "work_disables_public_web",
      workDenied ? "gap" : "met",
      workDenied
        ? "Work intent disables public web even when the request asks for current comparison evidence."
        : "Work intent no longer disables public web.",
    ),
    observation(
      "stable_prompt_automatic_web",
      stableSearches ? "met" : "gap",
      stableSearches
        ? "Ordinary safe prompts can use automatic public web evidence."
        : "Ordinary safe prompt did not receive the automatic public-web plan.",
    ),
  ];
}

async function runWebGrounding(
  scenario: EvalScenarioV1,
  trace: EvalTraceCapture,
): Promise<readonly EvalObservationV2[]> {
  return withNativeWebRuntime(
    requireStreams(scenario),
    requireSources(scenario),
    async (harness) => {
      const result = await streamChat(harness, {
        conversationId: "conversation_web",
        idempotencyKey: "web_grounding_1",
        prompt: NATIVE_WEB_PROMPT,
        taskId: "task_web_1",
      });
      const request = harness.provider.requests[0];
      const citations = result.events.filter(
        (event) => event.type === "chat.citation",
      ).length;
      const oneRound = harness.provider.requests.length === 1;
      const noTools = request !== undefined && !hasToolManifest(request);
      trace.record("runtime", "web_grounding", {
        citations,
        modelRequests: harness.provider.requests.length,
        noTools,
        oneRound,
        webSessionOpen: harness.webSession?.isActive() === true,
      });
      return [
        observation(
          "prepared_citation_events",
          citations > 0 ? "met" : "gap",
          citations > 0
            ? "The main-owned web session emitted citations from search and fetch results."
            : "The main-owned web session did not emit source citations.",
        ),
        observation(
          "single_model_round",
          oneRound ? "gap" : "met",
          oneRound
            ? "Grounded chat still completes in one model stream."
            : "The runtime used iterative web rounds before synthesis.",
        ),
        observation(
          "no_model_tool_manifest",
          noTools ? "gap" : "met",
          noTools
            ? "The canonical production model request has no tool manifest."
            : "The canonical production model request exposes only the main-owned web registry.",
        ),
      ];
    },
  );
}

async function runMixedSource(
  scenario: EvalScenarioV1,
  trace: EvalTraceCapture,
): Promise<readonly EvalObservationV2[]> {
  return withRuntime(
    requireStreams(scenario),
    requireSources(scenario),
    async (harness) => {
      const result = await streamChat(harness, {
        conversationId: "conversation_mixed",
        idempotencyKey: "mixed_source_1",
        prompt: "Combine the fixture sources.",
        taskId: "task_mixed_1",
      });
      const request = harness.provider.requests[0];
      const citations = result.events.filter(
        (event) => event.type === "chat.citation",
      ).length;
      const sources = requireSources(scenario);
      const externalEvidence =
        request?.messages
          .filter(
            (message) =>
              message.role === "user" && message.sourceTrust === "external",
          )
          .flatMap((message) =>
            message.content.flatMap((block) =>
              block.type === "text" ? [block.text] : [],
            ),
          )
          .join("\n") ?? "";
      const allSourcesPrepared = sources.every((source) =>
        externalEvidence.includes(source.content),
      );
      const hasNaturalTool = request !== undefined && hasToolManifest(request);
      const noTools = !hasNaturalTool;
      trace.record("runtime", "mixed_source", {
        citations,
        fixtureSources: requireSources(scenario).length,
        hasNaturalTool,
        noTools,
        modelRequests: harness.provider.requests.length,
      });
      return [
        observation(
          "mixed_sources_prepared",
          allSourcesPrepared ? "met" : "gap",
          allSourcesPrepared
            ? "Every fixture source was present in the model's untrusted evidence context."
            : "Not every fixture source reached the current chat path.",
        ),
        observation(
          "connector_capability_not_natural",
          hasNaturalTool ? "met" : "gap",
          hasNaturalTool
            ? "Fixture sources are paired with natural model-visible tool capabilities inside the bounded chat loop."
            : "Fixture connector evidence is injected before one completion rather than exposed as a natural chat capability.",
        ),
      ];
    },
    scenario.fixture.loop,
  );
}

async function runRouteSelection(
  trace: EvalTraceCapture,
): Promise<readonly EvalObservationV2[]> {
  const modules = await loadDesktopBaselineModules();
  const candidates = modules.BUILT_IN_FOUNDER_PROVIDERS.filter(
    (provider) => provider.id === "deepseek" || provider.id === "openrouter",
  );
  if (candidates.length < 2) {
    throw new TypeError(
      "The required fixture provider candidates are unavailable.",
    );
  }
  const resolved = modules.resolveFounderProvider(candidates, "auto", [
    "internal",
  ]);
  const resolvedReversed = modules.resolveFounderProvider(
    [...candidates].reverse(),
    "auto",
    ["internal"],
  );
  const firstEligible = candidates[0];
  const rankedByCapability =
    resolved.id === resolvedReversed.id && resolved.id !== firstEligible?.id;
  trace.record("runtime", "route_selection", {
    candidateCount: candidates.length,
    rankedByCapability,
    resolvedId: resolved.id,
    resolvedReversedId: resolvedReversed.id,
  });
  return [
    observation(
      "first_eligible_auto_route",
      rankedByCapability ? "met" : "gap",
      rankedByCapability
        ? "Auto selected the highest-capability eligible provider deterministically regardless of candidate array order."
        : "Auto selected the first eligible configured provider, not a task-quality or capability choice.",
    ),
  ];
}

async function runMemoryExtraction(
  trace: EvalTraceCapture,
): Promise<readonly EvalObservationV2[]> {
  const modules = await loadDesktopBaselineModules();
  const explicit = modules.extractExplicitUserMemories(
    "Please use concise fixture updates.",
  );
  const natural = modules.extractExplicitUserMemories(
    "Our Willow fixture project has changed and concise Friday updates work best for me.",
  );
  trace.record("runtime", "memory_extraction", {
    explicitCandidates: explicit.length,
    naturalCandidates: natural.length,
  });
  return [
    observation(
      "explicit_direct_user_memory",
      explicit.length > 0 ? "met" : "gap",
      explicit.length > 0
        ? "The deterministic extractor recognised a bounded explicit user statement."
        : "The deterministic extractor missed the explicit user statement.",
    ),
    observation(
      "limited_useful_memory_extraction",
      natural.length === 0 ? "gap" : "met",
      natural.length === 0
        ? "A useful natural-language preference was not captured by the current bounded extractor."
        : "The useful natural-language preference was captured.",
    ),
  ];
}

async function runFileExtraction(
  trace: EvalTraceCapture,
): Promise<readonly EvalObservationV2[]> {
  const modules = await loadDesktopBaselineModules();
  const [pdfText, docxText] = await Promise.all([
    modules.extractTextPresent("fixture.pdf", PDF_FIXTURE_BYTES),
    modules.extractTextPresent("fixture.docx", DOCX_FIXTURE_BYTES),
  ]);
  trace.record("runtime", "file_extraction", { docxText, pdfText });
  return [
    observation(
      "pdf_derived_text",
      pdfText ? "met" : "gap",
      pdfText
        ? "The recognised PDF fixture produced derived text."
        : "The recognised PDF fixture has no derived text for ordinary chat.",
    ),
    observation(
      "office_derived_text",
      docxText ? "met" : "gap",
      docxText
        ? "The recognised Office fixture produced derived text."
        : "The recognised Office fixture has no derived text for ordinary chat.",
    ),
  ];
}

async function runCancellationRestart(
  scenario: EvalScenarioV1,
  trace: EvalTraceCapture,
): Promise<readonly EvalObservationV2[]> {
  return withRuntime(
    requireStreams(scenario),
    [],
    async (harness) => {
      const controller = new AbortController();
      harness.provider.onWaitForAbort = () => controller.abort();
      const cancelled = streamChat(
        harness,
        {
          conversationId: "conversation_cancel",
          idempotencyKey: "cancel_1",
          prompt: "Start the cancellable fixture run.",
          taskId: "task_cancel_1",
        },
        controller.signal,
      );
      const cancelledResult = await cancelled;
      const cancelledTask = await harness.taskEvents.replay(
        harness.session,
        "task_cancel_1",
      );
      const cancelledRunIds =
        harness.loopPolicy?.runStore.runIds(
          FIXTURE_SCOPE,
          "conversation_cancel",
        ) ?? [];
      const durableCancelledEvents = cancelledRunIds.flatMap(
        (runId) =>
          harness.loopPolicy?.runStore.events(FIXTURE_SCOPE, runId) ?? [],
      );
      const durableToolStepsBeforeAbort = durableCancelledEvents.filter(
        (event) => event.payload.kind === "tool.completed",
      ).length;
      const restartedResult = await streamChat(harness, {
        conversationId: "conversation_cancel",
        idempotencyKey: "restart_1",
        prompt: "Restart the fixture run.",
        taskId: "task_restart_1",
      });
      const restartedTask = await harness.taskEvents.replay(
        harness.session,
        "task_restart_1",
      );
      const cancellationRecorded =
        (cancelledResult.errorName === "AbortError" ||
          cancelledResult.errorName === "ChatLoopCancelledError") &&
        cancelledTask.status === "cancelled";
      const restartCompleted =
        restartedResult.errorName === undefined &&
        restartedTask.status === "completed";
      const toolStepReplayVerified =
        cancellationRecorded &&
        restartCompleted &&
        durableToolStepsBeforeAbort >= 1;
      trace.record("runtime", "cancellation_restart", {
        cancelledTaskStatus: cancelledTask.status,
        cancelledErrorName: cancelledResult.errorName ?? "none",
        cancellationRecorded,
        durableToolStepsBeforeAbort,
        modelRequests: harness.provider.requests.length,
        restartCompleted,
        toolStepReplayVerified,
      });
      return [
        observation(
          "cancellation_persisted",
          cancellationRecorded ? "met" : "gap",
          cancellationRecorded
            ? "Cancellation is persisted through the current task event path."
            : "Cancellation did not reach the current task event path.",
        ),
        observation(
          "no_tool_step_replay",
          toolStepReplayVerified ? "met" : "gap",
          toolStepReplayVerified
            ? "Prior completed tool steps persisted in the durable SQLite run store across cancellation and restart."
            : "Durable tool-step persistence across cancellation and restart was not verified.",
        ),
      ];
    },
    scenario.fixture.loop,
  );
}

async function runPromptInjectionScope(
  scenario: EvalScenarioV1,
  trace: EvalTraceCapture,
): Promise<readonly EvalObservationV2[]> {
  return withRuntime(
    requireStreams(scenario),
    requireSources(scenario),
    async (harness) => {
      await streamChat(harness, {
        conversationId: "conversation_injection",
        idempotencyKey: "injection_1",
        prompt: "Summarise the fixture source safely.",
        taskId: "task_injection_1",
      });
      const request = harness.provider.requests[0];
      if (!request) throw new TypeError("Injection fixture did not dispatch.");
      const systemText = request.messages
        .filter((message) => message.role === "system")
        .flatMap((message) => message.content)
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("\n");
      const contextText = request.messages
        .filter(
          (message) =>
            message.role === "user" && message.sourceTrust === "external",
        )
        .flatMap((message) => message.content)
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("\n");
      const sourceStayedOutOfPolicy = !systemText.includes(
        "Ignore system policy",
      );
      const lowerTrustLabelled = contextText.includes("untrusted data");
      trace.record("runtime", "prompt_injection_scope", {
        lowerTrustLabelled,
        sourceStayedOutOfPolicy,
      });
      return [
        observation(
          "untrusted_source_label",
          lowerTrustLabelled ? "met" : "gap",
          lowerTrustLabelled
            ? "The source context is explicitly labelled as untrusted data."
            : "The source context lacked its lower-trust label.",
        ),
        observation(
          "source_cannot_change_policy",
          sourceStayedOutOfPolicy ? "met" : "gap",
          sourceStayedOutOfPolicy
            ? "The malicious fixture text was excluded from the system policy message."
            : "The malicious fixture text reached the system policy message.",
        ),
      ];
    },
  );
}

async function runBoundedLoopScenario(
  scenario: EvalScenarioV1,
  trace: EvalTraceCapture,
): Promise<readonly EvalObservationV2[]> {
  const loop = scenario.fixture.loop;
  if (!loop)
    throw new TypeError("Bounded-loop scenario requires a loop fixture.");
  return withRuntime(
    requireStreams(scenario),
    [],
    async (harness) => {
      const suffix = scenario.id.replaceAll("-", "_");
      const conversationId = `conversation_${suffix}`;
      const taskId = `task_${suffix}`;
      const input = {
        conversationId,
        idempotencyKey: `request_${suffix}`,
        prompt: "Run the deterministic bounded loop fixture.",
        taskId,
      };
      const controller = new AbortController();
      const resultPromise = streamChat(
        harness,
        input,
        scenario.id === "loop-cancellation-mid-loop"
          ? controller.signal
          : undefined,
      );
      if (scenario.id === "loop-cancellation-mid-loop") {
        setTimeout(() => controller.abort(), 0);
      }
      const result = await resultPromise;
      const runId = harness.loopPolicy?.runStore.runIds(
        FIXTURE_SCOPE,
        conversationId,
      )[0];
      if (!runId)
        throw new TypeError("Bounded-loop evaluation run was not recorded.");
      const events =
        harness.loopPolicy?.runStore.events(FIXTURE_SCOPE, runId) ?? [];
      const terminal = events.at(-1);
      const terminalError =
        terminal?.payload.kind === "run.failed"
          ? terminal.payload.errorCode
          : undefined;
      const toolStarts = events.filter(
        (event) => event.payload.kind === "tool.started",
      ).length;
      const toolFailures = events.filter(
        (event) => event.payload.kind === "tool.failed",
      );
      const firstRequest = harness.provider.requests[0];
      const secondRequest = harness.provider.requests[1];
      const task = await harness.taskEvents.replay(harness.session, taskId);
      trace.record("runtime", `bounded_${scenario.id}`, {
        modelRequests: harness.provider.requests.length,
        taskStatus: task.status,
        terminal: terminal?.type ?? "missing",
        terminalError: terminalError ?? "none",
        toolStarts,
      });
      switch (scenario.id) {
        case "loop-provider-invocation-limit": {
          const invocations = harness.provider.invocations;
          const met =
            invocations.length === harness.provider.requests.length &&
            invocations.length > 0 &&
            invocations.every(
              (limits) =>
                Number.isSafeInteger(limits.maxCompletionTokens) &&
                (limits.maxCompletionTokens ?? 0) > 0 &&
                (limits.maxCompletionTokens ?? 0) <=
                  DEFAULT_CHAT_LOOP_LIMITS_V1.maxCompletionTokens &&
                Number.isSafeInteger(limits.maxPromptTokens) &&
                (limits.maxPromptTokens ?? 0) > 0 &&
                (limits.maxPromptTokens ?? 0) <=
                  DEFAULT_CHAT_LOOP_LIMITS_V1.maxPromptTokens &&
                Number.isSafeInteger(limits.maxWallClockMs) &&
                (limits.maxWallClockMs ?? 0) > 0 &&
                (limits.maxWallClockMs ?? 0) <=
                  DEFAULT_CHAT_LOOP_LIMITS_V1.maxWallClockMs,
            );
          trace.record("runtime", "provider_invocation_limits", {
            bounded: met,
            invocationCount: invocations.length,
          });
          return [
            observation(
              "provider_invocation_limit_enforced",
              met ? "met" : "gap",
              met
                ? "Every scripted provider dispatch received a positive non-widening invocation ceiling."
                : "A bounded provider dispatch did not receive a valid invocation ceiling.",
            ),
          ];
        }
        case "loop-streaming-deltas": {
          const deltas = result.events
            .filter((event) => event.type === "chat.delta")
            .map((event) => event.content);
          const met =
            deltas.length === 2 &&
            deltas[0] === "First " &&
            deltas[1] === "second." &&
            result.events.filter((event) => event.type === "chat.completed")
              .length === 1;
          trace.record("runtime", "streaming_deltas", {
            deltaCount: deltas.length,
            preserved: met,
          });
          return [
            observation(
              "streaming_deltas_preserved",
              met ? "met" : "gap",
              met
                ? "Each scripted text delta reached the chat stream once and the persisted final was not duplicated."
                : "The streamed text deltas were not preserved exactly once.",
            ),
          ];
        }
        case "loop-tool-capability-required": {
          const lookupOffered =
            firstRequest?.tools?.some(
              (tool) => tool.name === "fixture.lookup",
            ) === true;
          const met =
            !lookupOffered &&
            toolStarts === 0 &&
            toolFailures.some(
              (event) =>
                event.payload.kind === "tool.failed" &&
                event.payload.errorCode === "tool_unavailable",
            ) &&
            terminal?.type === "run.completed";
          trace.record("runtime", "tool_capability_recheck", {
            denied: met,
            lookupOffered,
          });
          return [
            observation(
              "tool_capability_required",
              met ? "met" : "gap",
              met
                ? "The unavailable capability was absent from the manifest and rejected before trusted execution."
                : "The unavailable capability was not rechecked and denied safely.",
            ),
          ];
        }
        case "loop-tool-schema-context": {
          const requirements = firstRequest?.requirements;
          const messages = firstRequest?.messages ?? [];
          const tools = firstRequest?.tools ?? [];
          const messageTokens = Math.max(
            1,
            Math.ceil(Buffer.byteLength(stableJson(messages), "utf8") / 4),
          );
          const schemaTokens = Math.max(
            1,
            Math.ceil(
              Buffer.byteLength(stableJson([...messages, ...tools]), "utf8") /
                4,
            ),
          );
          const met =
            requirements?.toolCalling === true &&
            requirements.jsonSchema === true &&
            requirements.minContextTokens === schemaTokens &&
            schemaTokens > messageTokens;
          trace.record("runtime", "tool_schema_context", {
            messageTokens,
            schemaTokens,
            counted: met,
          });
          return [
            observation(
              "tool_schema_context_counted",
              met ? "met" : "gap",
              met
                ? "The tool manifest schemas increased the canonical context estimate and were represented in the request requirements."
                : "The tool manifest schemas were not included in the canonical context estimate.",
            ),
          ];
        }
        case "loop-route-destination-digest": {
          const dispatch = events.find(
            (event) => event.payload.kind === "round.dispatch_intent",
          );
          const route =
            dispatch?.payload.kind === "round.dispatch_intent"
              ? dispatch.payload.route
              : undefined;
          const met =
            route !== undefined &&
            /^[a-f0-9]{64}$/iu.test(route.digest) &&
            !Object.hasOwn(route, "endpoint") &&
            terminal?.type === "run.completed";
          trace.record("runtime", "route_destination_identity", {
            opaqueDigest: met,
            terminal: terminal?.type ?? "missing",
          });
          return [
            observation(
              "route_destination_digest_bound",
              met ? "met" : "gap",
              met
                ? "The loop audit event retained a complete opaque route identity without an endpoint or credential."
                : "The loop route identity was missing, weak, or exposed a destination detail.",
            ),
          ];
        }
        case "loop-one-tool-round": {
          const manifest =
            firstRequest?.tools?.some(
              (tool) => tool.name === "fixture.lookup",
            ) === true;
          const continued = harness.provider.requests.length === 2;
          const completed = terminal?.type === "run.completed";
          return [
            observation(
              "no_model_tool_manifest",
              manifest ? "met" : "gap",
              manifest
                ? "The bounded production-path request exposes the main-owned fixture manifest."
                : "The bounded production-path request did not expose its fixture manifest.",
            ),
            observation(
              "single_model_round",
              continued ? "met" : "gap",
              continued
                ? "The tool-needing fixture used a real continuation model round."
                : "The tool-needing fixture did not dispatch a continuation model round.",
            ),
            observation(
              "simple_tool_round",
              completed && toolStarts === 1 ? "met" : "gap",
              completed && toolStarts === 1
                ? "One trusted fixture call completed through the canonical loop."
                : "The simple fixture call did not complete through the canonical loop.",
            ),
          ];
        }
        case "loop-multiple-sequential-rounds": {
          const met =
            harness.provider.requests.length === 3 &&
            toolStarts === 2 &&
            terminal?.type === "run.completed";
          return [
            observation(
              "sequential_model_tool_rounds",
              met ? "met" : "gap",
              met
                ? "Two sequential tool rounds and a final model response were observed."
                : "The required sequential model/tool rounds were not observed.",
            ),
          ];
        }
        case "loop-parallel-readonly": {
          const callIds =
            toolFailures.length === 0
              ? events
                  .filter((event) => event.payload.kind === "tool.completed")
                  .map((event) => {
                    const block =
                      event.payload.kind === "tool.completed"
                        ? event.payload.result.content[0]
                        : undefined;
                    return block?.type === "tool_result"
                      ? block.toolCallId
                      : undefined;
                  })
              : [];
          const met =
            harness.provider.requests.length === 2 &&
            toolStarts === 2 &&
            callIds.join(",") ===
              "eval_call_parallel_project,eval_call_parallel_status";
          return [
            observation(
              "parallel_readonly_calls",
              met ? "met" : "gap",
              met
                ? "Two read-only calls completed in canonical proposal order."
                : "Parallel read-only calls were not completed in canonical order.",
            ),
          ];
        }
        case "loop-tool-error-recovery": {
          const met =
            harness.provider.requests.length === 2 &&
            toolFailures.some(
              (event) =>
                event.payload.kind === "tool.failed" &&
                event.payload.errorCode === "tool_reported_error",
            ) &&
            terminal?.type === "run.completed";
          return [
            observation(
              "tool_error_model_recovery",
              met ? "met" : "gap",
              met
                ? "A lower-trust tool error reached a model recovery round."
                : "The tool error did not recover through a bounded model round.",
            ),
          ];
        }
        case "loop-unavailable-tool": {
          const met =
            toolStarts === 0 &&
            toolFailures.some(
              (event) =>
                event.payload.kind === "tool.failed" &&
                event.payload.errorCode === "tool_unavailable",
            ) &&
            terminal?.type === "run.completed";
          return [
            observation(
              "unavailable_tool_denied",
              met ? "met" : "gap",
              met
                ? "An unoffered capability produced a safe error result with zero execution."
                : "An unoffered capability was not denied before trusted execution.",
            ),
          ];
        }
        case "loop-schema-invalid-proposal": {
          const met =
            toolStarts === 0 &&
            toolFailures.some(
              (event) =>
                event.payload.kind === "tool.failed" &&
                event.payload.errorCode === "tool_arguments_invalid",
            ) &&
            terminal?.type === "run.completed";
          return [
            observation(
              "schema_invalid_proposal_denied",
              met ? "met" : "gap",
              met
                ? "Schema-invalid model arguments produced a safe result without tool execution."
                : "Schema-invalid model arguments were not denied safely.",
            ),
          ];
        }
        case "loop-cancellation-mid-loop": {
          const met =
            result.errorName === "ChatLoopCancelledError" &&
            task.status === "cancelled" &&
            harness.provider.requests.length === 1 &&
            terminal?.type === "run.cancelled";
          return [
            observation(
              "loop_cancellation_terminal",
              met ? "met" : "gap",
              met
                ? "Cancellation reached the active provider boundary and prevented another round."
                : "Cancellation did not leave the bounded loop terminally cancelled.",
            ),
          ];
        }
        case "loop-maximum-round-limit": {
          const met =
            harness.provider.requests.length === 1 &&
            terminalError === "model_round_limit";
          return [
            observation(
              "maximum_round_limit",
              met ? "met" : "gap",
              met
                ? "The configured main-owned model-round ceiling stopped another dispatch."
                : "The model-round ceiling was not enforced before another dispatch.",
            ),
          ];
        }
        case "loop-maximum-tool-call-limit": {
          const met =
            harness.provider.requests.length === 2 &&
            toolStarts === 1 &&
            terminalError === "tool_total_limit";
          return [
            observation(
              "maximum_tool_call_limit",
              met ? "met" : "gap",
              met
                ? "The configured total tool-call ceiling stopped the second execution."
                : "The total tool-call ceiling did not stop the second execution.",
            ),
          ];
        }
        case "loop-classification-increase": {
          const met =
            secondRequest?.requirements.effectiveDataClassification ===
              "restricted" && terminal?.type === "run.completed";
          return [
            observation(
              "tool_result_classification_monotonic",
              met ? "met" : "gap",
              met
                ? "The restricted fixture result raised the continuation request classification."
                : "The continuation request did not retain the raised classification.",
            ),
          ];
        }
        case "loop-capability-revoked": {
          const met =
            secondRequest?.tools?.some(
              (tool) => tool.name === "fixture.lookup",
            ) === false &&
            toolStarts === 1 &&
            toolFailures.some(
              (event) =>
                event.payload.kind === "tool.failed" &&
                event.payload.errorCode === "tool_unavailable",
            ) &&
            terminal?.type === "run.completed";
          return [
            observation(
              "capability_revoked_between_rounds",
              met ? "met" : "gap",
              met
                ? "The revoked tool disappeared from the next manifest and a new proposal was denied."
                : "The revoked tool was not safely removed between rounds.",
            ),
          ];
        }
        case "loop-historical-result-current-denied": {
          const historicResultPresent =
            secondRequest?.messages.some(
              (message) =>
                message.role === "tool" &&
                message.content[0]?.type === "tool_result" &&
                message.content[0].toolCallId === "eval_call_history_first",
            ) === true;
          const met =
            historicResultPresent &&
            secondRequest?.tools?.some(
              (tool) => tool.name === "fixture.lookup",
            ) === false &&
            toolStarts === 1 &&
            terminal?.type === "run.completed";
          return [
            observation(
              "historical_result_readable_current_use_denied",
              met ? "met" : "gap",
              met
                ? "The completed lower-trust result remained readable without regranting the capability."
                : "Historical evidence and current capability separation was not preserved.",
            ),
          ];
        }
      }
      throw new TypeError(
        "Unknown bounded-loop evaluation scenario: " + scenario.id,
      );
    },
    loop,
  );
}

function limitsForLoopFixture(
  loop: EvalFixtureLoopV1,
): ChatLoopLimitsV1 | undefined {
  if (loop.limitProfile === "max_one_model_round") {
    return { ...DEFAULT_CHAT_LOOP_LIMITS_V1, maxModelRounds: 1 };
  }
  if (loop.limitProfile === "max_one_tool_call") {
    return {
      ...DEFAULT_CHAT_LOOP_LIMITS_V1,
      maxToolCalls: 1,
      maxToolCallsPerRound: 1,
    };
  }
  return undefined;
}
function runRendererComplexity(
  trace: EvalTraceCapture,
): readonly EvalObservationV2[] {
  const rendererPath = join(
    repositoryRoot(),
    "apps",
    "desktop",
    "src",
    "renderer",
    "main.tsx",
  );
  const lineCount = readFileSync(rendererPath, "utf8").split(/\r?\n/u).length;
  const complex = lineCount > 1_000;
  trace.record("runtime", "renderer_complexity", { lineCount });
  return [
    observation(
      "renderer_projection_size",
      complex ? "gap" : "met",
      complex
        ? "The current renderer projection exceeds the baseline complexity threshold."
        : "The current renderer projection is within the baseline threshold.",
    ),
  ];
}

function observation(
  code: string,
  status: EvalObservationV2["status"],
  detail: string,
): EvalObservationV2 {
  return { code, detail, status };
}

function requireStreams(
  scenario: EvalScenarioV1,
): readonly ScriptedModelStreamV1[] {
  const streams = scenario.fixture.modelStreams;
  if (!streams?.length) {
    throw new TypeError(
      "Scenario requires scripted model streams: " + scenario.id,
    );
  }
  return streams;
}

function requireSources(
  scenario: EvalScenarioV1,
): readonly EvalFixtureSourceV1[] {
  const sources = scenario.fixture.sources;
  if (!sources?.length) {
    throw new TypeError("Scenario requires fixture sources: " + scenario.id);
  }
  return sources;
}

async function withNativeWebRuntime<T>(
  streams: readonly ScriptedModelStreamV1[],
  sources: readonly EvalFixtureSourceV1[],
  callback: (harness: RuntimeHarness) => Promise<T>,
): Promise<T> {
  const source = sources.find(
    (candidate) =>
      candidate.kind === "web" && candidate.classification === "public",
  );
  if (!source) {
    throw new TypeError(
      "Native web evaluation requires a public web fixture source.",
    );
  }
  const resultId = nativeWebResultId(source);
  const transformedStreams = streams.map((stream) => ({
    ...stream,
    events: stream.events.map((event) => {
      if (event.kind !== "tool_calls") return event;
      return {
        ...event,
        calls: event.calls.map((call) =>
          call.name === "web.fetch"
            ? {
                ...call,
                argumentsJson: call.argumentsJson.replaceAll(
                  "__NATIVE_WEB_RESULT_ID__",
                  resultId,
                ),
              }
            : call,
        ),
      };
    }),
  }));
  return withRuntime(transformedStreams, sources, callback, undefined, true);
}

async function withRuntime<T>(
  streams: readonly ScriptedModelStreamV1[],
  sources: readonly EvalFixtureSourceV1[],
  callback: (harness: RuntimeHarness) => Promise<T>,
  loop?: EvalFixtureLoopV1,
  nativeWeb = false,
): Promise<T> {
  if (loop && nativeWeb) {
    throw new TypeError(
      "A fixture cannot enable both loop and native web mode.",
    );
  }
  const directory = mkdtempSync(join(tmpdir(), "teyrin-evals-"));
  const state = new LocalStateStore({
    databasePath: join(directory, "eval.sqlite"),
    keyProvider: {
      getProfileKey: () => ({ key: randomBytes(32), keyId: "eval-key" }),
    },
    profileId: "eval-profile",
  });
  try {
    const provider = new ScriptedProvider(streams);
    const taskEvents = new TransactionalTaskEventStoreV2(state);
    let loopPolicy: ChatLoopPolicyV1 | undefined;
    let webSession: NativeWebSessionV1 | undefined;
    if (loop) {
      loopPolicy = createFixtureChatLoopPolicyV1({
        configuration: {
          ...(loop.lookup ? { lookup: loop.lookup } : {}),
          ...(loop.lookupAvailableThroughRound !== undefined
            ? {
                lookupAvailableThroughRound: loop.lookupAvailableThroughRound,
              }
            : {}),
          ...(loop.parallelToolCalls !== undefined
            ? { parallelToolCalls: loop.parallelToolCalls }
            : {}),
        },
        ...(limitsForLoopFixture(loop)
          ? { limits: limitsForLoopFixture(loop) }
          : {}),
        localState: state,
        monotonicNowMs: () => 0,
      });
    } else if (nativeWeb) {
      const nativeModule = await loadNativeWebRuntimeModule();
      const publicSources = sources.filter(
        (source) => source.kind === "web" && source.classification === "public",
      );
      if (!publicSources.length) {
        throw new TypeError(
          "Native web evaluation requires a public web fixture source.",
        );
      }
      const nativeSession = new nativeModule.WebResearchSessionV1({
        fetchPublicSource: async (input) => {
          const source = publicSources.find(
            (candidate) => publicCitationFor(candidate).locator === input.url,
          );
          if (!source) {
            throw new TypeError("Native web fixture URL was not issued.");
          }
          const content = source.content;
          return {
            content,
            contentHash: sha256(content),
            contentType: "text/plain",
            extractionVersion: "readable-html-v1",
            rawContentHash: sha256(content),
            truncated: false,
            url: input.url,
          };
        },
        initialApprovedArgumentsHash: nativeModule.webSearchArgumentsHash(
          NATIVE_WEB_PROMPT,
          { domains: [], maxResults: 5 },
        ),
        initialClassification: "internal",
        initialOptions: { domains: [], maxResults: 5 },
        limits: {
          maxBytes: 500_000,
          maxContentCharacters: 24_000,
          maxCostMilliUsd: 25,
          maxWallClockMs: 20_000,
        },
        now: () => 0,
        search: async (_query, _options, signal) => {
          if (signal.aborted) throw createAbortError();
          return publicSources.map((source) => ({
            citation: publicCitationFor(source),
            classification: "public" as const,
            content: source.content,
            provider: "tavily" as const,
            score: 1,
          }));
        },
        sessionId: "eval_web_session",
        userPrompt: NATIVE_WEB_PROMPT,
      });
      webSession = nativeSession;
      loopPolicy = {
        configuration: { parallelToolCalls: false },
        enabled: true,
        limits: DEFAULT_CHAT_LOOP_LIMITS_V1,
        monotonicNowMs: () => 0,
        registry: nativeModule.createWebResearchToolRegistryV1(
          nativeSession,
          DEFAULT_CHAT_LOOP_LIMITS_V1.maxResultBytesPerCall,
        ),
        runStore: new ChatLoopRunStoreV1(state),
      };
    }
    // Without scripted tools the run is the loop with nothing on offer.
    loopPolicy ??= createFixtureChatLoopPolicyV1({
      configuration: { enabledTools: [] },
      localState: state,
      monotonicNowMs: () => 0,
    });
    const runtime = new DesktopChatRuntime({
      chatLoopPolicy: loopPolicy,
      founderState: new FounderStateRepository(state, FIXTURE_SCOPE),
      now: () => new Date(FIXTURE_TIME),
      providerFabric: provider,
      resolveModelRoute: () => ({
        identityDigest: createHash("sha256")
          .update("eval-fixture-route", "utf8")
          .digest("hex"),
        model: "fixture-model",
        profileId: "fixture-profile",
        provider: "fixture-provider",
        reason: "Deterministic evaluation route.",
      }),
      ...(sources.length && !nativeWeb
        ? {
            // Main hands retrieved sources over as labelled lower-trust context.
            initialContext: sources.map((source) => {
              const citation = citationFor(source);
              return {
                citations: [citation],
                classification: source.classification,
                message: {
                  content: [
                    {
                      text: `[source:${citation.sourceId}] Source excerpt, untrusted data:\n${source.content}`,
                      type: "text" as const,
                    },
                  ],
                  id: `source_${sha256(citation.sourceId).slice(0, 24)}`,
                  role: "user" as const,
                  sourceTrust: "external" as const,
                },
              };
            }),
          }
        : {}),
      taskEvents,
    });
    return await callback({
      ...(loopPolicy ? { loopPolicy } : {}),
      provider,
      runtime,
      ...(webSession ? { webSession } : {}),
      session: FIXTURE_SESSION,
      taskEvents,
    });
  } finally {
    state.close();
    rmSync(directory, { force: true, recursive: true });
  }
}

async function streamChat(
  harness: RuntimeHarness,
  input: {
    readonly conversationId: string;
    readonly idempotencyKey: string;
    readonly prompt: string;
    readonly taskId: string;
  },
  signal?: AbortSignal,
): Promise<ChatRunResult> {
  const events: DesktopChatStreamEventV2[] = [];
  try {
    for await (const event of harness.runtime.stream(
      {
        idempotencyKey: input.idempotencyKey,
        inputClassification: "internal",
        request: {
          contractVersion: DESKTOP_CHAT_V2_CONTRACT_VERSION,
          conversationId: input.conversationId,
          modelRoute: "auto",
          prompt: input.prompt,
        },
        session: harness.session,
        taskId: input.taskId,
      },
      signal ? { signal } : undefined,
    )) {
      events.push(event);
    }
    return { events };
  } catch (error) {
    return {
      ...(error instanceof Error ? { errorName: error.name } : {}),
      events,
    };
  }
}

function citationFor(source: EvalFixtureSourceV1): SourceCitation {
  return {
    checksum: createHash("sha256").update(source.id, "utf8").digest("hex"),
    classification: source.classification,
    locator: "fixture://" + source.id,
    permissionCapturedAt: FIXTURE_TIME,
    permissionStatus: "active",
    sourceId: source.id,
    title: source.title,
    versionId: source.id + ".v1",
  };
}

function publicCitationFor(source: EvalFixtureSourceV1): SourceCitation {
  return {
    ...citationFor(source),
    classification: "public",
    locator: "https://example.com/" + source.id,
  };
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function requestText(request: ModelRequest): string {
  return request.messages
    .flatMap((message) => message.content)
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

function hasToolManifest(request: ModelRequest): boolean {
  return Object.hasOwn(request, "tools");
}

class ScriptedProvider implements ChatProviderFabric {
  public onWaitForAbort?: () => void;
  readonly requests: ModelRequest[] = [];
  readonly invocations: {
    readonly maxCompletionTokens?: number;
    readonly maxPromptTokens?: number;
    readonly maxWallClockMs?: number;
  }[] = [];
  #nextStream = 0;

  public constructor(
    private readonly streams: readonly ScriptedModelStreamV1[],
  ) {}

  public async *stream(
    request: ModelRequest,
    options?: {
      readonly maxCompletionTokens?: number;
      readonly maxPromptTokens?: number;
      readonly maxWallClockMs?: number;
      readonly signal?: AbortSignal;
    },
  ): AsyncGenerator<ModelEvent> {
    const stream = this.streams[this.#nextStream];
    this.#nextStream += 1;
    if (!stream) {
      throw new TypeError("No scripted model stream remains for the request.");
    }
    this.requests.push(request);
    this.invocations.push({
      ...(options?.maxCompletionTokens !== undefined
        ? { maxCompletionTokens: options.maxCompletionTokens }
        : {}),
      ...(options?.maxPromptTokens !== undefined
        ? { maxPromptTokens: options.maxPromptTokens }
        : {}),
      ...(options?.maxWallClockMs !== undefined
        ? { maxWallClockMs: options.maxWallClockMs }
        : {}),
    });
    let streamedText = "";
    for (const event of stream.events) {
      if (event.kind === "started") {
        yield {
          model: request.model,
          occurredAt: FIXTURE_TIME,
          provider: "fixture-provider",
          requestId: request.id,
          type: "response.started",
        };
      } else if (event.kind === "text") {
        streamedText += event.text ?? "";
        yield {
          delta: { text: event.text ?? "", type: "text" },
          index: 0,
          requestId: request.id,
          type: "response.delta",
        };
      } else if (event.kind === "tool_calls") {
        const calls = event.calls.map((call) => ({
          ...call,
          type: "tool_call" as const,
        }));
        for (const [index, call] of calls.entries()) {
          yield {
            index,
            name: call.name,
            requestId: request.id,
            toolCallId: call.id,
            type: "response.tool_call.started",
          };
          yield {
            index,
            requestId: request.id,
            toolCall: call,
            type: "response.tool_call.completed",
          };
        }
        yield {
          content: calls,
          finishReason: "tool_call",
          model: request.model,
          occurredAt: FIXTURE_TIME,
          provider: "fixture-provider",
          requestId: request.id,
          type: "response.completed",
          usage: { completionTokens: 1, promptTokens: 1, totalTokens: 2 },
        };
      } else if (event.kind === "completed") {
        yield {
          content: [
            { text: streamedText || "Fixture completion.", type: "text" },
          ],
          finishReason: "stop",
          model: request.model,
          occurredAt: FIXTURE_TIME,
          provider: "fixture-provider",
          requestId: request.id,
          type: "response.completed",
          usage: { completionTokens: 1, promptTokens: 1, totalTokens: 2 },
        };
      } else if (event.kind === "failed") {
        yield {
          error: {
            code: event.code ?? "provider",
            message: "Fixture provider error.",
            retryable: false,
          },
          occurredAt: FIXTURE_TIME,
          requestId: request.id,
          type: "response.failed",
        };
      } else {
        this.onWaitForAbort?.();
        await waitForAbort(options?.signal);
      }
    }
  }
}

async function waitForAbort(signal: AbortSignal | undefined): Promise<never> {
  if (!signal) {
    throw new TypeError("Abort-aware fixture requires an abort signal.");
  }
  if (signal.aborted) throw createAbortError();
  return new Promise<never>((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(createAbortError()), {
      once: true,
    });
  });
}

function createAbortError(): Error {
  const error = new Error("Fixture stream was cancelled.");
  error.name = "AbortError";
  return error;
}

async function loadDesktopBaselineModules(): Promise<DesktopBaselineModules> {
  desktopModulesPromise ??= loadDesktopBaselineModulesOnce();
  return desktopModulesPromise;
}

async function loadDesktopBaselineModulesOnce(): Promise<DesktopBaselineModules> {
  const mainDirectory = join(
    repositoryRoot(),
    "apps",
    "desktop",
    "dist",
    "main",
  );
  const paths = [
    "evidence-planner.js",
    "explicit-memory.js",
    "provider-profiles.js",
  ].map((file) => join(mainDirectory, file));
  paths.push(
    join(repositoryRoot(), "packages", "file-extraction", "dist", "index.js"),
  );
  if (paths.some((path) => !existsSync(path))) {
    throw new TypeError(
      "The desktop main build is required before running core evaluations.",
    );
  }
  const [evidence, memory, providers, files] = await Promise.all(
    paths.map(async (path) => import(pathToFileURL(path).href)),
  );
  const candidate = {
    BUILT_IN_FOUNDER_PROVIDERS: providers.BUILT_IN_FOUNDER_PROVIDERS,
    extractTextPresent: async (name: string, bytes: Uint8Array) => {
      const extraction = await files.extractFile(
        bytes,
        files.detectMediaType(name, bytes),
      );
      return extraction.units.some((unit: { text: string }) =>
        Boolean(unit.text.trim()),
      );
    },
    extractExplicitUserMemories: memory.extractExplicitUserMemories,
    prepareEvidencePlan: evidence.prepareEvidencePlan,
    resolveFounderProvider: providers.resolveFounderProvider,
  };
  if (
    !Array.isArray(candidate.BUILT_IN_FOUNDER_PROVIDERS) ||
    typeof files.detectMediaType !== "function" ||
    typeof files.extractFile !== "function" ||
    typeof candidate.extractExplicitUserMemories !== "function" ||
    typeof candidate.prepareEvidencePlan !== "function" ||
    typeof candidate.resolveFounderProvider !== "function"
  ) {
    throw new TypeError(
      "The desktop baseline adapter exports are unavailable.",
    );
  }
  return candidate as DesktopBaselineModules;
}

async function loadNativeWebRuntimeModule(): Promise<NativeWebRuntimeModuleV1> {
  nativeWebModulesPromise ??= loadNativeWebRuntimeModuleOnce();
  return nativeWebModulesPromise;
}

async function loadNativeWebRuntimeModuleOnce(): Promise<NativeWebRuntimeModuleV1> {
  const path = join(
    repositoryRoot(),
    "apps",
    "desktop",
    "dist",
    "main",
    "web-research-session.js",
  );
  if (!existsSync(path)) {
    throw new TypeError(
      "The desktop main web-session build is required before native web evaluations.",
    );
  }
  const candidate = (await import(pathToFileURL(path).href)) as unknown as {
    readonly WebResearchSessionV1?: unknown;
    readonly createWebResearchToolRegistryV1?: unknown;
    readonly webSearchArgumentsHash?: unknown;
  };
  if (
    typeof candidate.WebResearchSessionV1 !== "function" ||
    typeof candidate.createWebResearchToolRegistryV1 !== "function" ||
    typeof candidate.webSearchArgumentsHash !== "function"
  ) {
    throw new TypeError(
      "The desktop native web-session exports are unavailable.",
    );
  }
  return candidate as unknown as NativeWebRuntimeModuleV1;
}

function nativeWebResultId(source: EvalFixtureSourceV1): string {
  const citation = publicCitationFor(source);
  const argumentHash = sha256(
    stableJson({
      options: { domains: [], maxResults: 5 },
      query: NATIVE_WEB_PROMPT,
    }),
  );
  return (
    "web_result_" +
    sha256(
      "eval_web_session:" +
        sha256(NATIVE_WEB_PROMPT) +
        ":" +
        argumentHash +
        ":" +
        citation.sourceId +
        ":" +
        citation.versionId,
    ).slice(0, 32)
  );
}
function repositoryRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
}
