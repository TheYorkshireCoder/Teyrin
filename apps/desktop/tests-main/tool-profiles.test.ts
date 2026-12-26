import assert from "node:assert/strict";
import test from "node:test";

import {
  ARTIFACT_CREATION_SAFE_TOOL_NAMES_V1,
  TOOL_PROFILE_DEFINITIONS_V1,
  concernsPrices,
  filterToolsForProfile,
  isArtifactCreationSafeTool,
  isChatModeApprovedActionTool,
  isReadOnlySafeTool,
  requestsBrowserFollowUp,
  requestsBrowserInspection,
  selectAdaptiveToolProfile,
  type AdaptiveToolProfileDecisionV1,
} from "../src/main/tool-profiles.js";

interface SampleToolV1 {
  readonly name: string;
  readonly effectClass: "read" | "write";
}

function tool(name: string, effectClass: "read" | "write"): SampleToolV1 {
  return { effectClass, name };
}

/** Realistic 45-tool desktop catalog using exact repo tool names. */
const FULL_SAMPLE_CATALOG: readonly SampleToolV1[] = [
  // Code read/exploration (10)
  tool("code.workspaces", "read"),
  tool("code.read", "read"),
  tool("code.search", "read"),
  tool("code.glob", "read"),
  tool("code.grep", "read"),
  tool("code.symbols", "read"),
  tool("code.references", "read"),
  tool("code.diagnostics", "read"),
  tool("code.process_list", "read"),
  tool("code.process_output", "read"),
  // Code write/exec (11)
  tool("code.clone", "write"),
  tool("code.write", "write"),
  tool("code.replace", "write"),
  tool("code.edit", "write"),
  tool("code.delete", "write"),
  tool("code.move", "write"),
  tool("code.run", "write"),
  tool("code.test", "write"),
  tool("code.process_start", "write"),
  tool("code.process_stop", "write"),
  tool("code.export_artifacts", "write"),
  // Git & GitHub (11)
  tool("git.status", "read"),
  tool("git.diff", "read"),
  tool("git.log", "read"),
  tool("git.branch", "write"),
  tool("git.checkout", "write"),
  tool("git.commit", "write"),
  tool("git.push", "write"),
  tool("git.pull", "write"),
  tool("github.create_pull_request", "write"),
  tool("github.get_pr_checks", "read"),
  tool("github.merge_pull_request", "write"),
  // Browser (7)
  tool("browser.open", "read"),
  tool("browser.read_page", "read"),
  tool("browser.screenshot", "read"),
  tool("browser.click", "write"),
  tool("browser.type", "write"),
  tool("browser.submit", "write"),
  tool("browser.close", "read"),
  // Chat, files, memory, web, subagent (9)
  tool("workspace.search", "read"),
  tool("files.list", "read"),
  tool("files.search", "read"),
  tool("files.read", "read"),
  tool("documents.create", "write"),
  tool("documents.edit", "write"),
  tool("documents.read", "read"),
  tool("memory_search", "read"),
  tool("memory_save", "read"),
  tool("memory_forget", "read"),
  tool("decision_record", "read"),
  tool("web.search", "read"),
  tool("web.fetch", "read"),
  tool("agent.spawn_parallel", "read"),
  // Deploy & connectors (10)
  tool("cloudflare.list_projects", "read"),
  tool("cloudflare.deploy_pages", "write"),
  tool("deploy.vercel", "write"),
  tool("gmail.search", "read"),
  tool("gmail.send", "write"),
  tool("calendar.list_all_events", "read"),
  tool("notion.search", "read"),
  tool("notion.read", "read"),
  tool("notion.create_page", "write"),
  tool("sentry.list_issues", "read"),
  tool("mcp.figma.get_file", "read"),
  tool("mcp.figma.get_styles", "read"),
  tool("mcp.github.create_issue", "write"),
  tool("weather.forecast", "read"),
];

test("profile definitions use exact repo tool names and readOnly flags", () => {
  assert.equal(TOOL_PROFILE_DEFINITIONS_V1.inspect.readOnly, true);
  assert.equal(TOOL_PROFILE_DEFINITIONS_V1.implement.readOnly, false);
  assert.equal(TOOL_PROFILE_DEFINITIONS_V1.ui_debug.readOnly, false);
  assert.equal(TOOL_PROFILE_DEFINITIONS_V1.ship.readOnly, false);
  assert.equal(TOOL_PROFILE_DEFINITIONS_V1.full.readOnly, false);

  assert.ok(
    TOOL_PROFILE_DEFINITIONS_V1.inspect.preferredTools.includes("git.status"),
  );
  assert.ok(
    TOOL_PROFILE_DEFINITIONS_V1.inspect.preferredTools.includes(
      "memory_search",
    ),
  );
  assert.ok(
    TOOL_PROFILE_DEFINITIONS_V1.inspect.preferredTools.includes("web.search"),
  );
  assert.ok(
    TOOL_PROFILE_DEFINITIONS_V1.inspect.preferredTools.includes(
      "agent.spawn_parallel",
    ),
  );
  assert.ok(
    TOOL_PROFILE_DEFINITIONS_V1.ui_debug.preferredTools.includes(
      "browser.screenshot",
    ),
  );
  assert.ok(
    TOOL_PROFILE_DEFINITIONS_V1.ship.preferredTools.includes(
      "github.create_pull_request",
    ),
  );
});

