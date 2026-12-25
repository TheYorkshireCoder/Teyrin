import assert from "node:assert/strict";
import test from "node:test";
import {
  CODING_ENGINE_IDS,
  codingEngineProviderId,
  CodingEnginePolicyError,
  isCodingEngineSupportedOnPlatform,
  resolveCodingEngineAssignmentV1,
  type CodingEngineAssignmentInputV1,
  type CodingEngineProviderV1,
} from "../src/main/coding-engine.js";

const CLAUDE: CodingEngineProviderV1 = {
  id: "claude-cli",
  displayName: "Claude Code",
  allowedClassifications: ["public", "internal", "confidential"],
  permittedModels: ["sonnet", "opus"],
};

const OPENCODE: CodingEngineProviderV1 = {
  id: "opencode-cli",
  displayName: "OpenCode",
  allowedClassifications: ["public", "internal", "confidential"],
  permittedModels: ["opencode-cli-default"],
};

const CODEX: CodingEngineProviderV1 = {
  id: "codex-cli",
  displayName: "Codex",
  allowedClassifications: ["public", "internal", "confidential"],
  permittedModels: ["codex-cli-default"],
};

const GEMINI: CodingEngineProviderV1 = {
  id: "gemini-cli",
  displayName: "Gemini",
  allowedClassifications: ["public", "internal", "confidential"],
  permittedModels: ["gemini-cli-default"],
};

const ANTIGRAVITY: CodingEngineProviderV1 = {
  id: "antigravity-cli",
  displayName: "Antigravity",
  allowedClassifications: ["public", "internal", "confidential"],
  permittedModels: ["antigravity-cli-default"],
};

const OLLAMA: CodingEngineProviderV1 = {
  id: "ollama",
  displayName: "Ollama",
  allowedClassifications: ["public", "internal", "confidential", "restricted"],
  permittedModels: ["qwen3:8b"],
};

function resolve(input: Omit<CodingEngineAssignmentInputV1, "providers">) {
  return resolveCodingEngineAssignmentV1({
    platform: "darwin",
    ...input,
    providers: [CLAUDE, OPENCODE, OLLAMA],
  });
}

test("native and empty engine values stay on Teyrin's own worker loop", () => {
  for (const engine of [undefined, null, "", "  ", "native"]) {
    const resolved = resolve({
      engine,
      route: { providerId: "ollama", modelId: "qwen3:8b" },
      classification: "confidential",
    });
    assert.equal(resolved.engine, "native");
    assert.equal(resolved.providerId, "ollama");
    assert.equal(resolved.modelId, "qwen3:8b");
  }
});

test("maps each supported engine to its official CLI provider", () => {
  assert.equal(codingEngineProviderId("claude-cli"), "claude-cli");
  assert.equal(codingEngineProviderId("codex-cli"), "codex-cli");
  assert.equal(codingEngineProviderId("gemini-cli"), "gemini-cli");
  assert.equal(codingEngineProviderId("antigravity-cli"), "antigravity-cli");
  assert.equal(codingEngineProviderId("opencode"), "opencode-cli");
  assert.equal(codingEngineProviderId("native"), undefined);
});

test("rejects an unknown engine instead of guessing", () => {
  assert.throws(
    () => resolve({ engine: "not-a-real-engine" }),
    (error: unknown) =>
      error instanceof CodingEnginePolicyError &&
      error.code === "unknown_engine" &&
      /not supported/u.test(error.message),
  );
});

test("requires the engine provider to be configured", () => {
  assert.throws(
    () =>
      resolve({
        engine: "codex-cli",
        route: { providerId: "codex-cli", modelId: "gpt-6.2-sol" },
      }),
    (error: unknown) =>
      error instanceof CodingEnginePolicyError &&
      error.code === "engine_unavailable" &&
      /not configured/u.test(error.message),
  );
});

test("refuses to run a CLI engine against a different provider's model", () => {
  assert.throws(
    () =>
      resolve({
        engine: "claude-cli",
        route: { providerId: "ollama", modelId: "qwen3:8b" },
      }),
    (error: unknown) =>
      error instanceof CodingEnginePolicyError &&
      error.code === "engine_route_mismatch" &&
      /needs a Claude Code model/u.test(error.message),
  );
});

test("checks the model is permitted by the engine provider", () => {
  assert.throws(
    () =>
      resolve({
        engine: "claude-cli",
        route: { providerId: "claude-cli", modelId: "not-permitted" },
      }),
    (error: unknown) =>
      error instanceof CodingEnginePolicyError &&
      error.code === "engine_model_not_permitted",
  );
});

