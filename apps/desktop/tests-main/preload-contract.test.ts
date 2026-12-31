import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";

const preloadPath = resolve(process.cwd(), "src", "main", "preload.ts");

test("sandboxed preload is self-contained and exposes the fixed Microsoft bridge", async () => {
  const source = await readFile(preloadPath, "utf8");

  assert.doesNotMatch(source, /from\s+["']\.\//);
  assert.match(source, /contextBridge\.exposeInMainWorld\("teyrin"/);
  assert.match(source, /microsoft:\s*\{/);
  assert.match(source, /teyrin:microsoft:configure/);
  assert.match(source, /teyrin:microsoft:oauth-status/);
  assert.match(source, /teyrin:microsoft:save-oauth-config/);
  assert.match(source, /teyrin:microsoft:clear-oauth-config/);
  assert.match(source, /teyrin:microsoft:evidence:sync/);
  assert.match(source, /teyrin:chat:conversations-changed/);
  assert.match(source, /teyrin:chat:cancel/);
  assert.match(source, /teyrin:chat:retry/);
  for (const identityKey of [
    "attemptId",
    "conversationId",
    "requestId",
    "runId",
    "streamId",
    "taskId",
  ]) {
    assert.match(source, new RegExp(identityKey));
  }
  assert.match(source, /cancelCapability/);
  assert.match(source, /reloadRequired/);
  assert.match(source, /acceptedDigests/);
  assert.match(source, /teyrin:chat:delete/);
  assert.match(source, /files:\s*\{/);
  assert.match(source, /teyrin:file:list/);
  assert.match(source, /teyrin:file:import/);
  assert.match(source, /teyrin:file:delete/);
  assert.match(source, /project:\s*\{/);
  assert.match(source, /teyrin:project:get-catalogue/);
  assert.match(source, /teyrin:project:create/);
  assert.match(source, /teyrin:project:select-root/);
  assert.match(source, /teyrin:artifact:create-project-brief/);
  assert.match(source, /teyrin:provider:configure["']/);
  assert.match(source, /teyrin:provider:configure-generic/);
  assert.match(source, /"anthropic"/);
  assert.match(source, /"google"/);
  assert.match(source, /teyrin:developer:refresh-state/);
  assert.match(source, /teyrin:developer:manage-github-installation/);
  assert.match(source, /teyrin:google:refresh/);
  assert.match(source, /schedule:\s*\{/);
  assert.match(source, /teyrin:schedule:create/);
  assert.match(source, /teyrin:schedule:run-now/);
  assert.match(source, /teyrin:schedule:run-logs/);
  assert.match(source, /approvals:\s*\{/);
  assert.match(source, /teyrin:approvals:list/);
  assert.match(source, /teyrin:approvals:decide/);
  assert.match(source, /teyrin:approvals:grants/);
  assert.match(source, /teyrin:approvals:session-rules/);
  assert.match(source, /teyrin:approvals:changed/);
  assert.match(source, /decisions:\s*\{/);
  assert.match(source, /teyrin:decisions:list/);
  assert.match(source, /teyrin:decisions:save/);
  assert.match(source, /teyrin:decisions:update/);
  assert.match(source, /teyrin:decisions:delete/);
  assert.match(source, /teyrin:chat:steer/);
  assert.match(source, /teyrin:chat:take-unused-steering/);
  assert.match(source, /teyrin:chat:clear-incognito/);
  assert.match(source, /privacyMode/);
  assert.match(source, /incognitoLocalOnly/);
  assert.match(source, /privateVault:\s*\{/);
  for (const vaultChannel of [
    "teyrin:private-vault:status",
    "teyrin:private-vault:setup-pin",
    "teyrin:private-vault:unlock",
    "teyrin:private-vault:lock",
    "teyrin:private-vault:change-pin",
    "teyrin:private-vault:set-auto-lock",
    "teyrin:private-vault:list",
    "teyrin:private-vault:get-conversation",
    "teyrin:private-vault:rename",
    "teyrin:private-vault:delete",
    "teyrin:private-vault:reset",
    "teyrin:private-vault:lock-changed",
  ]) {
    assert.match(source, new RegExp(vaultChannel));
  }
  assert.match(source, /voice:\s*\{/);
  for (const voiceChannel of [
    "teyrin:voice:status",
    "teyrin:voice:update-config",
    "teyrin:voice:transcribe",
    "teyrin:voice:synthesize",
  ]) {
    assert.match(source, new RegExp(voiceChannel));
  }
  assert.match(source, /teyrin:chat:preflight/);
  assert.match(source, /teyrin:chat:rename/);
  assert.match(source, /teyrin:chat:branch/);
  assert.match(source, /teyrin:models:scorecard:record-comparison/);
  for (const priorsChannel of [
    "teyrin:models:external-priors:get",
    "teyrin:models:external-priors:set-enabled",
    "teyrin:models:external-priors:refresh",
    "teyrin:models:external-priors:set-aa-key",
  ]) {
    assert.match(source, new RegExp(priorsChannel));
  }
  assert.match(source, /skills:\s*\{/);
  for (const skillsChannel of [
    "teyrin:skills:list",
    "teyrin:skills:save",
    "teyrin:skills:delete",
    "teyrin:skills:reset-built-in",
    "teyrin:skills:render-prompt",
  ]) {
    assert.match(source, new RegExp(skillsChannel));
  }
  assert.match(source, /quickCapture:\s*\{/);
  assert.match(source, /teyrin:work-studio:redo/);
  for (const qcChannel of [
    "teyrin:quick-capture:get-status",
    "teyrin:quick-capture:update-config",
    "teyrin:quick-capture:submit",
    "teyrin:quick-capture:hide",
    "teyrin:quick-capture:resize",
    "teyrin:quick-capture:captured",
  ]) {
    assert.match(source, new RegExp(qcChannel));
  }
  assert.match(source, /proactive:\s*\{/);
  for (const proactiveChannel of [
    "teyrin:proactive:get-state",
    "teyrin:proactive:update-config",
    "teyrin:proactive:set-paused",
    "teyrin:proactive:add-watched-url",
    "teyrin:proactive:remove-watched-url",
    "teyrin:proactive:run-now",
    "teyrin:proactive:approve-item",
    "teyrin:proactive:dismiss-item",
    "teyrin:proactive:snooze-item",
    "teyrin:proactive:changed",
  ]) {
    assert.match(source, new RegExp(proactiveChannel));
  }
  assert.match(source, /collab:\s*\{/);
  for (const collabChannel of [
    "teyrin:collab:changed",
    "teyrin:collab:create-invite",
    "teyrin:collab:create-or-update-share",
    "teyrin:collab:end-share",
    "teyrin:collab:get-state",
    "teyrin:collab:list-items",
    "teyrin:collab:list-shares",
    "teyrin:collab:mark-read",
    "teyrin:collab:pause-live-host",
    "teyrin:collab:post-message",
    "teyrin:collab:revoke-invite",
  ]) {
    assert.match(source, new RegExp(`"${collabChannel}"`));
  }
  // The window cannot open a server, or run or approve work for a guest.
  assert.doesNotMatch(
    source,
    /teyrin:collab:(?:start-server|stop-server|approve-proposal|deny-proposal|stop-active-run|record-audit-entry)/,
  );
  assert.match(source, /teyrin:shell:open-external/);
  assert.match(source, /teyrin:map:tile/);
  assert.match(source, /teyrin:files:import-pasted-image/);
  assert.match(source, /teyrin:files:import-pasted-text/);
  assert.match(source, /teyrin:usage:monthly-alert:get/);
  assert.match(source, /teyrin:usage:monthly-alert:set/);
  assert.match(source, /teyrin:usage:rolling-caps:get/);
  assert.match(source, /teyrin:usage:rolling-caps:set/);
  assert.match(source, /companion:\s*\{/);
  assert.match(source, /teyrin:companion:get-status/);
  assert.match(source, /teyrin:companion:set-config/);
  assert.match(source, /teyrin:companion:create-pairing/);
  assert.match(source, /teyrin:companion:revoke-device/);
  assert.match(source, /teyrin:companion:configure-tailscale/);
  assert.match(source, /teyrin:companion:sync/);
  assert.doesNotMatch(source, /missionControl:\s*\{/);
  assert.doesNotMatch(source, /teyrin:mission-control:/);
  assert.doesNotMatch(source, /\breview:\s*\{/);
  assert.doesNotMatch(source, /teyrin:review:/);
  assert.match(source, /teyrin:models:confidential-access:get/);
  assert.match(source, /teyrin:models:confidential-access:set/);
  assert.match(source, /teyrin:models:local-clis:detect/);
  assert.match(source, /teyrin:models:local-models:discover/);
  assert.match(source, /teyrin:models:local-clis:set-default-model/);
  assert.match(source, /teyrin:models:auto-routing-mode:set/);
  assert.match(source, /teyrin:models:routing-preset:set/);
  assert.match(source, /teyrin:models:scorecard/);
  assert.match(source, /teyrin:models:reset-scorecard/);
  assert.match(source, /teyrin:models:catalogue-search-page/);
  assert.match(source, /teyrin:models:set-openrouter-exclusions/);
  assert.match(source, /teyrin:models:set-provider-exclusions/);
  assert.match(source, /teyrin:models:eval-policy:get/);
  assert.match(source, /teyrin:models:eval-policy:set/);
  assert.match(source, /teyrin:models:run-autonomous-eval/);
  assert.match(source, /teyrin:models:optimize-roles/);
  assert.match(source, /getWorkforcePolicy:/);
  assert.match(source, /teyrin:models:workforce-policy:get/);
  assert.match(source, /setWorkforcePolicy:/);
  assert.match(source, /teyrin:models:workforce-policy:set/);
  assert.match(source, /teyrin:onboarding:get-state/);
  assert.match(source, /teyrin:onboarding:refresh/);
  assert.match(source, /teyrin:onboarding:complete/);
  assert.match(source, /teyrin:connectors:directory/);
  assert.match(source, /teyrin:google:oauth-status/);
  assert.match(source, /teyrin:google:configure-oauth/);
  assert.match(source, /teyrin:mcp:connect-oauth/);
  for (const memoryChannel of [
    "teyrin:memory:get-state",
    "teyrin:memory:remember",
    "teyrin:memory:edit",
    "teyrin:memory:set-pinned",
    "teyrin:memory:resolve-conflict",
    "teyrin:memory:set-cross-project-recall",
    "teyrin:memory:export-markdown",
    "teyrin:memory:import-markdown",
    "teyrin:memory:preview-external-import",
    "teyrin:memory:commit-external-import",
  ]) {
    assert.match(source, new RegExp(memoryChannel));
  }
  for (const shippingChannel of [
    "teyrin:tools:set-preset",
    "teyrin:tools:reset-all",
    "teyrin:tools:migration-notice",
    "teyrin:tools:dismiss-migration-notice",
    "teyrin:safety:subscription-guardrail:get",
    "teyrin:safety:subscription-guardrail:set",
    "teyrin:deploy-targets:status",
    "teyrin:deploy-targets:save",
    "teyrin:deploy-targets:remove",
    "teyrin:personal-mail:list",
    "teyrin:personal-mail:add",
    "teyrin:personal-mail:remove",
    "teyrin:personal-mail:test",
    "teyrin:artifact:preview",
    "teyrin:artifact:workbook",
    "teyrin:project-settings:get",
    "teyrin:project-settings:save",
    "teyrin:project-settings:pick-folder",
    "teyrin:project-settings:pick-file",
    "teyrin:project-settings:remove-link",
    "teyrin:personal-calendars:list",
    "teyrin:personal-calendars:add",
    "teyrin:personal-calendars:remove",
    "teyrin:browser-control:get-status",
    "teyrin:browser-control:status",
    "teyrin:browser-control:stop",
    "teyrin:browser-control:clear-profile",
    "teyrin:chat-history:preview",
    "teyrin:chat-history:commit",
    "teyrin:vault-backup:export",
    "teyrin:vault-backup:inspect",
    "teyrin:vault-backup:restore",
    "teyrin:app-update:status",
    "teyrin:app-update:choose-folder",
    "teyrin:app-update:install",
    "teyrin:mcp:add-local-with-secrets",
    "teyrin:project:create-from-folder",
    "teyrin:schedule:update",
    "teyrin:code:open-folder",
    "teyrin:code:set-read-only",
  ]) {
    assert.match(source, new RegExp(shippingChannel));
  }
  assert.match(source, /"claude-cli"/);
  assert.match(source, /"codex-cli"/);
  assert.match(source, /"antigravity-cli"/);
  assert.match(source, /"gemini-cli"/);
  for (const codeChannel of [
    "teyrin:code:open-worktree",
    "teyrin:code:progress",
    "teyrin:code:parsed-diff",
    "teyrin:code:revert-file",
    "teyrin:code:revert-hunk",
    "teyrin:code:export-preview",
    "teyrin:code:export-apply",
    "teyrin:code:branches",
    "teyrin:code:checkout",
    "teyrin:code:log",
    "teyrin:code:commit",
    "teyrin:code:fetch",
    "teyrin:code:pull",
    "teyrin:code:push",
    "teyrin:code:remote-status",
    "teyrin:code:git-author",
    "teyrin:code:set-git-author",
    "teyrin:code:toolchains",
    "teyrin:code:provision-toolchains",
    "teyrin:code:diagnostics",
    "teyrin:code:terminal-start",
    "teyrin:code:terminal-write",
    "teyrin:code:terminal-stop",
    "teyrin:code:terminal-buffer",
    "teyrin:code:terminal-clear",
    "teyrin:code:terminal-output",
    "teyrin:code:processes-list",
    "teyrin:code:process-stop",
  ]) {
    assert.match(source, new RegExp(codeChannel));
  }
  assert.match(source, /cliSessions:\s*\{/);
  assert.match(source, /teyrin:cli-sessions:list/);
  assert.match(source, /teyrin:cli-sessions:close/);
  assert.match(source, /localResources:\s*\{/);
  assert.match(source, /teyrin:local-resources:status/);
  assert.match(source, /teyrin:local-resources:set-external-storage/);
  assert.match(source, /teyrin:local-resources:prepare-heavy-build/);
  assert.match(source, /computerControl:\s*\{/);
  assert.match(source, /teyrin:computer:state/);
  assert.match(source, /teyrin:computer:stop/);
  assert.match(source, /artifacts:\s*\{/);
  assert.match(source, /listPreviewPages:/);
  assert.match(source, /teyrin:artifacts:preview-pages/);
  assert.match(source, /window:\s*\{/);
  assert.match(source, /setTitleBarTheme:/);
  assert.match(source, /teyrin:window:set-titlebar-theme/);
  assert.match(source, /teyrin:window:zoom/);
  assert.match(source, /teyrin:window:reload/);
  assert.match(source, /listToolDetails:/);
  assert.match(source, /teyrin:mcp:tool-details/);
  assert.match(source, /browseRegistry:/);
  assert.match(source, /teyrin:mcp:browse-registry/);
  assert.match(source, /setLocalOnly:/);
  assert.match(source, /teyrin:memory:set-local-only/);
  assert.match(source, /teyrin:quick-capture:status/);
  assert.doesNotMatch(source, /teyrin:code:open-folder-path/);
});

test("main.ts preserves frameless Windows titlebar overlay, security invariants, and Wave 2 IPC handlers", async () => {
  const mainSource = await readFile(
    resolve(process.cwd(), "src", "main", "main.ts"),
    "utf8",
  );
  const commandPaletteSource = await readFile(
    resolve(
      process.cwd(),
      "src",
      "renderer",
      "components",
      "CommandPalette.tsx",
    ),
    "utf8",
  );
  const globalDtsSource = await readFile(
    resolve(process.cwd(), "src", "renderer", "global.d.ts"),
    "utf8",
  );

  // Frameless dark-friendly Windows titlebar overlay (Windows-only, macOS menu bar preserved)
  assert.match(mainSource, /process\.platform === "win32"/);
  assert.match(mainSource, /titleBarStyle:\s*"hidden"/);
  assert.match(mainSource, /titleBarOverlay:/);
  assert.match(mainSource, /autoHideMenuBar:\s*true/);
  assert.match(mainSource, /setMenuBarVisibility\(false\)/);
  assert.match(mainSource, /setTitleBarOverlay\(/);
  assert.match(mainSource, /TITLE_BAR_OVERLAY_HEIGHT = 36/);

  // Electron security invariants remain intact
  assert.match(mainSource, /contextIsolation:\s*true/);
  assert.match(mainSource, /sandbox:\s*true/);
  assert.match(mainSource, /nodeIntegration:\s*false/);
  assert.match(mainSource, /webSecurity:\s*true/);
  assert.match(mainSource, /assertTrustedIpcSender\(event\)/);
  assert.match(
    mainSource,
    /setWindowOpenHandler\(\(\) => \(\{ action: "deny" \}\)\)/,
  );
  assert.match(mainSource, /on\("will-navigate"/);

  // Wave 2 IPC channels and capabilities
  assert.match(
    mainSource,
    /secureHandle\(\s*"teyrin:window:set-titlebar-theme",\s*"preferences\.write"/,
  );
  assert.match(
    mainSource,
    /secureHandle\(\s*"teyrin:artifacts:preview-pages",\s*"action\.read"/,
  );
  assert.match(
    mainSource,
    /secureHandle\(\s*"teyrin:mcp:tool-details",\s*"action\.read"/,
  );
  assert.match(
    mainSource,
    /secureHandle\(\s*"teyrin:memory:set-local-only",\s*"memory\.write"/,
  );
  assert.match(
    mainSource,
    /secureHandle\(\s*"teyrin:quick-capture:status",\s*"action\.read"/,
  );
  assert.match(
    mainSource,
    /secureHandle\(\s*"teyrin:models:workforce-policy:get",\s*"preferences\.write"/,
  );
  assert.match(
    mainSource,
    /secureHandle\(\s*"teyrin:models:workforce-policy:set",\s*"preferences\.write"/,
  );

  // Strict path containment, symlink rejection, and page/size caps for preview pages
  assert.match(mainSource, /MAX_ARTIFACT_PREVIEW_PAGES = 20/);
  assert.match(
    mainSource,
    /MAX_ARTIFACT_PREVIEW_PAGE_BYTES = 4 \* 1024 \* 1024/,
  );
  assert.match(mainSource, /isSymbolicLink\(\)/);
  assert.match(mainSource, /assertNoSymlinkPathUnderRoot/);
  assert.match(mainSource, /ARTIFACT_PREVIEW_PNG_MAGIC/);

  // Renderer global types expose all Wave 2 IPC bridges
  assert.match(globalDtsSource, /readonly artifacts\?:\s*\{/);
  assert.match(globalDtsSource, /readonly listPreviewPages:/);
  assert.match(globalDtsSource, /readonly window\?:\s*\{/);
  assert.match(globalDtsSource, /readonly setTitleBarTheme:/);
  assert.match(globalDtsSource, /readonly listToolDetails\?:/);
  assert.match(globalDtsSource, /readonly setLocalOnly\?:/);

  // Command palette surfaces essential app menu actions
  for (const label of [
    "New chat",
    "Toggle sidebar",
    "Zoom in",
    "Zoom out",
    "Reset zoom",
    "Reload window",
    "Keyboard shortcuts",
  ]) {
    assert.ok(
      commandPaletteSource.includes(label),
      `CommandPalette.tsx should surface "${label}"`,
    );
  }
});

test("R2 Track 3: cached connections status & official MCP Registry IPC contracts are enforced", async () => {
  const connectorsIpcSource = await readFile(
    resolve(process.cwd(), "src", "main", "main-ipc-connectors.ts"),
    "utf8",
  );
  const connectionsTabSource = await readFile(
    resolve(
      process.cwd(),
      "src",
      "renderer",
      "components",
      "settings",
      "ConnectionsSettingsTab.tsx",
    ),
    "utf8",
  );
  const connectionsHelpersSource = await readFile(
    resolve(
      process.cwd(),
      "src",
      "renderer",
      "components",
      "settings",
      "connections-settings-helpers.ts",
    ),
    "utf8",
  );
  const combinedConnectionsSource = `${connectionsTabSource}\n${connectionsHelpersSource}`;
  const globalDtsSource = await readFile(
    resolve(process.cwd(), "src", "renderer", "global.d.ts"),
    "utf8",
  );

  // Official MCP Registry IPC channel, capability, HTTPS-only endpoint, timeout, size cap, and 5-min cache
  assert.match(
    connectorsIpcSource,
    /secureHandle\(\s*"teyrin:mcp:browse-registry",\s*"action\.read"/,
  );
  assert.match(
    connectorsIpcSource,
    /https:\/\/registry\.modelcontextprotocol\.io\/v0\/servers/,
  );
  assert.match(connectorsIpcSource, /MCP_REGISTRY_TIMEOUT_MS = 5_000/);
  assert.match(connectorsIpcSource, /MCP_REGISTRY_MAX_RESPONSE_BYTES/);
  assert.match(
    connectorsIpcSource,
    /MCP_REGISTRY_CACHE_TTL_MS = 5 \* 60 \* 1_000/,
  );
  assert.match(connectorsIpcSource, /redirect:\s*"error"/);
  assert.match(connectorsIpcSource, /assertPublicHttpsUrlSync/);
  assert.match(connectorsIpcSource, /verifiedByTeyrin/);
  assert.match(connectorsIpcSource, /looksLikeUnpinnedCommand/);

  // Parallel bounded status probes in main-ipc-connectors.ts and ConnectionsSettingsTab.tsx
  assert.match(connectorsIpcSource, /CONNECTOR_STATUS_PROBE_TIMEOUT_MS/);
  assert.match(connectorsIpcSource, /Promise\.allSettled/);
  assert.match(combinedConnectionsSource, /teyrin:connections-cache:v1/);
  assert.match(combinedConnectionsSource, /Promise\.allSettled/);
  assert.match(connectionsTabSource, /withProbeTimeout/);

  // Renderer global types expose Official MCP Registry types and bridge
  assert.match(globalDtsSource, /interface McpRegistryServerView/);
  assert.match(globalDtsSource, /interface McpRegistryBrowseResultView/);
  assert.match(globalDtsSource, /readonly browseRegistry\?:/);
});

test("Track 2: move-chat to project/private vault and Claude CLI MCP opt-in IPC contracts are enforced", async () => {
  const preloadSource = await readFile(preloadPath, "utf8");
  const chatIpcSource = await readFile(
    resolve(process.cwd(), "src", "main", "main-ipc-chat.ts"),
    "utf8",
  );
  const connectorsIpcSource = await readFile(
    resolve(process.cwd(), "src", "main", "main-ipc-connectors.ts"),
    "utf8",
  );
  const globalDtsSource = await readFile(
    resolve(process.cwd(), "src", "renderer", "global.d.ts"),
    "utf8",
  );

  // Preload exposes all 4 new IPC channels and bridge methods
  assert.match(preloadSource, /moveToProject:/);
  assert.match(preloadSource, /teyrin:chat:move-to-project/);
  assert.match(preloadSource, /moveToPrivate:/);
  assert.match(preloadSource, /teyrin:chat:move-to-private/);
  assert.match(preloadSource, /getClaudeCliMcp:/);
  assert.match(preloadSource, /teyrin:connectors:claude-cli-mcp/);
  assert.match(preloadSource, /setClaudeCliMcp:/);
  assert.match(preloadSource, /teyrin:connectors:set-claude-cli-mcp/);

  // Main IPC registers all 4 channels with exact required capabilities
  assert.match(
    chatIpcSource,
    /secureHandle\(\s*"teyrin:chat:move-to-project",\s*"memory\.write"/,
  );
  assert.match(
    chatIpcSource,
    /secureHandle\(\s*"teyrin:chat:move-to-private",\s*"memory\.write"/,
  );
  assert.match(
    connectorsIpcSource,
    /secureHandle\(\s*"teyrin:connectors:claude-cli-mcp",\s*"action\.read"/,
  );
  assert.match(
    connectorsIpcSource,
    /secureHandle\(\s*"teyrin:connectors:set-claude-cli-mcp",\s*"preferences\.write"/,
  );

  // Renderer global types expose all 4 methods
  assert.match(globalDtsSource, /readonly moveToProject:/);
  assert.match(globalDtsSource, /readonly moveToPrivate:/);
  assert.match(globalDtsSource, /readonly getClaudeCliMcp:/);
  assert.match(globalDtsSource, /readonly setClaudeCliMcp:/);
});

test("Track 1 Goal Engine: Run-until-complete & Pause/Resume/Stop IPC contracts and powerSaveBlocker cleanup are enforced", async () => {
  const preloadSource = await readFile(preloadPath, "utf8");
  const orchestrateIpcSource = await readFile(
    resolve(process.cwd(), "src", "main", "main-ipc-code-orchestrate.ts"),
    "utf8",
  );
  const mainSource = await readFile(
    resolve(process.cwd(), "src", "main", "main.ts"),
    "utf8",
  );
  const globalDtsSource = await readFile(
    resolve(process.cwd(), "src", "renderer", "global.d.ts"),
    "utf8",
  );

  // Preload exposes goal-run methods and runUntilComplete flag
  assert.match(preloadSource, /listGoalRuns:/);
  assert.match(preloadSource, /teyrin:orchestrate:goal-runs/);
  assert.match(preloadSource, /pauseGoalRun:/);
  assert.match(preloadSource, /teyrin:orchestrate:pause-goal/);
  assert.match(preloadSource, /resumeGoalRun:/);
  assert.match(preloadSource, /teyrin:orchestrate:resume-goal/);
  assert.match(preloadSource, /stopGoalRun:/);
  assert.match(preloadSource, /teyrin:orchestrate:stop-goal/);
  assert.match(preloadSource, /readonly runUntilComplete\?: boolean/);

  // Main IPC registers all 4 channels with exact capabilities and powerSaveBlocker
  assert.match(
    orchestrateIpcSource,
    /secureHandle\(\s*"teyrin:orchestrate:goal-runs",\s*"action\.read"/,
  );
  assert.match(
    orchestrateIpcSource,
    /secureHandle\(\s*"teyrin:orchestrate:pause-goal",\s*"action\.approve"/,
  );
  assert.match(
    orchestrateIpcSource,
    /secureHandle\(\s*"teyrin:orchestrate:resume-goal",\s*"action\.approve"/,
  );
  assert.match(
    orchestrateIpcSource,
    /secureHandle\(\s*"teyrin:orchestrate:stop-goal",\s*"action\.approve"/,
  );
  assert.match(
    orchestrateIpcSource,
    /powerSaveBlocker\.start\("prevent-app-suspension"\)/,
  );
  assert.match(orchestrateIpcSource, /powerSaveBlocker\.stop\(/);
  assert.match(mainSource, /orchestratorKeepAwake/);

  // Renderer global types expose enriched OrchestrationSummaryViewV1 & orchestrate methods
  for (const field of [
    "runUntilComplete",
    "repairAttempts",
    "goalRunId",
    "goalSteps",
    "completedSteps",
    "totalSteps",
    "elapsedMs",
    "canPause",
    "canResume",
    "pausedReason",
    "listGoalRuns",
    "pauseGoalRun",
    "resumeGoalRun",
    "stopGoalRun",
    "pauseParallelStep",
    "resumeParallelStep",
    "cancelParallelStep",
    "retryParallelStep",
    "handoffNotesCount",
    "progressNote",
    "escalations",
  ]) {
    assert.match(globalDtsSource, new RegExp(`\\b${field}\\b`));
  }

  // Phase C/D per-worker step control IPC channels & capabilities
  for (const stepChannel of [
    "teyrin:orchestrate:pause-step",
    "teyrin:orchestrate:resume-step",
    "teyrin:orchestrate:cancel-step",
    "teyrin:orchestrate:retry-step",
  ]) {
    assert.match(preloadSource, new RegExp(stepChannel));
    assert.match(
      orchestrateIpcSource,
      new RegExp(`secureHandle\\(\\s*"${stepChannel}",\\s*"action\\.approve"`),
    );
  }

  // Phase B per-provider unknown-price authorisation IPC channel & capability
  const settingsMemoryIpcSource = await readFile(
    resolve(process.cwd(), "src", "main", "main-ipc-settings-memory.ts"),
    "utf8",
  );
  assert.match(preloadSource, /setUnknownPriceProviders:/);
  assert.match(preloadSource, /teyrin:orchestrate:unknown-price-providers:set/);
  assert.match(
    settingsMemoryIpcSource,
    /secureHandle\(\s*"teyrin:orchestrate:unknown-price-providers:set",\s*"preferences\.write"/,
  );
  assert.match(globalDtsSource, /\ballowUnknownPricedProviders\b/);
  assert.match(globalDtsSource, /\bsetUnknownPriceProviders\b/);

  // Phase F additive Desktop Mission Control IPC under orchestrate (never legacy teyrin:mission-control:)
  assert.match(preloadSource, /getMissionControlSnapshot:/);
  assert.match(preloadSource, /teyrin:orchestrate:mission-control/);
  assert.match(preloadSource, /getGoalDiff:/);
  assert.match(preloadSource, /teyrin:orchestrate:goal-diff/);
  assert.match(
    orchestrateIpcSource,
    /secureHandle\("teyrin:orchestrate:mission-control",\s*"action\.read"/,
  );
  assert.match(
    orchestrateIpcSource,
    /secureHandle\(\s*"teyrin:orchestrate:goal-diff",\s*"workspace\.read"/,
  );
  assert.match(globalDtsSource, /\bgetMissionControlSnapshot\b/);
  assert.match(globalDtsSource, /\bgetGoalDiff\b/);
  assert.match(globalDtsSource, /interface MissionControlCampaignView/);

  // Wave 2 mid-run orchestration steering & auto-mode routing contract
  assert.match(preloadSource, /steer:/);
  assert.match(preloadSource, /teyrin:orchestrate:steer/);
  assert.match(
    preloadSource,
    /readonly chatMode\?: "ask" \| "auto" \| "build" \| "orchestrate" \| "plan";/,
  );
  assert.match(
    mainSource,
    /secureHandle\(\s*"teyrin:orchestrate:steer",\s*"chat\.stream"/,
  );

  // Wave 2 Phase D: zero-content phone wake alerts & 24/7 Cloud Briefings IPC
  const cloudSyncIpcSource = await readFile(
    resolve(process.cwd(), "src", "main", "main-ipc-cloud-sync.ts"),
    "utf8",
  );
  for (const [methodName, channelName, capability] of [
    [
      "createDeviceTransferCode",
      "teyrin:cloud-sync:create-device-transfer-code",
      "workspace.configure",
    ],
    [
      "setPhoneWakeAlerts",
      "teyrin:cloud-sync:set-phone-wake-alerts",
      "workspace.configure",
    ],
    [
      "listCloudBriefings",
      "teyrin:cloud-sync:list-cloud-briefings",
      "workspace.read",
    ],
    [
      "saveCloudBriefing",
      "teyrin:cloud-sync:save-cloud-briefing",
      "workspace.configure",
    ],
    [
      "deleteCloudBriefing",
      "teyrin:cloud-sync:delete-cloud-briefing",
      "workspace.configure",
    ],
    [
      "listCloudBriefingRuns",
      "teyrin:cloud-sync:list-cloud-briefing-runs",
      "workspace.read",
    ],
    [
      "runCloudBriefingNow",
      "teyrin:cloud-sync:run-cloud-briefing-now",
      "workspace.configure",
    ],
    [
      "pausePreviousVaultBriefings",
      "teyrin:cloud-sync:pause-previous-briefings",
      "workspace.configure",
    ],
    [
      "acknowledgeRecoveryKey",
      "teyrin:cloud-sync:acknowledge-recovery-key",
      "workspace.configure",
    ],
  ] as const) {
    assert.match(preloadSource, new RegExp(`${methodName}:`));
    assert.match(preloadSource, new RegExp(channelName));
    assert.match(
      cloudSyncIpcSource,
      new RegExp(
        `secureHandle\\(\\s*"${channelName}",\\s*"${capability.replace(".", "\\.")}"`,
      ),
    );
  }
});