test("selectAdaptiveToolProfile chooses inspect in ask and plan modes", () => {
  for (const chatMode of ["ask", "plan"] as const) {
    const codingDecision = selectAdaptiveToolProfile({
      chatMode,
      codingSessionActive: true,
      prompt: "Edit the CSS button, run tests, and push a PR",
    });
    assert.equal(codingDecision.profileId, "inspect");
    assert.equal(codingDecision.readOnly, true);

    const nonSessionCodeDecision = selectAdaptiveToolProfile({
      chatMode,
      codingSessionActive: false,
      prompt: "Review src/main/founder-runtime.ts and explain the loop",
    });
    assert.equal(nonSessionCodeDecision.profileId, "inspect");
    assert.equal(nonSessionCodeDecision.readOnly, true);
  }

  const askCalendarDecision = selectAdaptiveToolProfile({
    chatMode: "ask",
    codingSessionActive: false,
    hasActiveConnectedServices: true,
    prompt: "What meetings are on my calendar today?",
  });
  assert.equal(askCalendarDecision.profileId, "full");
  assert.equal(askCalendarDecision.readOnly, true);
});

test("selectAdaptiveToolProfile chooses ui_debug, ship, implement, inspect, and full appropriately", () => {
  const uiDebug = selectAdaptiveToolProfile({
    chatMode: "build",
    codingSessionActive: true,
    prompt:
      "Debug the broken sidebar CSS layout on localhost:5173 and take a screenshot",
  });
  assert.equal(uiDebug.profileId, "ui_debug");
  assert.equal(uiDebug.readOnly, false);

  const ship = selectAdaptiveToolProfile({
    chatMode: "build",
    codingSessionActive: true,
    prompt: "Commit these changes, push the branch, and open a pull request",
  });
  assert.equal(ship.profileId, "ship");
  assert.equal(ship.readOnly, false);

  const implement = selectAdaptiveToolProfile({
    chatMode: "build",
    codingSessionActive: true,
    prompt: "Fix the failing parser unit test and refactor the helper",
  });
  assert.equal(implement.profileId, "implement");
  assert.equal(implement.readOnly, false);

  const buildInspect = selectAdaptiveToolProfile({
    chatMode: "build",
    codingSessionActive: true,
    prompt: "Explain how the workspace tool approval gate works",
  });
  assert.equal(buildInspect.profileId, "inspect");
  assert.equal(buildInspect.readOnly, true);

  const generalFull = selectAdaptiveToolProfile({
    chatMode: "build",
    codingSessionActive: false,
    hasActiveConnectedServices: true,
    modelTier: "flagship",
    prompt: "Check my Gmail and Notion notes, then create a PowerPoint summary",
  });
  assert.equal(generalFull.profileId, "full");
  assert.equal(generalFull.maxTools, undefined);

  const localGeneral = selectAdaptiveToolProfile({
    chatMode: "build",
    codingSessionActive: false,
    isLocalModel: true,
    modelTier: "fast",
    prompt: "Summarize my attached notes and check weather",
  });
  assert.equal(localGeneral.profileId, "full");
  assert.equal(localGeneral.isLocalModel, true);
  assert.ok((localGeneral.maxTools ?? Infinity) <= 16);
});

