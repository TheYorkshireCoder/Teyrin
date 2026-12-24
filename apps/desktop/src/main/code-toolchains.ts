import {
  assertWorkspaceId,
  type CodeSandboxV1,
  type SandboxResultV1,
} from "./code-sandbox.js";

/*
 * Fast toolchain inspection, read-only devcontainer detection, and safe
 * user-space provisioning inside the Teyrin WSL coding sandbox.
 */

export type ToolchainIdV1 =
  | "git"
  | "node"
  | "npm"
  | "pnpm"
  | "python3"
  | "uv"
  | "pytest"
  | "rg"
  | "tsc"
  | "eslint"
  | "pyright"
  | "gcc"
  | "go"
  | "cargo";

export interface ToolchainEntryV1 {
  readonly id: ToolchainIdV1;
  readonly name: string;
  readonly available: boolean;
  readonly version?: string;
  readonly path?: string;
}

export interface DevcontainerSummaryV1 {
  readonly path: string;
  readonly name?: string;
  readonly image?: string;
  readonly build?: {
    readonly dockerfile?: string;
    readonly context?: string;
  };
  readonly postCreateCommand?: string | readonly string[];
  readonly forwardPorts?: readonly (number | string)[];
}

export interface ToolchainReportV1 {
  readonly tools: readonly ToolchainEntryV1[];
  readonly missingRecommended: readonly ToolchainIdV1[];
  readonly checkedAt: string;
  readonly devcontainer?: DevcontainerSummaryV1;
}

export interface ToolchainProvisionResultV1 {
  readonly ok: boolean;
  readonly report: ToolchainReportV1;
  readonly output: string;
  readonly installed: readonly ToolchainIdV1[];
  readonly warnings: readonly string[];
}

interface ToolchainSpec {
  readonly id: ToolchainIdV1;
  readonly name: string;
  readonly recommended: boolean;
}

export const TOOLCHAIN_SPECS: readonly ToolchainSpec[] = [
  { id: "git", name: "Git", recommended: true },
  { id: "node", name: "Node.js", recommended: true },
  { id: "npm", name: "npm", recommended: true },
  { id: "pnpm", name: "pnpm", recommended: true },
  { id: "python3", name: "Python 3", recommended: true },
  { id: "uv", name: "uv", recommended: true },
  { id: "pytest", name: "pytest", recommended: true },
  { id: "rg", name: "ripgrep", recommended: true },
  { id: "tsc", name: "TypeScript (tsc)", recommended: false },
  { id: "eslint", name: "ESLint", recommended: false },
  { id: "pyright", name: "Pyright", recommended: true },
  { id: "gcc", name: "GCC", recommended: false },
  { id: "go", name: "Go", recommended: false },
  { id: "cargo", name: "Cargo (Rust)", recommended: false },
];

export const RECOMMENDED_TOOLCHAINS: readonly ToolchainIdV1[] =
  TOOLCHAIN_SPECS.filter((spec) => spec.recommended).map((spec) => spec.id);

const PROVISIONABLE_TOOLS = new Set<ToolchainIdV1>([
  "git",
  "node",
  "npm",
  "pnpm",
  "python3",
  "uv",
  "pytest",
  "rg",
  "pyright",
]);

const PROBE_MARKER = "__TEYRIN_TOOL__";
const DEVCONTAINER_MAX_BYTES = 128 * 1024;

