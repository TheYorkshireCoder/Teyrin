import assert from "node:assert/strict";
import test from "node:test";

import type {
  CodeSandboxV1,
  SandboxResultV1,
  SandboxRunOptionsV1,
} from "../src/main/code-sandbox.js";
import {
  buildProvisionScript,
  detectDevcontainer,
  inspectToolchains,
  parseDevcontainerJsonc,
  parseToolchainProbeOutput,
  provisionToolchains,
  RECOMMENDED_TOOLCHAINS,
  stripJsoncCommentsAndTrailingCommas,
  TOOLCHAIN_PROBE_SCRIPT,
  TOOLCHAIN_SPECS,
  type ToolchainIdV1,
} from "../src/main/code-toolchains.js";

const WS = "ws_112233445566";

function probeLine(id: string, bin: string, version: string): string {
  return `__TEYRIN_TOOL__\t${id}\t${bin}\t${version}`;
}

test("parseToolchainProbeOutput extracts all 14 tools and flags missing ones", () => {
  const raw = [
    "ignored noise line",
    probeLine("git", "/usr/bin/git", "git version 2.43.0"),
    probeLine("node", "/usr/bin/node", "v22.14.0"),
    probeLine("npm", "/usr/bin/npm", "10.9.2"),
    probeLine("pnpm", "/usr/local/bin/pnpm", "11.16.0"),
    probeLine("python3", "/usr/bin/python3", "Python 3.12.3"),
    probeLine("uv", "", ""),
    probeLine("pytest", "/usr/bin/python3 -m pytest", "pytest 8.3.2"),
    probeLine("rg", "/usr/bin/rg", "ripgrep 14.1.0"),
    probeLine("tsc", "./node_modules/.bin/tsc", "Version 6.0.3"),
    probeLine("eslint", "", ""),
    probeLine("pyright", "/usr/local/bin/pyright", "pyright 1.1.390"),
    probeLine("gcc", "", ""),
    probeLine("go", "/usr/local/go/bin/go", "go version go1.23.4 linux/amd64"),
    probeLine("cargo", "", ""),
  ].join("\n");

  const tools = parseToolchainProbeOutput(raw);
  assert.equal(tools.length, TOOLCHAIN_SPECS.length);
  const byId = new Map(tools.map((tool) => [tool.id, tool]));

  assert.equal(byId.get("git")?.available, true);
  assert.equal(byId.get("git")?.version, "git version 2.43.0");
  assert.equal(byId.get("git")?.path, "/usr/bin/git");
  assert.equal(byId.get("uv")?.available, false);
  assert.equal(byId.get("uv")?.version, undefined);
  assert.equal(byId.get("tsc")?.path, "./node_modules/.bin/tsc");
  assert.equal(byId.get("pytest")?.path, "/usr/bin/python3 -m pytest");
  assert.equal(byId.get("go")?.version, "go version go1.23.4 linux/amd64");
});

test("stripJsoncCommentsAndTrailingCommas handles comments, trailing commas, and URLs in strings", () => {
  const input = `{
    // Single-line comment
    "name": "Web App",
    "image": "https://mcr.microsoft.com/devcontainers/typescript-node:22", // inline comment
    /* Multi-line
       block comment */
    "forwardPorts": [
      3000,
      "localhost:5173",
    ],
  }`;
  const cleaned = stripJsoncCommentsAndTrailingCommas(input);
  const parsed = JSON.parse(cleaned) as Record<string, unknown>;
  assert.equal(parsed["name"], "Web App");
  assert.equal(
    parsed["image"],
    "https://mcr.microsoft.com/devcontainers/typescript-node:22",
  );
  assert.deepEqual(parsed["forwardPorts"], [3000, "localhost:5173"]);
});

test("parseDevcontainerJsonc extracts build, image, postCreateCommand, and forwardPorts safely", () => {
  const summary = parseDevcontainerJsonc(
    `{
      // Dev container for repo
      "name": "Python + Node",
      "build": {
        "dockerfile": "Dockerfile",
        "context": "..",
      },
      "postCreateCommand": ["pnpm", "install"],
      "forwardPorts": [3000, 8000, "db:5432", -5, 999999],
    }`,
    ".devcontainer/devcontainer.json",
  );
  assert.deepEqual(summary, {
    build: { context: "..", dockerfile: "Dockerfile" },
    forwardPorts: [3000, 8000, "db:5432"],
    name: "Python + Node",
    path: ".devcontainer/devcontainer.json",
    postCreateCommand: ["pnpm", "install"],
  });

  // Malformed JSON returns undefined rather than throwing.
  assert.equal(
    parseDevcontainerJsonc("{ not valid json", ".devcontainer.json"),
    undefined,
  );
});