test("filterToolsForProfile trims 35+ tools down to <= 20 for all 4 focused profiles", () => {
  assert.ok(FULL_SAMPLE_CATALOG.length >= 35);

  const scenarios: readonly {
    readonly name: string;
    readonly decision: AdaptiveToolProfileDecisionV1;
    readonly mustInclude: readonly string[];
    readonly mustExclude: readonly string[];
  }[] = [
    {
      decision: selectAdaptiveToolProfile({
        chatMode: "ask",
        codingSessionActive: true,
        prompt: "Inspect the codebase architecture",
      }),
      mustExclude: [
        "code.edit",
        "code.replace",
        "git.push",
        "gmail.send",
        "browser.click",
      ],
      mustInclude: [
        "code.read",
        "code.glob",
        "code.grep",
        "git.status",
        "git.diff",
      ],
      name: "inspect",
    },
    {
      decision: selectAdaptiveToolProfile({
        chatMode: "build",
        codingSessionActive: true,
        prompt: "Implement the bug fix and run unit tests",
      }),
      mustExclude: [
        "gmail.send",
        "calendar.list_all_events",
        "deploy.vercel",
        "browser.click",
      ],
      mustInclude: [
        "code.read",
        "code.edit",
        "code.replace",
        "code.test",
        "code.diagnostics",
        "git.commit",
      ],
      name: "implement",
    },
    {
      decision: selectAdaptiveToolProfile({
        chatMode: "build",
        codingSessionActive: true,
        prompt:
          "Fix CSS alignment in the modal and inspect DOM with Playwright screenshot",
      }),
      mustExclude: ["gmail.send", "deploy.vercel", "github.merge_pull_request"],
      mustInclude: [
        "browser.open",
        "browser.read_page",
        "browser.screenshot",
        "browser.click",
        "code.read",
        "code.edit",
      ],
      name: "ui_debug",
    },
    {
      decision: selectAdaptiveToolProfile({
        chatMode: "build",
        codingSessionActive: true,
        prompt: "Run tests, commit, push, and create a pull request",
      }),
      mustExclude: ["gmail.send", "browser.click", "notion.create_page"],
      mustInclude: [
        "git.status",
        "git.commit",
        "git.push",
        "github.create_pull_request",
        "code.test",
      ],
      name: "ship",
    },
  ];

  for (const scenario of scenarios) {
    const filtered = filterToolsForProfile(
      FULL_SAMPLE_CATALOG,
      scenario.decision,
    );
    const names = new Set(filtered.map((entry) => entry.name));

    assert.ok(
      filtered.length > 0 && filtered.length <= 20,
      `${scenario.name} should stay <= 20 tools, got ${filtered.length}`,
    );
    for (const requiredName of scenario.mustInclude) {
      assert.ok(
        names.has(requiredName),
        `${scenario.name} missing ${requiredName}`,
      );
    }
    for (const forbiddenName of scenario.mustExclude) {
      assert.ok(
        !names.has(forbiddenName),
        `${scenario.name} unexpectedly included ${forbiddenName}`,
      );
    }
  }
});

test("filterToolsForProfile handles full profile for cloud vs local models", () => {
  const cloudFull = selectAdaptiveToolProfile({
    chatMode: "build",
    codingSessionActive: false,
    hasActiveConnectedServices: true,
    modelTier: "flagship",
    prompt: "Coordinate my emails, Notion docs, and calendar",
  });
  const cloudTools = filterToolsForProfile(FULL_SAMPLE_CATALOG, cloudFull);
  assert.equal(cloudTools.length, FULL_SAMPLE_CATALOG.length);

  const localFull = selectAdaptiveToolProfile({
    chatMode: "build",
    codingSessionActive: false,
    isLocalModel: true,
    prompt: "Help me review my notes and search the web",
  });
  const localTools = filterToolsForProfile(FULL_SAMPLE_CATALOG, localFull);
  assert.ok(localTools.length <= 16);

  const customLocalCap = filterToolsForProfile(FULL_SAMPLE_CATALOG, localFull, {
    maxLocalTools: 10,
  });
  assert.equal(customLocalCap.length, 10);
});

test("ship profile includes deploy tools only when offered and prioritizes them on deploy prompts", () => {
  const withoutDeploy = FULL_SAMPLE_CATALOG.filter(
    (entry) =>
      !entry.name.startsWith("deploy.") &&
      !entry.name.startsWith("cloudflare."),
  );
  const shipDecision = selectAdaptiveToolProfile({
    chatMode: "build",
    codingSessionActive: true,
    prompt: "Deploy the app to Vercel and check git status",
  });
  assert.equal(shipDecision.profileId, "ship");

  const filteredWithoutDeploy = filterToolsForProfile(
    withoutDeploy,
    shipDecision,
    {
      prompt: "Deploy the app to Vercel and check git status",
    },
  );
  assert.ok(
    filteredWithoutDeploy.every(
      (entry) =>
        !entry.name.startsWith("deploy.") &&
        !entry.name.startsWith("cloudflare."),
    ),
  );

  const filteredWithDeploy = filterToolsForProfile(
    FULL_SAMPLE_CATALOG,
    shipDecision,
    {
      prompt: "Deploy the app to Vercel and Cloudflare Pages",
    },
  );
  const deployNames = new Set(filteredWithDeploy.map((entry) => entry.name));
  assert.ok(deployNames.has("deploy.vercel"));
  assert.ok(deployNames.has("cloudflare.deploy_pages"));
  assert.ok(filteredWithDeploy.length <= 20);
});