/** Single fast parallel bash probe detecting all 14 developer tools in one round-trip. */
export const TOOLCHAIN_PROBE_SCRIPT = [
  `tmp=$(mktemp -d)`,
  `trap 'rm -rf "$tmp"' EXIT`,
  `emit_tool() {`,
  `  local idx="$1" id="$2" bin="$3" ver="$4"`,
  `  ver=$(printf '%s' "$ver" | tr '\\r\\t' '  ' | head -n 1)`,
  `  printf '${PROBE_MARKER}\\t%s\\t%s\\t%s\\n' "$id" "$bin" "$ver" > "$tmp/$idx"`,
  `}`,
  `probe_cmd() {`,
  `  local idx="$1" id="$2" cmd="$3" flag="\${4:---version}"`,
  `  local bin=""`,
  `  bin=$(command -v "$cmd" 2>/dev/null || true)`,
  `  if [ -n "$bin" ]; then`,
  `    local ver=""`,
  `    ver=$("$bin" $flag 2>&1 | head -n 1 || true)`,
  `    emit_tool "$idx" "$id" "$bin" "$ver"`,
  `  else`,
  `    emit_tool "$idx" "$id" "" ""`,
  `  fi`,
  `}`,
  `probe_local_or_global() {`,
  `  local idx="$1" id="$2" local_path="$3" cmd="$4" flag="\${5:---version}"`,
  `  local bin=""`,
  `  if [ -x "$local_path" ]; then`,
  `    bin="$local_path"`,
  `  else`,
  `    bin=$(command -v "$cmd" 2>/dev/null || true)`,
  `  fi`,
  `  if [ -n "$bin" ]; then`,
  `    local ver=""`,
  `    ver=$("$bin" $flag 2>&1 | head -n 1 || true)`,
  `    emit_tool "$idx" "$id" "$bin" "$ver"`,
  `  else`,
  `    emit_tool "$idx" "$id" "" ""`,
  `  fi`,
  `}`,
  `probe_cmd 01 git git --version &`,
  `probe_cmd 02 node node --version &`,
  `probe_cmd 03 npm npm --version &`,
  `probe_cmd 04 pnpm pnpm --version &`,
  `probe_cmd 05 python3 python3 --version &`,
  `probe_cmd 06 uv uv --version &`,
  `(`,
  `  if bin=$(command -v pytest 2>/dev/null); then`,
  `    emit_tool 07 pytest "$bin" "$("$bin" --version 2>&1 | head -n 1 || true)"`,
  `  elif py=$(command -v python3 2>/dev/null) && out=$("$py" -m pytest --version 2>&1); then`,
  `    ver=$(printf '%s\\n' "$out" | head -n 1)`,
  `    emit_tool 07 pytest "$py -m pytest" "$ver"`,
  `  else`,
  `    emit_tool 07 pytest "" ""`,
  `  fi`,
  `) &`,
  `probe_cmd 08 rg rg --version &`,
  `probe_local_or_global 09 tsc ./node_modules/.bin/tsc tsc --version &`,
  `probe_local_or_global 10 eslint ./node_modules/.bin/eslint eslint --version &`,
  `probe_local_or_global 11 pyright ./.venv/bin/pyright pyright --version &`,
  `probe_cmd 12 gcc gcc --version &`,
  `probe_cmd 13 go go version &`,
  `probe_cmd 14 cargo cargo --version &`,
  `wait`,
  `cat "$tmp"/* 2>/dev/null || true`,
].join("\n");

/** Runs a single fast shell probe inside WSL to detect installed developer toolchains. */
export async function inspectToolchains(
  sandbox: CodeSandboxV1,
  workspaceId?: string,
  options: { readonly signal?: AbortSignal; readonly now?: () => Date } = {},
): Promise<ToolchainReportV1> {
  const checkedAt = (options.now ?? (() => new Date()))().toISOString();
  let result: SandboxResultV1;
  let devcontainer: DevcontainerSummaryV1 | undefined;
  if (workspaceId !== undefined) {
    const id = assertWorkspaceId(workspaceId);
    const [probeResult, dcResult] = await Promise.all([
      sandbox.run(id, TOOLCHAIN_PROBE_SCRIPT, {
        maxOutputBytes: 32 * 1024,
        network: false,
        ...(options.signal ? { signal: options.signal } : {}),
        timeoutMs: 15_000,
      }),
      detectDevcontainer(sandbox, id, options),
    ]);
    result = probeResult;
    devcontainer = dcResult;
  } else if (sandbox.runSystem) {
    result = await sandbox.runSystem(TOOLCHAIN_PROBE_SCRIPT, {
      asRoot: false,
      maxOutputBytes: 32 * 1024,
      network: false,
      ...(options.signal ? { signal: options.signal } : {}),
      timeoutMs: 15_000,
    });
  } else {
    result = {
      exitCode: 0,
      output: "",
      timedOut: false,
      truncated: false,
    };
  }

  const tools = parseToolchainProbeOutput(result.output);
  const available = new Set(
    tools.filter((tool) => tool.available).map((tool) => tool.id),
  );
  const missingRecommended = RECOMMENDED_TOOLCHAINS.filter(
    (id) => !available.has(id),
  );

  return {
    checkedAt,
    ...(devcontainer ? { devcontainer } : {}),
    missingRecommended,
    tools,
  };
}