test("inspectToolchains runs one offline probe and attaches devcontainer when workspaceId is provided", async () => {
  const calls: Array<{ kind: "run" | "runSystem"; network: boolean }> = [];
  const sandbox: CodeSandboxV1 = {
    importFolder: async () => undefined,
    removeWorkspace: async () => undefined,
    async run(_wsId, script, opts = {}) {
      calls.push({ kind: "run", network: opts.network === true });
      if (script.includes("__TEYRIN_TOOL__")) {
        return {
          exitCode: 0,
          output: [
            probeLine("git", "/usr/bin/git", "git version 2.43.0"),
            probeLine("python3", "/usr/bin/python3", "Python 3.12.3"),
          ].join("\n"),
          timedOut: false,
          truncated: false,
        };
      }
      return {
        exitCode: 0,
        output: `.devcontainer/devcontainer.json\n{"image":"mcr.microsoft.com/devcontainers/python:3.12","postCreateCommand":"pip install -e ."}`,
        timedOut: false,
        truncated: false,
      };
    },
    async runSystem(_script, opts = {}) {
      calls.push({ kind: "runSystem", network: opts.network === true });
      return {
        exitCode: 0,
        output: probeLine("git", "/usr/bin/git", "git version 2.43.0"),
        timedOut: false,
        truncated: false,
      };
    },
    workspacePath: (id) => `/home/teyrin-code/workspaces/${id}`,
  };

  // System-level inspection (no workspaceId).
  const sysReport = await inspectToolchains(sandbox, undefined, {
    now: () => new Date("2026-11-26T12:00:00.000Z"),
  });
  assert.equal(sysReport.checkedAt, "2026-11-26T12:00:00.000Z");
  assert.equal(sysReport.devcontainer, undefined);
  assert.ok(sysReport.missingRecommended.includes("rg"));
  assert.ok(!sysReport.missingRecommended.includes("git"));
  assert.deepEqual(calls, [{ kind: "runSystem", network: false }]);

  // Workspace-level inspection includes devcontainer summary (offline).
  const wsReport = await inspectToolchains(sandbox, WS);
  assert.equal(
    wsReport.devcontainer?.image,
    "mcr.microsoft.com/devcontainers/python:3.12",
  );
  assert.equal(wsReport.devcontainer?.postCreateCommand, "pip install -e .");
  assert.ok(calls.every((call) => call.network === false));
});

test("detectDevcontainer returns undefined when no devcontainer file exists", async () => {
  const sandbox: CodeSandboxV1 = {
    importFolder: async () => undefined,
    removeWorkspace: async () => undefined,
    run: async () => ({
      exitCode: 0,
      output: "",
      timedOut: false,
      truncated: false,
    }),
    workspacePath: (id) => `/home/teyrin-code/workspaces/${id}`,
  };
  assert.equal(await detectDevcontainer(sandbox, WS), undefined);
});