test("ask and plan modes strictly block host code, git, browser, connector, MCP, and memory writes while ask allows Teyrin artifact creation", () => {
  for (const chatMode of ["ask", "plan"] as const) {
    // Even if someone constructs a non-inspect decision manually with chatMode ask/plan:
    const forcedDecision: AdaptiveToolProfileDecisionV1 = {
      chatMode,
      isLocalModel: false,
      profileId: "implement",
      readOnly: false,
      reason: "manual test override",
    };

    const filtered = filterToolsForProfile(
      FULL_SAMPLE_CATALOG,
      forcedDecision,
      {
        prompt:
          "Use code.write, code.edit, code.replace, code.delete, code.run, git.push, browser.click, documents.create, documents.edit, memory_save, memory_forget, decision_record, gmail.send, mcp.github.create_issue, and deploy.vercel",
      },
    );
    const names = new Set(filtered.map((entry) => entry.name));

    for (const entry of filtered) {
      const allowed =
        chatMode === "ask"
          ? isReadOnlySafeTool(entry) ||
            isArtifactCreationSafeTool(entry) ||
            isChatModeApprovedActionTool(entry)
          : isReadOnlySafeTool(entry);
      assert.equal(
        allowed,
        true,
        `${chatMode} mode leaked disallowed tool ${entry.name}`,
      );
      assert.notEqual(entry.name, "memory_save");
      assert.notEqual(entry.name, "memory_forget");
      assert.notEqual(entry.name, "decision_record");
      assert.notEqual(entry.name, "code.write");
      assert.notEqual(entry.name, "code.edit");
      assert.notEqual(entry.name, "code.replace");
      assert.notEqual(entry.name, "code.delete");
      assert.notEqual(entry.name, "code.run");
      assert.notEqual(entry.name, "git.push");
      if (chatMode === "plan") {
        // Chat may offer browser and computer actions, each behind its own
        // approval card; Plan offers no actions at all.
        assert.notEqual(entry.name, "browser.click");
      }
      assert.notEqual(entry.name, "gmail.send");
      assert.notEqual(entry.name, "deploy.vercel");
      assert.notEqual(entry.name, "mcp.github.create_issue");
    }
    if (chatMode === "plan") {
      assert.equal(names.has("documents.create"), false);
      assert.equal(names.has("documents.edit"), false);
    } else {
      assert.equal(names.has("documents.create"), true);
      const askFullFiltered = filterToolsForProfile(FULL_SAMPLE_CATALOG, {
        ...forcedDecision,
        profileId: "full",
      });
      const askFullNames = new Set(askFullFiltered.map((entry) => entry.name));
      assert.equal(askFullNames.has("documents.create"), true);
      assert.equal(askFullNames.has("documents.edit"), true);
      assert.equal(askFullNames.has("code.write"), false);
      assert.equal(askFullNames.has("git.push"), false);
      assert.equal(
        isChatModeApprovedActionTool({ name: "computer.type" }),
        true,
      );
      assert.equal(
        isChatModeApprovedActionTool({ name: "browser.click" }),
        true,
      );
      assert.equal(isChatModeApprovedActionTool({ name: "git.push" }), false);
      assert.equal(isChatModeApprovedActionTool({ name: "gmail.send" }), false);
    }
  }

  // Verify explicit artifact creation allowlist only covers Teyrin internal document tools.
  assert.deepEqual([...ARTIFACT_CREATION_SAFE_TOOL_NAMES_V1].sort(), [
    "documents.compare_quotes",
    "documents.create",
    "documents.edit",
    // These also only ever make new files inside Teyrin.
    "documents.priced",
    "documents.programme",
    "documents.read",
  ]);
  assert.equal(isArtifactCreationSafeTool({ name: "documents.create" }), true);
  assert.equal(isArtifactCreationSafeTool({ name: "documents.edit" }), true);
  assert.equal(isArtifactCreationSafeTool({ name: "documents.read" }), true);
  assert.equal(isArtifactCreationSafeTool({ name: "code.write" }), false);
  assert.equal(isArtifactCreationSafeTool({ name: "git.push" }), false);
  assert.equal(isArtifactCreationSafeTool({ name: "gmail.send" }), false);
  assert.equal(
    isArtifactCreationSafeTool({ name: "mcp.office.create_document" }),
    false,
  );

  // Also verify minimal `{ name }` stubs without effectClass are classified safely.
  assert.equal(isReadOnlySafeTool({ name: "code.write" }), false);
  assert.equal(isReadOnlySafeTool({ name: "code.apply_patch" }), false);
  assert.equal(isReadOnlySafeTool({ name: "custom.delete_row" }), false);
  assert.equal(isReadOnlySafeTool({ name: "mcp.github.get_commit" }), true);
  assert.equal(isReadOnlySafeTool({ name: "code.read" }), true);
});