/** Parses the structured output of TOOLCHAIN_PROBE_SCRIPT into ToolchainEntryV1[]. */
export function parseToolchainProbeOutput(output: string): ToolchainEntryV1[] {
  const found = new Map<
    ToolchainIdV1,
    { readonly path?: string; readonly version?: string }
  >();
  for (const rawLine of output.split(/\r?\n/u)) {
    if (!rawLine.startsWith(`${PROBE_MARKER}\t`)) continue;
    const parts = rawLine.split("\t");
    const id = parts[1] as ToolchainIdV1 | undefined;
    const path = parts[2]?.trim() ?? "";
    const rawVersion = parts.slice(3).join("\t").trim();
    if (!id) continue;
    if (path) {
      const version = cleanVersionLine(rawVersion);
      found.set(id, {
        path,
        ...(version ? { version } : {}),
      });
    }
  }
  return TOOLCHAIN_SPECS.map((spec) => {
    const hit = found.get(spec.id);
    if (!hit?.path) {
      return {
        available: false,
        id: spec.id,
        name: spec.name,
      };
    }
    return {
      available: true,
      id: spec.id,
      name: spec.name,
      path: hit.path,
      ...(hit.version ? { version: hit.version } : {}),
    };
  });
}

function cleanVersionLine(raw: string): string | undefined {
  const cleaned = raw.trim().replace(/\s+/gu, " ");
  if (!cleaned) return undefined;
  return cleaned.slice(0, 160);
}

/**
 * Inspects `.devcontainer/devcontainer.json` or `.devcontainer.json` inside a
 * workspace (strictly read-only; never executes anything automatically).
 */
export async function detectDevcontainer(
  sandbox: CodeSandboxV1,
  workspaceId: string,
  options: { readonly signal?: AbortSignal } = {},
): Promise<DevcontainerSummaryV1 | undefined> {
  const id = assertWorkspaceId(workspaceId);
  const script = [
    `for candidate in .devcontainer/devcontainer.json .devcontainer.json; do`,
    `  if [ -f "$candidate" ]; then`,
    `    printf '%s\\n' "$candidate"`,
    `    head -c ${DEVCONTAINER_MAX_BYTES} -- "$candidate"`,
    `    exit 0`,
    `  fi`,
    `done`,
  ].join("\n");
  const result = await sandbox.run(id, script, {
    maxOutputBytes: DEVCONTAINER_MAX_BYTES + 1_024,
    network: false,
    ...(options.signal ? { signal: options.signal } : {}),
    timeoutMs: 10_000,
  });
  if (result.exitCode !== 0 || !result.output.trim()) return undefined;
  const newlineIndex = result.output.indexOf("\n");
  if (newlineIndex < 0) return undefined;
  const filePath = result.output.slice(0, newlineIndex).trim();
  const body = result.output.slice(newlineIndex + 1);
  if (
    filePath !== ".devcontainer/devcontainer.json" &&
    filePath !== ".devcontainer.json"
  ) {
    return undefined;
  }
  return parseDevcontainerJsonc(body, filePath);
}