test("buildProvisionScript validates allowlist and generates safe isolated commands", () => {
  const script = buildProvisionScript([
    "rg",
    "pnpm",
    "pyright",
    "uv",
    "pytest",
  ]);
  assert.match(script, /apt-get install -y -qq --no-install-recommends/u);
  assert.match(script, /\bripgrep\b/u);
  assert.match(script, /\bpython3-pytest\b/u);
  assert.match(script, /\bxz-utils\b/u);
  assert.doesNotMatch(script, /apt-get install[^\n]*\bnodejs\b/u);
  assert.match(script, /https:\/\/nodejs\.org\/dist\/latest-v24\.x\//u);
  assert.match(script, /sha256sum -c -/u);
  assert.match(script, /-C \/usr\/local --strip-components=1/u);
  assert.match(script, /npm install -g --no-audit --no-fund pnpm pyright/u);
  assert.match(script, /runuser -u teyrin-code -- \/usr\/bin\/env -i/u);
  assert.match(script, /UV_INSTALL_DIR=\/home\/teyrin-code\/\.local\/bin/u);

  assert.throws(
    () => buildProvisionScript(["cargo" as ToolchainIdV1]),
    TypeError,
  );
  assert.throws(
    () => buildProvisionScript(["rg; rm -rf /" as ToolchainIdV1]),
    TypeError,
  );
});

test("provisionToolchains installs only missing tools, streams output, and re-inspects", async () => {
  let installedNow = false;
  const systemCalls: Array<{
    asRoot: boolean;
    network: boolean;
    script: string;
  }> = [];
  const streamed: string[] = [];

  const sandbox: CodeSandboxV1 = {
    importFolder: async () => undefined,
    removeWorkspace: async () => undefined,
    run: async () => ({
      exitCode: 0,
      output: "",
      timedOut: false,
      truncated: false,
    }),
    async runSystem(
      script: string,
      opts: SandboxRunOptionsV1 & { readonly asRoot?: boolean } = {},
    ): Promise<SandboxResultV1> {
      systemCalls.push({
        asRoot: opts.asRoot === true,
        network: opts.network === true,
        script,
      });
      if (script.includes("__TEYRIN_TOOL__")) {
        const lines = [
          probeLine("git", "/usr/bin/git", "git version 2.43.0"),
          probeLine("python3", "/usr/bin/python3", "Python 3.12.3"),
        ];
        if (installedNow) {
          lines.push(
            probeLine("node", "/usr/bin/node", "v22.14.0"),
            probeLine("npm", "/usr/bin/npm", "10.9.2"),
            probeLine("pnpm", "/usr/local/bin/pnpm", "11.16.0"),
            probeLine("uv", "/home/teyrin-code/.local/bin/uv", "uv 0.5.0"),
            probeLine("pytest", "/usr/bin/pytest", "pytest 8.3.2"),
            probeLine("rg", "/usr/bin/rg", "ripgrep 14.1.0"),
            probeLine("pyright", "/usr/local/bin/pyright", "pyright 1.1.390"),
          );
        }
        return {
          exitCode: 0,
          output: lines.join("\n"),
          timedOut: false,
          truncated: false,
        };
      }
      installedNow = true;
      opts.onOutput?.("[teyrin] installing...\n", "stdout");
      opts.onOutput?.("[teyrin] done.\n", "stdout");
      return {
        exitCode: 0,
        output: "[teyrin] installing...\n[teyrin] done.\n",
        timedOut: false,
        truncated: false,
      };
    },
    workspacePath: (id) => `/home/teyrin-code/workspaces/${id}`,
  };

  const result = await provisionToolchains(sandbox, {
    onOutput: (chunk) => streamed.push(chunk),
  });

  assert.equal(result.ok, true);
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(result.report.missingRecommended, []);
  assert.ok(result.installed.includes("rg"));
  assert.ok(result.installed.includes("uv"));
  assert.ok(result.installed.includes("pnpm"));
  assert.ok(!result.installed.includes("git"), "git was already installed");
  assert.deepEqual(streamed, ["[teyrin] installing...\n", "[teyrin] done.\n"]);

  // Calls: initial offline probe -> root network provision -> post offline probe.
  assert.equal(systemCalls.length, 3);
  assert.equal(systemCalls[0]!.asRoot, false);
  assert.equal(systemCalls[0]!.network, false);
  assert.equal(systemCalls[1]!.asRoot, true);
  assert.equal(systemCalls[1]!.network, true);
  assert.equal(systemCalls[2]!.asRoot, false);
  assert.equal(systemCalls[2]!.network, false);

  // Calling again when everything is installed does zero provisioning.
  const second = await provisionToolchains(sandbox, {
    tools: RECOMMENDED_TOOLCHAINS,
  });
  assert.equal(second.ok, true);
  assert.deepEqual(second.installed, []);
  assert.equal(systemCalls.length, 4, "only 1 probe call, no provision run");
});

test("TOOLCHAIN_PROBE_SCRIPT checks python3 -m pytest exit status instead of matching error text", () => {
  assert.match(
    TOOLCHAIN_PROBE_SCRIPT,
    /out=\$\("\$py" -m pytest --version 2>&1\)/u,
  );
  assert.doesNotMatch(TOOLCHAIN_PROBE_SCRIPT, /grep -qi pytest/u);
});