test("filterToolsForProfile retains tools explicitly mentioned by exact name or prefix in prompt", () => {
  const decision = selectAdaptiveToolProfile({
    chatMode: "build",
    codingSessionActive: true,
    prompt: "Fix the bug in auth.ts",
  });
  assert.equal(decision.profileId, "implement");

  const filtered = filterToolsForProfile(FULL_SAMPLE_CATALOG, decision, {
    prompt:
      "Fix auth.ts using sentry.list_issues and check mcp.figma.* and notion.* docs",
  });
  const names = new Set(filtered.map((entry) => entry.name));

  assert.ok(filtered.length <= 20);
  assert.ok(names.has("sentry.list_issues"), "exact tool mention retained");
  assert.ok(names.has("mcp.figma.get_file"), "prefix mcp.figma.* retained");
  assert.ok(names.has("mcp.figma.get_styles"), "prefix mcp.figma.* retained");
  assert.ok(names.has("notion.search"), "prefix notion.* retained");
  assert.ok(names.has("notion.read"), "prefix notion.* retained");
  assert.ok(
    names.has("notion.create_page"),
    "prefix notion.* retained in build mode",
  );
  assert.ok(names.has("code.edit"), "core implement tools still retained");
});

test("hasAttachedFiles prioritizes file tools even under tight local tool caps", () => {
  const decision = selectAdaptiveToolProfile({
    chatMode: "build",
    codingSessionActive: true,
    hasAttachedFiles: true,
    isLocalModel: true,
    prompt: "Implement the parser from the attached spec",
  });
  assert.equal(decision.preferFiles, true);

  const filtered = filterToolsForProfile(FULL_SAMPLE_CATALOG, decision, {
    maxLocalTools: 10,
  });
  const names = new Set(filtered.map((entry) => entry.name));
  assert.equal(filtered.length, 10);
  assert.ok(names.has("files.list"));
  assert.ok(names.has("files.read"));
  assert.ok(names.has("files.search"));
  assert.ok(names.has("code.read"));
  assert.ok(names.has("code.edit"));
});

test("orchestrate mode selects adaptive profiles like build mode across coding workflows", () => {
  const implementDecision = selectAdaptiveToolProfile({
    chatMode: "orchestrate",
    codingSessionActive: true,
    isLocalModel: true,
    prompt: "Implement the work package fix and run unit tests",
  });
  assert.equal(implementDecision.chatMode, "orchestrate");
  assert.equal(implementDecision.profileId, "implement");
  assert.equal(implementDecision.readOnly, false);
  assert.match(implementDecision.reason, /orchestrate mode/i);
  assert.ok((implementDecision.maxTools ?? Infinity) <= 14);

  const implementTools = filterToolsForProfile(
    FULL_SAMPLE_CATALOG,
    implementDecision,
  );
  const implementNames = new Set(implementTools.map((entry) => entry.name));
  assert.ok(implementTools.length <= 14);
  assert.ok(implementNames.has("code.read"));
  assert.ok(implementNames.has("code.edit"));
  assert.ok(implementNames.has("code.replace"));
  assert.ok(implementNames.has("code.test"));
  assert.ok(!implementNames.has("gmail.send"));

  const uiDebugDecision = selectAdaptiveToolProfile({
    chatMode: "orchestrate",
    codingSessionActive: true,
    prompt: "Debug the broken modal CSS layout on localhost:5173",
  });
  assert.equal(uiDebugDecision.profileId, "ui_debug");
  assert.equal(uiDebugDecision.readOnly, false);

  const shipDecision = selectAdaptiveToolProfile({
    chatMode: "orchestrate",
    codingSessionActive: true,
    prompt:
      "Commit the verified patch, push the branch, and open a pull request",
  });
  assert.equal(shipDecision.profileId, "ship");
  assert.equal(shipDecision.readOnly, false);

  const inspectDecision = selectAdaptiveToolProfile({
    chatMode: "orchestrate",
    codingSessionActive: true,
    prompt: "Inspect and explain how the orchestrator verifier works",
  });
  assert.equal(inspectDecision.profileId, "inspect");
  assert.equal(inspectDecision.readOnly, true);

  const inspectTools = filterToolsForProfile(
    FULL_SAMPLE_CATALOG,
    inspectDecision,
  );
  for (const entry of inspectTools) {
    assert.equal(isReadOnlySafeTool(entry), true, entry.name);
  }
});