/** Strips JSONC comments (`//`, `/* ... *\/`) and trailing commas while preserving strings. */
export function stripJsoncCommentsAndTrailingCommas(text: string): string {
  // Pass 1: strip // and /* */ comments outside of double-quoted strings.
  let withoutComments = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    const next = text[i + 1];
    if (inString) {
      withoutComments += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      withoutComments += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < text.length && text[i] !== "\n") i += 1;
      if (i < text.length) withoutComments += "\n";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < text.length - 1 && !(text[i] === "*" && text[i + 1] === "/")) {
        if (text[i] === "\n") withoutComments += "\n";
        i += 1;
      }
      i += 1;
      continue;
    }
    withoutComments += ch;
  }

  // Pass 2: remove trailing commas before `}` or `]` outside of strings.
  let out = "";
  inString = false;
  escaped = false;
  for (let i = 0; i < withoutComments.length; i += 1) {
    const ch = withoutComments[i]!;
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ",") {
      let lookahead = i + 1;
      while (
        lookahead < withoutComments.length &&
        /\s/u.test(withoutComments[lookahead]!)
      ) {
        lookahead += 1;
      }
      const nextToken = withoutComments[lookahead];
      if (nextToken === "}" || nextToken === "]") {
        continue;
      }
    }
    out += ch;
  }
  return out;
}

/** Parses a devcontainer JSONC file into a safe read-only summary. */
export function parseDevcontainerJsonc(
  text: string,
  path: string,
): DevcontainerSummaryV1 | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripJsoncCommentsAndTrailingCommas(text));
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return undefined;
  }
  const obj = parsed as Record<string, unknown>;
  const name =
    typeof obj["name"] === "string" && obj["name"].trim()
      ? obj["name"].trim().slice(0, 120)
      : undefined;
  const image =
    typeof obj["image"] === "string" && obj["image"].trim()
      ? obj["image"].trim().slice(0, 300)
      : undefined;

  let build: DevcontainerSummaryV1["build"];
  const rawBuild = obj["build"];
  if (rawBuild && typeof rawBuild === "object" && !Array.isArray(rawBuild)) {
    const record = rawBuild as Record<string, unknown>;
    const dockerfile =
      typeof record["dockerfile"] === "string" && record["dockerfile"].trim()
        ? record["dockerfile"].trim().slice(0, 200)
        : undefined;
    const context =
      typeof record["context"] === "string" && record["context"].trim()
        ? record["context"].trim().slice(0, 200)
        : undefined;
    if (dockerfile || context) {
      build = {
        ...(context ? { context } : {}),
        ...(dockerfile ? { dockerfile } : {}),
      };
    }
  } else if (
    typeof obj["dockerFile"] === "string" &&
    obj["dockerFile"].trim()
  ) {
    build = {
      dockerfile: obj["dockerFile"].trim().slice(0, 200),
      ...(typeof obj["context"] === "string" && obj["context"].trim()
        ? { context: obj["context"].trim().slice(0, 200) }
        : {}),
    };
  }

  let postCreateCommand: DevcontainerSummaryV1["postCreateCommand"];
  const rawPostCreate = obj["postCreateCommand"];
  if (typeof rawPostCreate === "string" && rawPostCreate.trim()) {
    postCreateCommand = rawPostCreate.trim().slice(0, 500);
  } else if (
    Array.isArray(rawPostCreate) &&
    rawPostCreate.every((item): item is string => typeof item === "string")
  ) {
    const trimmed = rawPostCreate
      .map((item) => item.trim())
      .filter(Boolean)
      .slice(0, 32);
    if (trimmed.length > 0) postCreateCommand = trimmed;
  }

  let forwardPorts: DevcontainerSummaryV1["forwardPorts"];
  const rawPorts = obj["forwardPorts"];
  if (Array.isArray(rawPorts)) {
    const ports: (number | string)[] = [];
    for (const item of rawPorts.slice(0, 32)) {
      if (
        typeof item === "number" &&
        Number.isSafeInteger(item) &&
        item > 0 &&
        item <= 65535
      ) {
        ports.push(item);
      } else if (
        typeof item === "string" &&
        /^[A-Za-z0-9.:_-]{1,64}$/u.test(item.trim())
      ) {
        ports.push(item.trim());
      }
    }
    if (ports.length > 0) forwardPorts = ports;
  }

  return {
    ...(build ? { build } : {}),
    ...(forwardPorts ? { forwardPorts } : {}),
    ...(image ? { image } : {}),
    ...(name ? { name } : {}),
    path,
    ...(postCreateCommand ? { postCreateCommand } : {}),
  };
}