test("enforces the provider's data-classification allowance", () => {
  const internalOnly: CodingEngineProviderV1 = {
    ...CLAUDE,
    allowedClassifications: ["public", "internal"],
  };
  assert.throws(
    () =>
      resolveCodingEngineAssignmentV1({
        engine: "claude-cli",
        platform: "darwin",
        route: { providerId: "claude-cli", modelId: "sonnet" },
        classification: "confidential",
        providers: [internalOnly],
      }),
    (error: unknown) =>
      error instanceof CodingEnginePolicyError &&
      error.code === "classification_not_allowed",
  );
});

test("consumer subscription engines never run unattended or on a schedule", () => {
  for (const mode of [{ unattended: true }, { scheduled: true }]) {
    assert.throws(
      () =>
        resolve({
          engine: "claude-cli",
          route: { providerId: "claude-cli", modelId: "sonnet" },
          ...mode,
        }),
      (error: unknown) =>
        error instanceof CodingEnginePolicyError &&
        error.code === "unattended_disallowed" &&
        /cannot run unattended/u.test(error.message),
    );
  }
});

test("opencode may run unattended only after explicit owner opt-in", () => {
  assert.throws(
    () =>
      resolve({
        engine: "opencode",
        route: { providerId: "opencode-cli", modelId: "opencode-cli-default" },
        unattended: true,
      }),
    (error: unknown) =>
      error instanceof CodingEnginePolicyError &&
      error.code === "unattended_opt_in_required",
  );
  const allowed = resolve({
    engine: "opencode",
    route: { providerId: "opencode-cli", modelId: "opencode-cli-default" },
    unattended: true,
    allowUnattended: true,
  });
  assert.equal(allowed.engine, "opencode");
  assert.equal(allowed.providerId, "opencode-cli");
});

test("consumer subscription engines are refused in shared guest sessions", () => {
  assert.throws(
    () =>
      resolve({
        engine: "claude-cli",
        route: { providerId: "claude-cli", modelId: "sonnet" },
        guestSession: true,
      }),
    (error: unknown) =>
      error instanceof CodingEnginePolicyError &&
      error.code === "guest_disallowed",
  );
});

test("uses the engine provider's first permitted model when no route is given", () => {
  const resolved = resolve({ engine: "claude-cli" });
  assert.equal(resolved.engine, "claude-cli");
  assert.equal(resolved.providerId, "claude-cli");
  assert.equal(resolved.modelId, "sonnet");
  assert.match(resolved.reason, /own session/u);
});