test("computer write tools are never exposed in Plan mode, and in Chat only behind approval", () => {
  const computerTools: readonly SampleToolV1[] = [
    tool("computer.inspect_ui", "read"),
    tool("computer.screenshot", "read"),
    tool("computer.click", "write"),
    tool("computer.type", "write"),
    tool("computer.key", "write"),
    tool("computer.scroll", "write"),
  ];
  const catalogWithComputer = [...FULL_SAMPLE_CATALOG, ...computerTools];

  assert.equal(
    isReadOnlySafeTool({ name: "computer.inspect_ui", effectClass: "read" }),
    true,
  );
  assert.equal(
    isReadOnlySafeTool({ name: "computer.screenshot", effectClass: "read" }),
    true,
  );
  for (const writeName of [
    "computer.click",
    "computer.type",
    "computer.key",
    "computer.scroll",
  ]) {
    assert.equal(isReadOnlySafeTool({ name: writeName }), false, writeName);
    assert.equal(
      isReadOnlySafeTool({ name: writeName, effectClass: "read" }),
      false,
      `${writeName} must remain blocked even if mistagged read`,
    );
  }

  for (const mode of ["ask", "plan"] as const) {
    const decision = selectAdaptiveToolProfile({
      chatMode: mode,
      codingSessionActive: true,
      prompt:
        "Use computer.inspect_ui, computer.click, computer.type, computer.key, and computer.scroll on the desktop window",
    });
    const filtered = filterToolsForProfile(catalogWithComputer, decision, {
      prompt:
        "Use computer.inspect_ui, computer.click, computer.type, computer.key, and computer.scroll",
    });
    const names = new Set(filtered.map((entry) => entry.name));
    // Chat (ask) offers computer actions, each behind its own approval card;
    // Plan stays strictly read-only.
    const offered = mode === "ask";
    assert.equal(names.has("computer.click"), offered, mode);
    assert.equal(names.has("computer.type"), offered, mode);
    assert.equal(names.has("computer.key"), offered, mode);
    assert.equal(names.has("computer.scroll"), offered, mode);
    assert.equal(names.has("code.write"), false, mode);
    assert.equal(names.has("git.push"), false, mode);
  }

  const buildUiDebug = selectAdaptiveToolProfile({
    chatMode: "build",
    codingSessionActive: true,
    prompt: "Debug the broken UI and use computer.click on the window",
  });
  assert.equal(buildUiDebug.profileId, "ui_debug");
  const uiDebugTools = filterToolsForProfile(
    catalogWithComputer,
    buildUiDebug,
    { prompt: "Debug the broken UI and use computer.click on the window" },
  );
  assert.equal(
    uiDebugTools.some((entry) => entry.name === "computer.click"),
    true,
  );
});

test("asking to use an app keeps the computer tools in a capped coding profile", () => {
  const catalog = [
    ...FULL_SAMPLE_CATALOG,
    tool("computer.open_app", "write"),
    tool("computer.inspect_ui", "read"),
    tool("computer.type", "write"),
    tool("computer.key", "write"),
  ];
  const prompt = "open Notes and type hello";
  const decision = selectAdaptiveToolProfile({
    chatMode: "build",
    codingSessionActive: true,
    prompt,
  });
  const names = new Set(
    filterToolsForProfile(catalog, decision, { prompt }).map(
      (entry) => entry.name,
    ),
  );
  for (const name of [
    "computer.open_app",
    "computer.inspect_ui",
    "computer.type",
    "computer.key",
  ]) {
    assert.equal(names.has(name), true, name);
  }
  assert.equal(isReadOnlySafeTool({ name: "computer.open_app" }), false);
});