/** Builds the validated, idempotent Ubuntu 24.04 provisioning script for missing tools. */
export function buildProvisionScript(
  missingTools: readonly ToolchainIdV1[],
): string {
  const wanted = new Set<ToolchainIdV1>();
  for (const tool of missingTools) {
    if (!PROVISIONABLE_TOOLS.has(tool)) {
      throw new TypeError(`Toolchain "${tool}" cannot be auto-provisioned.`);
    }
    wanted.add(tool);
  }
  if (wanted.size === 0) return "";

  const needsNode =
    wanted.has("node") ||
    wanted.has("npm") ||
    wanted.has("pnpm") ||
    wanted.has("pyright");
  const aptPackages = new Set<string>(["ca-certificates", "curl"]);
  if (wanted.has("git")) aptPackages.add("git");
  if (wanted.has("rg")) aptPackages.add("ripgrep");
  if (wanted.has("python3") || wanted.has("pytest") || wanted.has("uv")) {
    aptPackages.add("python3");
    aptPackages.add("python3-venv");
  }
  if (wanted.has("pytest")) aptPackages.add("python3-pytest");
  if (needsNode) {
    aptPackages.add("xz-utils");
  }

  const lines: string[] = [
    "set -euo pipefail",
    "export DEBIAN_FRONTEND=noninteractive",
    `echo "[teyrin] Installing base packages: ${[...aptPackages].sort().join(" ")}"`,
    "apt-get update -qq",
    `apt-get install -y -qq --no-install-recommends ${[...aptPackages].sort().join(" ")}`,
  ];

  if (needsNode) {
    lines.push(
      `node_major=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)`,
      `if [ "\${node_major:-0}" -lt 22 ]; then`,
      `  echo "[teyrin] Installing Node.js 24 LTS into /usr/local"`,
      `  arch=$(uname -m)`,
      `  case "$arch" in`,
      `    x86_64) node_arch="x64" ;;`,
      `    aarch64|arm64) node_arch="arm64" ;;`,
      `    *) echo "Unsupported architecture: $arch" >&2; exit 1 ;;`,
      `  esac`,
      `  tmp_node=$(mktemp -d)`,
      `  trap 'rm -rf "$tmp_node"' EXIT`,
      `  curl --proto "=https" --tlsv1.2 -fsSL "https://nodejs.org/dist/latest-v24.x/SHASUMS256.txt" -o "$tmp_node/SHASUMS256.txt"`,
      `  node_tarball=$(awk -v suffix="-linux-\${node_arch}.tar.xz" 'index($2, suffix) == length($2) - length(suffix) + 1 { print $2; exit }' "$tmp_node/SHASUMS256.txt")`,
      `  [ -n "$node_tarball" ] || { echo "Could not resolve Node.js 24 LTS tarball." >&2; exit 1; }`,
      `  curl --proto "=https" --tlsv1.2 -fsSL "https://nodejs.org/dist/latest-v24.x/\${node_tarball}" -o "$tmp_node/$node_tarball"`,
      `  (cd "$tmp_node" && grep "  \${node_tarball}$" SHASUMS256.txt | sha256sum -c -)`,
      `  tar -xJf "$tmp_node/$node_tarball" -C /usr/local --strip-components=1 --no-same-owner`,
      `  rm -rf "$tmp_node"`,
      `  trap - EXIT`,
      `fi`,
      `export PATH="/usr/local/bin:$PATH"`,
    );
  }

  const globalNpmPackages: string[] = [];
  if (wanted.has("pnpm")) globalNpmPackages.push("pnpm");
  if (wanted.has("pyright")) globalNpmPackages.push("pyright");
  if (globalNpmPackages.length > 0) {
    lines.push(
      `echo "[teyrin] Installing global npm tools: ${globalNpmPackages.join(" ")}"`,
      `npm install -g --no-audit --no-fund ${globalNpmPackages.join(" ")}`,
    );
  }

  if (wanted.has("uv")) {
    lines.push(
      `echo "[teyrin] Installing uv into /home/teyrin-code/.local/bin"`,
      `install -d -o teyrin-code -g teyrin-code -m 0755 /home/teyrin-code/.local/bin`,
      `runuser -u teyrin-code -- /usr/bin/env -i HOME=/home/teyrin-code PATH="/home/teyrin-code/.local/bin:/usr/local/bin:/usr/bin:/bin" UV_INSTALL_DIR=/home/teyrin-code/.local/bin /bin/sh -c 'curl --proto "=https" --tlsv1.2 -LsSf https://astral.sh/uv/install.sh | sh'`,
    );
  }

  lines.push(`echo "[teyrin] Toolchain provisioning complete."`);
  return lines.join("\n");
}