test("Windows fails closed across every external CLI engine and CLI route override while Native succeeds without WSL", () => {
  const allProviders = [CLAUDE, CODEX, GEMINI, ANTIGRAVITY, OPENCODE, OLLAMA];

  assert.equal(isCodingEngineSupportedOnPlatform("native", "win32"), true);
  for (const engine of CODING_ENGINE_IDS) {
    assert.equal(isCodingEngineSupportedOnPlatform(engine, "darwin"), true);
    if (engine !== "native") {
      assert.equal(isCodingEngineSupportedOnPlatform(engine, "win32"), false);
      assert.equal(
        isCodingEngineSupportedOnPlatform(engine, "linux", false),
        false,
      );
      assert.equal(
        isCodingEngineSupportedOnPlatform(engine, "linux", true),
        true,
      );
      // Being told of a Linux sandbox changes nothing on Windows.
      assert.equal(
        isCodingEngineSupportedOnPlatform(engine, "win32", true),
        false,
      );
    }
  }

  // Native works cleanly on Windows with local, cloud API, or omitted routes.
  for (const engine of [undefined, null, "", "native"] as const) {
    const localNative = resolveCodingEngineAssignmentV1({
      engine,
      platform: "win32",
      providers: allProviders,
      route: { providerId: "ollama", modelId: "qwen3:8b" },
      classification: "restricted",
    });
    assert.equal(localNative.engine, "native");
    assert.equal(localNative.providerId, "ollama");

    const apiNative = resolveCodingEngineAssignmentV1({
      engine,
      platform: "win32",
      providers: allProviders,
      route: { providerId: "deepseek", modelId: "deepseek-chat" },
      classification: "internal",
    });
    assert.equal(apiNative.engine, "native");
    assert.equal(apiNative.providerId, "deepseek");

    const defaultNative = resolveCodingEngineAssignmentV1({
      engine,
      platform: "win32",
      providers: allProviders,
    });
    assert.equal(defaultNative.engine, "native");
  }

  // Every external CLI engine fails closed on Windows even when configured or
  // given allowUnattended / omitted route.
  const externalCases = [
    {
      engine: "opencode",
      providerId: "opencode-cli",
      modelId: "opencode-cli-default",
    },
    { engine: "claude-cli", providerId: "claude-cli", modelId: "sonnet" },
    {
      engine: "codex-cli",
      providerId: "codex-cli",
      modelId: "codex-cli-default",
    },
    {
      engine: "gemini-cli",
      providerId: "gemini-cli",
      modelId: "gemini-cli-default",
    },
    {
      engine: "antigravity-cli",
      providerId: "antigravity-cli",
      modelId: "antigravity-cli-default",
    },
  ] as const;

  for (const entry of externalCases) {
    // Explicit engine + matching route fails closed
    assert.throws(
      () =>
        resolveCodingEngineAssignmentV1({
          allowUnattended: true,
          engine: entry.engine,
          platform: "win32",
          providers: allProviders,
          route: { providerId: entry.providerId, modelId: entry.modelId },
        }),
      (error: unknown) =>
        error instanceof CodingEnginePolicyError &&
        error.code === "containment_unavailable" &&
        /Windows/u.test(error.message) &&
        /Native \(Teyrin\)/u.test(error.message),
    );

    // Explicit engine without route (default-model fallback) fails closed
    assert.throws(
      () =>
        resolveCodingEngineAssignmentV1({
          engine: entry.engine,
          platform: "win32",
          providers: allProviders,
        }),
      (error: unknown) =>
        error instanceof CodingEnginePolicyError &&
        error.code === "containment_unavailable",
    );

    // Direct role route override (`engine: "native"` or omitted + external CLI route) fails closed
    for (const nativeEngine of [undefined, "native"] as const) {
      assert.throws(
        () =>
          resolveCodingEngineAssignmentV1({
            engine: nativeEngine,
            platform: "win32",
            providers: allProviders,
            route: { providerId: entry.providerId, modelId: entry.modelId },
          }),
        (error: unknown) =>
          error instanceof CodingEnginePolicyError &&
          error.code === "containment_unavailable" &&
          error.message.includes(entry.providerId),
      );
    }

    // Same configured engine succeeds on macOS ("darwin")
    const macResolved = resolveCodingEngineAssignmentV1({
      engine: entry.engine,
      platform: "darwin",
      providers: allProviders,
      route: { providerId: entry.providerId, modelId: entry.modelId },
    });
    assert.equal(macResolved.engine, entry.engine);
    assert.equal(macResolved.providerId, entry.providerId);
  }
});

test("Linux without bubblewrap refuses outside coding engines up front; the native engine still takes their models", () => {
  const providers = [CLAUDE, OPENCODE, CODEX, GEMINI, ANTIGRAVITY, OLLAMA];
  const refused = (error: unknown) =>
    error instanceof CodingEnginePolicyError &&
    error.code === "containment_unavailable" &&
    /Linux.*sudo apt install bubblewrap/u.test(error.message) &&
    !/Windows|Seatbelt|WSL/u.test(error.message);
  for (const provider of providers.filter((entry) => entry !== OLLAMA)) {
    const route = {
      providerId: provider.id,
      modelId: provider.permittedModels[0]!,
    };
    const engine = CODING_ENGINE_IDS.find(
      (id) => codingEngineProviderId(id) === provider.id,
    )!;
    assert.throws(
      () =>
        resolveCodingEngineAssignmentV1({
          engine,
          linuxSandbox: false,
          platform: "linux",
          providers,
          route,
        }),
      refused,
    );
    assert.equal(
      resolveCodingEngineAssignmentV1({
        engine,
        linuxSandbox: true,
        platform: "linux",
        providers,
        route,
      }).engine,
      engine,
    );
    // Teyrin edits the files itself here and only asks the program for text.
    const native = resolveCodingEngineAssignmentV1({
      engine: "native",
      platform: "linux",
      providers,
      route,
    });
    assert.equal(native.engine, "native");
    assert.equal(native.providerId, provider.id);
  }
  assert.equal(
    resolveCodingEngineAssignmentV1({
      platform: "linux",
      providers,
      route: { providerId: "ollama", modelId: "qwen3:8b" },
    }).engine,
    "native",
  );
});