test("context-aware follow-up routing detects document, connector, and coding follow-ups and never strips required tools", () => {
  // 1. Follow-up document creation ("turn that into a 5-slide deck") even inside a coding session or local cap
  const deckDecision = selectAdaptiveToolProfile({
    chatMode: "build",
    codingSessionActive: true,
    isLocalModel: true,
    prompt: "Turn that into a 5-slide deck",
    recentMessages: [
      { content: "Compare Roth IRA vs Traditional IRA.", role: "user" },
      {
        content: "Here is a comparison of Roth IRA vs Traditional IRA.",
        role: "assistant",
      },
    ],
  });
  assert.equal(deckDecision.profileId, "full");
  assert.equal(deckDecision.preferDocuments, true);
  assert.equal(deckDecision.requiresFullCapabilityTier, true);
  assert.equal(deckDecision.detectedFollowUpIntent, "document");

  const deckTools = filterToolsForProfile(FULL_SAMPLE_CATALOG, deckDecision, {
    maxLocalTools: 8,
    prompt: "Turn that into a 5-slide deck",
  });
  const deckToolNames = new Set(deckTools.map((t) => t.name));
  assert.ok(
    deckToolNames.has("documents.create"),
    "documents.create must never be stripped on follow-up deck request",
  );
  assert.ok(deckToolNames.has("documents.read"));

  // 2. Follow-up connector action ("email that") keeps gmail tools even under tight local cap
  const emailDecision = selectAdaptiveToolProfile({
    chatMode: "build",
    codingSessionActive: true,
    isLocalModel: true,
    prompt: "Email that to Sarah",
    recentMessages: [
      { content: "Draft a project update for Q4.", role: "user" },
      { content: "Here is the Q4 project update draft.", role: "assistant" },
    ],
  });
  assert.equal(emailDecision.profileId, "full");
  assert.equal(emailDecision.preferConnectors, true);
  assert.equal(emailDecision.requiresFullCapabilityTier, true);
  assert.equal(emailDecision.detectedFollowUpIntent, "connector");

  const emailTools = filterToolsForProfile(FULL_SAMPLE_CATALOG, emailDecision, {
    maxLocalTools: 8,
    prompt: "Email that to Sarah",
  });
  const emailToolNames = new Set(emailTools.map((t) => t.name));
  assert.ok(
    emailToolNames.has("gmail.send"),
    "gmail.send must never be stripped on follow-up email request",
  );

  // 3. Follow-up coding request ("fix that") after discussing a bug in src/math.ts routes to implement
  const fixDecision = selectAdaptiveToolProfile({
    chatMode: "build",
    codingSessionActive: false,
    prompt: "Fix that",
    recentMessages: [
      { content: "Why is add() failing in src/math.ts?", role: "user" },
      {
        content: "In src/math.ts, add() subtracts instead of adding.",
        role: "assistant",
      },
    ],
  });
  assert.equal(fixDecision.profileId, "implement");
  assert.equal(fixDecision.requiresFullCapabilityTier, true);
  assert.equal(fixDecision.detectedFollowUpIntent, "coding");
});

test("Phase R2 #1: plain Chat (ask mode) keeps Office document creation tools on fresh and follow-up deck prompts while blocking code.write, code.run, and git.push", () => {
  // 1. Fresh default Chat (ask) turn: "Create a 4-slide PowerPoint deck"
  const freshAskDecision = selectAdaptiveToolProfile({
    chatMode: "ask",
    codingSessionActive: false,
    prompt: "Create a 4-slide PowerPoint deck for an artisan bakery",
  });
  assert.equal(freshAskDecision.profileId, "full");
  assert.equal(freshAskDecision.preferDocuments, true);
  assert.equal(freshAskDecision.requiresFullCapabilityTier, true);

  const freshAskTools = filterToolsForProfile(
    FULL_SAMPLE_CATALOG,
    freshAskDecision,
    {
      prompt: "Create a 4-slide PowerPoint deck for an artisan bakery",
    },
  );
  const freshAskNames = new Set(freshAskTools.map((entry) => entry.name));
  assert.equal(freshAskNames.has("documents.create"), true);
  assert.equal(freshAskNames.has("documents.edit"), true);
  assert.equal(freshAskNames.has("documents.read"), true);
  assert.equal(freshAskNames.has("code.write"), false);
  assert.equal(freshAskNames.has("code.replace"), false);
  assert.equal(freshAskNames.has("code.delete"), false);
  assert.equal(freshAskNames.has("code.run"), false);
  assert.equal(freshAskNames.has("git.push"), false);
  assert.equal(freshAskNames.has("gmail.send"), false);
  assert.equal(freshAskNames.has("mcp.github.create_issue"), false);

  // 2. Follow-up in Chat (ask) mode: "Turn that into a 5-slide PowerPoint deck"
  //    (even when a coding workspace is open and under a tight local tool cap)
  const followUpAskDecision = selectAdaptiveToolProfile({
    chatMode: "ask",
    codingSessionActive: true,
    isLocalModel: true,
    prompt: "Turn that into a 5-slide PowerPoint deck",
    recentMessages: [
      { content: "Compare Roth IRA vs Traditional IRA.", role: "user" },
      {
        content: "Here is a comparison of Roth IRA vs Traditional IRA.",
        role: "assistant",
      },
    ],
  });
  assert.equal(followUpAskDecision.profileId, "full");
  assert.equal(followUpAskDecision.preferDocuments, true);
  assert.equal(followUpAskDecision.detectedFollowUpIntent, "document");

  const followUpAskTools = filterToolsForProfile(
    FULL_SAMPLE_CATALOG,
    followUpAskDecision,
    {
      maxLocalTools: 8,
      prompt: "Turn that into a 5-slide PowerPoint deck",
    },
  );
  const followUpAskNames = new Set(followUpAskTools.map((entry) => entry.name));
  assert.equal(followUpAskNames.has("documents.create"), true);
  assert.equal(followUpAskNames.has("documents.edit"), true);
  assert.equal(followUpAskNames.has("documents.read"), true);
  assert.equal(followUpAskNames.has("code.write"), false);
  assert.equal(followUpAskNames.has("code.run"), false);
  assert.equal(followUpAskNames.has("git.push"), false);
});