/**
 * Safely installs missing core developer tools inside WSL `Ubuntu-24.04`
 * (`ripgrep`, `uv`, `pytest`, `pyright`, Node.js + `pnpm`, etc.) and returns
 * the refreshed ToolchainReportV1.
 */
export async function provisionToolchains(
  sandbox: CodeSandboxV1,
  options: {
    readonly onOutput?: (chunk: string) => void;
    readonly signal?: AbortSignal;
    readonly tools?: readonly ToolchainIdV1[];
    readonly now?: () => Date;
  } = {},
): Promise<ToolchainProvisionResultV1> {
  const before = await inspectToolchains(sandbox, undefined, {
    ...(options.now ? { now: options.now } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const availableBefore = new Set(
    before.tools.filter((tool) => tool.available).map((tool) => tool.id),
  );

  const requested =
    options.tools !== undefined
      ? [...new Set(options.tools)]
      : [...RECOMMENDED_TOOLCHAINS];
  for (const id of requested) {
    if (!PROVISIONABLE_TOOLS.has(id)) {
      throw new TypeError(`Toolchain "${id}" cannot be auto-provisioned.`);
    }
  }
  const missing = requested.filter((id) => !availableBefore.has(id));
  if (missing.length === 0) {
    return {
      installed: [],
      ok: true,
      output: "All requested developer toolchains are already installed.",
      report: before,
      warnings: [],
    };
  }

  if (!sandbox.runSystem) {
    return {
      installed: [],
      ok: false,
      output: "This sandbox does not support system toolchain provisioning.",
      report: before,
      warnings: [
        "This sandbox does not support system toolchain provisioning.",
      ],
    };
  }

  const script = buildProvisionScript(missing);
  const provisionResult = await sandbox.runSystem(script, {
    asRoot: true,
    maxOutputBytes: 128 * 1024,
    network: true,
    ...(options.onOutput
      ? { onOutput: (chunk: string) => options.onOutput?.(chunk) }
      : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    timeoutMs: 10 * 60_000,
  });

  const after = await inspectToolchains(sandbox, undefined, {
    ...(options.now ? { now: options.now } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const availableAfter = new Set(
    after.tools.filter((tool) => tool.available).map((tool) => tool.id),
  );
  const installed = missing.filter((id) => availableAfter.has(id));
  const stillMissing = missing.filter((id) => !availableAfter.has(id));
  const warnings: string[] = [];
  if (provisionResult.timedOut) {
    warnings.push("Toolchain provisioning timed out before finishing.");
  }
  if (stillMissing.length > 0) {
    warnings.push(
      `Still unavailable after provisioning: ${stillMissing.join(", ")}.`,
    );
  }

  return {
    installed,
    ok: provisionResult.exitCode === 0 && !provisionResult.timedOut,
    output: provisionResult.output,
    report: after,
    warnings,
  };
}