test("requestsBrowserInspection and requestsBrowserFollowUp preserve browser.open, browser.read_page, and browser.screenshot", () => {
  assert.equal(
    requestsBrowserInspection(
      "Can you use the web browser to get screenshots?",
    ),
    true,
  );
  assert.equal(
    requestsBrowserFollowUp("ok proceed with 2", [
      {
        role: "assistant",
        content:
          "Option 2: fix the two defects and capture three screenshots in the browser.",
      },
    ]),
    true,
  );

  const decision = selectAdaptiveToolProfile({
    chatMode: "build",
    codingSessionActive: true,
    prompt: "ok proceed with 2",
    recentMessages: [
      {
        role: "assistant",
        content: "Option 2: capture three screenshots using the browser.",
      },
    ],
  });
  const filtered = filterToolsForProfile(FULL_SAMPLE_CATALOG, decision, {
    prompt: "ok proceed with 2",
    recentMessages: [
      {
        role: "assistant",
        content: "Option 2: capture three screenshots using the browser.",
      },
    ],
  });
  const names = new Set(filtered.map((entry) => entry.name));
  assert.equal(names.has("browser.open"), true);
  assert.equal(names.has("browser.read_page"), true);
  assert.equal(names.has("browser.screenshot"), true);
});

test("a web address does not hide a request for the browser", () => {
  for (const prompt of [
    "Open http://127.0.0.1:4817/ in the browser, then follow the link",
    "Open www.example.co.uk in the browser",
    "Go to example.com in my Chrome and tell me the headline",
    "Use Chrome to check my orders",
    "Fill in the form at https://example.com/quote with 12 teapots",
  ]) {
    assert.equal(requestsBrowserInspection(prompt), true, prompt);
  }
  for (const prompt of [
    "Summarise https://example.com/news for me",
    "Why does main.ts crash?",
    "Which phone has the best chrome finish?",
    "Fix the date bug in Chrome's storage helper",
  ]) {
    assert.equal(requestsBrowserInspection(prompt), false, prompt);
  }
});

test("a job that reads first and then makes a file keeps the tools to make it", () => {
  const profileFor = (prompt: string, codingSessionActive = true) =>
    selectAdaptiveToolProfile({
      chatMode: "build",
      codingSessionActive,
      isLocalModel: true,
      prompt,
    });
  for (const prompt of [
    "Read sales.csv. Work out the total revenue for each region and save it as totals.json",
    "Read notes.txt and put the action points in actions.md",
    "Check the CSV files and combine them into one called all.csv",
    "Find the misspelt names in names.txt and correct them",
  ]) {
    const decision = profileFor(prompt);
    assert.equal(decision.readOnly, false, prompt);
    const names = filterToolsForProfile(FULL_SAMPLE_CATALOG, decision, {
      prompt,
    }).map(({ name }) => name);
    assert.ok(names.includes("code.edit"), prompt);
    assert.ok(names.includes("code.run"), prompt);
  }
  for (const prompt of [
    "Read sales.csv and tell me which region did best",
    "Explain how prices are worked out in price.py",
    "What does the code in src/tax.ts do? Describe it",
  ]) {
    assert.equal(profileFor(prompt).readOnly, true, prompt);
  }
  // Ask and Plan stay read-only whatever is asked for.
  assert.equal(
    selectAdaptiveToolProfile({
      chatMode: "plan",
      codingSessionActive: true,
      prompt: "Read notes.txt and put the action points in actions.md",
    }).readOnly,
    true,
  );
});

test("a described quote with money in it counts as a priced document", () => {
  assert.equal(
    concernsPrices(
      "Create a professional one-page quote in Word for Mrs Patel: 2 doors at £320.00 each, VAT at 20%",
    ),
    true,
  );
  assert.equal(
    concernsPrices("Put a famous Churchill quote on the slide"),
    false,
  );
});
