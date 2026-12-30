import type { RichToolStep } from "../store/chat-store";

export const CODE_EDIT_TOOL_NAMES = new Set<string>([
  "code.edit",
  "code.replace",
  "code.delete",
  "code.move",
]);

export const COMPLETED_TOOL_LABELS: Readonly<Record<string, string>> = {
  "Searching public sources": "Searched public sources",
  "Reading a public source": "Fetched web page",
  "Searching your sources": "Searched your sources",
  "Looking at your files": "Checked your files",
  "Searching your files": "Searched your files",
  "Reading your file": "Read your file",
  "Creating the document": "Created the document",
  "Reading the document": "Read the document",
  "Editing the document": "Edited the document",
  "Saving the document": "Saved the document",
  "Listing workspaces": "Listed workspaces",
  "Cloning the repository": "Cloned repository",
  "Reading code": "Read code",
  "Searching code": "Searched code",
  "Finding files": "Found files",
  "Searching code with grep": "Searched code",
  "Editing code": "Edited code",
  "Replacing code": "Replaced text",
  "Deleting path": "Deleted path",
  "Moving path": "Moved path",
  "Running a command": "Ran command",
  "Running the tests": "Ran tests",
  "Running diagnostics": "Ran diagnostics",
  "Starting background process": "Started background process",
  "Listing background processes": "Listed background processes",
  "Reading process output": "Read process output",
  "Stopping background process": "Stopped background process",
  "Exporting changes to host": "Exported changes to host",
  "Checking git status": "Checked git status",
  "Reading the diff": "Read diff",
  "Managing git branches": "Managed git branches",
  "Switching git branch": "Switched git branch",
  "Reading commit log": "Read commit log",
  Committing: "Committed changes",
  "Fetching from remote": "Fetched from remote",
  "Pulling from remote": "Pulled from remote",
  Pushing: "Pushed changes",
  "Checking GitHub status": "Checked GitHub status",
  "Checking remote status": "Checked GitHub status",
  "Opening the pull request": "Opened pull request",
  "Searching Gmail": "Searched Gmail",
  "Reading the email": "Read email",
  "Checking the calendar": "Checked calendar",
  "Searching Google Drive": "Searched Google Drive",
  "Reading the Drive file": "Read Drive file",
  "Saving the draft": "Saved draft",
  "Sending the email": "Sent email",
  "Creating the event": "Created event",
  "Listing MCP resources": "Listed MCP resources",
  "Reading MCP resource": "Read MCP resource",
  "Running isolated subagent task": "Completed subagent task",
};

const COMPLETED_BY_TOOL_NAME: Readonly<Record<string, string>> = {
  "code.workspaces": "Listed workspaces",
  "code.clone": "Cloned repository",
  "code.find_local_folder": "Looked for the folder",
  "code.open_local_folder": "Opened the folder",
  "code.start_worktree": "Started a worktree",
  "code.read": "Read code",
  "code.search": "Searched code",
  "code.glob": "Found files",
  "code.grep": "Searched code",
  "code.edit": "Edited code",
  "code.replace": "Replaced text",
  "code.delete": "Deleted file",
  "code.move": "Moved file",
  "code.run": "Ran command",
  "code.test": "Ran tests",
  "code.diagnostics": "Ran diagnostics",
  "code.process_start": "Started background process",
  "code.process_list": "Listed background processes",
  "code.process_output": "Read process output",
  "code.process_stop": "Stopped background process",
  "code.export_to_host": "Exported changes to host",
  "git.status": "Checked git status",
  "git.diff": "Read diff",
  "git.commit": "Committed changes",
  "git.branch": "Checked git branches",
  "git.checkout": "Switched branch",
  "git.log": "Read commit log",
  "git.fetch": "Fetched from remote",
  "git.pull": "Pulled from remote",
  "git.push": "Pushed changes",
  "git.remote_status": "Checked GitHub status",
  "github.create_pull_request": "Opened pull request",
};

const RUNNING_BY_TOOL_NAME: Readonly<Record<string, string>> = {
  "code.workspaces": "Listing workspaces",
  "code.clone": "Cloning repository",
  "code.find_local_folder": "Looking for the folder",
  "code.open_local_folder": "Opening the folder",
  "code.start_worktree": "Starting a worktree",
  "code.read": "Reading",
  "code.search": "Searching",
  "code.glob": "Finding files",
  "code.grep": "Searching",
  "code.edit": "Editing",
  "code.replace": "Replacing text in",
  "code.delete": "Deleting",
  "code.move": "Moving",
  "code.run": "Running",
  "code.test": "Running tests",
  "code.diagnostics": "Running diagnostics",
  "code.process_start": "Starting",
  "code.process_list": "Listing background processes",
  "code.process_output": "Reading process output",
  "code.process_stop": "Stopping background process",
  "code.export_to_host": "Exporting changes to host",
  "git.status": "Checking git status",
  "git.diff": "Reading diff",
  "git.commit": "Committing",
  "git.branch": "Checking git branches",
  "git.checkout": "Switching to",
  "git.log": "Reading commit log",
  "git.fetch": "Fetching from remote",
  "git.pull": "Pulling from remote",
  "git.push": "Pushing",
  "git.remote_status": "Checking GitHub status",
};

function truncatePreview(value: string, maxLen = 52): string {
  const clean = value.replace(/\s+/gu, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

function concisePath(raw: string): string {
  const normalized = raw.replace(/\\/gu, "/").replace(/^\.\//u, "").trim();
  if (normalized.length <= 48) return normalized;
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length <= 2) return truncatePreview(normalized, 48);
  const tail = parts.slice(-3).join("/");
  return tail.length <= 48 ? `…/${tail}` : truncatePreview(tail, 48);
}

export function parseStepArgs(
  step: Pick<RichToolStep, "args" | "argsPreview">,
): Record<string, unknown> | null {
  if (step.args && typeof step.args === "object") {
    return step.args as Record<string, unknown>;
  }
  const raw = step.argsPreview?.trim();
  if (!raw) return null;
  if (raw.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Truncated JSON preview — fall through to regex extraction.
    }
  }
  const extracted: Record<string, unknown> = {};
  const keys = [
    "path",
    "filePath",
    "from",
    "to",
    "source",
    "destination",
    "pattern",
    "glob",
    "query",
    "command",
    "cmd",
    "branch",
    "url",
    "message",
  ];
  for (const key of keys) {
    const match = new RegExp(
      `"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`,
      "u",
    ).exec(raw);
    if (match?.[1]) {
      extracted[key] = match[1].replace(/\\"/gu, '"').replace(/\\\\/gu, "\\");
    }
  }
  return Object.keys(extracted).length > 0 ? extracted : null;
}

function stringArg(
  args: Record<string, unknown> | null,
  ...keys: readonly string[]
): string | undefined {
  if (!args) return undefined;
  for (const key of keys) {
    const val = args[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return undefined;
}

function extractTargetPreview(
  name: string,
  args: Record<string, unknown> | null,
): string | undefined {
  if (!args) return undefined;
  if (name === "code.move") {
    const from = stringArg(args, "from", "source", "path");
    const to = stringArg(args, "to", "destination");
    if (from && to) return `${concisePath(from)} → ${concisePath(to)}`;
    if (from) return concisePath(from);
  }
  if (
    name === "code.read" ||
    name === "code.edit" ||
    name === "code.replace" ||
    name === "code.delete" ||
    name === "git.diff"
  ) {
    const path = stringArg(args, "path", "filePath");
    if (path) return concisePath(path);
  }
  if (name === "code.glob") {
    const pattern = stringArg(args, "pattern", "glob", "path");
    if (pattern) return truncatePreview(pattern, 44);
  }
  if (name === "code.grep" || name === "code.search") {
    const q = stringArg(args, "pattern", "query");
    if (q) return `"${truncatePreview(q, 40)}"`;
  }
  if (
    name === "code.run" ||
    name === "code.test" ||
    name === "code.process_start"
  ) {
    const cmd = stringArg(args, "command", "cmd");
    if (cmd) return truncatePreview(cmd, 48);
  }
  if (name === "git.checkout" || name === "git.push" || name === "git.branch") {
    const branch = stringArg(args, "branch", "name");
    if (branch) return truncatePreview(branch, 40);
  }
  if (name === "git.commit") {
    const msg = stringArg(args, "message");
    if (msg) return `"${truncatePreview(msg, 42)}"`;
  }
  if (name === "code.clone") {
    const url = stringArg(args, "url", "repository");
    if (url) {
      return truncatePreview(url.replace(/^https?:\/\/(?:www\.)?/iu, ""), 44);
    }
  }
  const fallback = stringArg(
    args,
    "path",
    "pattern",
    "query",
    "command",
    "branch",
  );
  return fallback ? truncatePreview(fallback, 44) : undefined;
}

function formatWithTarget(
  name: string,
  target: string,
  running: boolean,
): string | null {
  switch (name) {
    case "code.read":
      return running ? `Reading ${target}…` : `Read ${target}`;
    case "code.edit":
      return running ? `Editing ${target}…` : `Edited ${target}`;
    case "code.replace":
      return running
        ? `Replacing text in ${target}…`
        : `Replaced text in ${target}`;
    case "code.delete":
      return running ? `Deleting ${target}…` : `Deleted ${target}`;
    case "code.move":
      return running ? `Moving ${target}…` : `Moved ${target}`;
    case "code.glob":
      return running ? `Finding ${target}…` : `Found ${target}`;
    case "code.grep":
    case "code.search":
      return running ? `Searching ${target}…` : `Searched ${target}`;
    case "code.run":
    case "code.test":
      return running ? `Running ${target}…` : `Ran ${target}`;
    case "code.process_start":
      return running ? `Starting ${target}…` : `Started ${target}`;
    case "code.clone":
      return running ? `Cloning ${target}…` : `Cloned ${target}`;
    case "git.diff":
      return running
        ? `Reading diff for ${target}…`
        : `Read diff for ${target}`;
    case "git.checkout":
      return running ? `Switching to ${target}…` : `Switched to ${target}`;
    case "git.push":
      return running ? `Pushing ${target}…` : `Pushed ${target}`;
    case "git.branch":
      return running
        ? `Checking branch ${target}…`
        : `Checked branch ${target}`;
    case "git.commit":
      return running ? `Committing ${target}…` : `Committed ${target}`;
    default:
      return null;
  }
}

export function formatToolStepLabel(
  step: Pick<RichToolStep, "label" | "status"> &
    Partial<Pick<RichToolStep, "name" | "args" | "argsPreview">>,
): string {
  const toolName = step.name ?? "";
  const isRunning = step.status === "running";
  const args = parseStepArgs(step);
  if (toolName === "code.run" || toolName === "code.test") {
    const activity = describeCommandActivity(stringArg(args, "command", "cmd"));
    if (activity && isRunning) return `${activity}…`;
  }
  if (toolName === "code.verify") {
    return isRunning ? "Checking the work…" : "Checked the work";
  }
  const target = toolName ? extractTargetPreview(toolName, args) : undefined;

  if (target) {
    const formatted = formatWithTarget(toolName, target, isRunning);
    if (formatted) return formatted;
  }

  if (isRunning) {
    if (toolName && RUNNING_BY_TOOL_NAME[toolName] && !step.label) {
      return `${RUNNING_BY_TOOL_NAME[toolName]}…`;
    }
    return step.label;
  }

  const cleaned = step.label.replace(/(?:\.\.\.|…)+$/u, "").trim();
  if (step.status !== "completed") return cleaned;

  if (toolName && COMPLETED_BY_TOOL_NAME[toolName]) {
    return COMPLETED_BY_TOOL_NAME[toolName];
  }
  const exact = COMPLETED_TOOL_LABELS[cleaned];
  if (exact) return exact;
  if (cleaned.startsWith("Using ")) return `Used ${cleaned.slice(6)}`;
  if (cleaned.startsWith("Searching ")) return `Searched ${cleaned.slice(10)}`;
  if (cleaned.startsWith("Checking ")) return `Checked ${cleaned.slice(9)}`;
  if (cleaned.startsWith("Reading ")) return `Read ${cleaned.slice(8)}`;
  if (cleaned.startsWith("Running ")) return `Ran ${cleaned.slice(8)}`;
  if (cleaned.startsWith("Fetching ")) return `Fetched ${cleaned.slice(9)}`;
  if (cleaned.startsWith("Creating ")) return `Created ${cleaned.slice(9)}`;
  if (cleaned.startsWith("Editing ")) return `Edited ${cleaned.slice(8)}`;
  if (cleaned.startsWith("Listing ")) return `Listed ${cleaned.slice(8)}`;
  return cleaned;
}

export function countEditedFilesFromSteps(
  steps: readonly RichToolStep[] | undefined,
): number {
  const { edits, paths } = editedPathsFromSteps(steps);
  return paths.size > 0 ? paths.size : edits;
}

/**
 * The web page a coding reply made or changed, when it can be shown just as it
 * is. A project that has to be built first has its own way to run.
 */
export function pageToSeeFromSteps(
  steps: readonly RichToolStep[] | undefined,
): string | undefined {
  const kept = steps?.filter((step) => step.name !== "code.delete");
  const paths = [...editedPathsFromSteps(kept).paths];
  if (
    paths.some((path) =>
      /(?:^|\/)package\.json$|\.(?:[jt]sx|vue|svelte|astro|php|erb)$/iu.test(
        path,
      ),
    )
  ) {
    return undefined;
  }
  const pages = paths.filter(
    (path) => /\.html?$/iu.test(path) && !/^(?:\/|[a-z]:)/iu.test(path),
  );
  return (
    pages.find((path) => /^(?:.*\/)?index\.html?$/iu.test(path)) ?? pages.at(-1)
  );
}

function editedPathsFromSteps(steps: readonly RichToolStep[] | undefined): {
  readonly edits: number;
  readonly paths: ReadonlySet<string>;
} {
  const completedEdits = (steps ?? []).filter(
    (step) =>
      step.status === "completed" && CODE_EDIT_TOOL_NAMES.has(step.name),
  );
  const uniquePaths = new Set<string>();
  for (const step of completedEdits) {
    const args = parseStepArgs(step);
    const path = stringArg(
      args,
      "path",
      "filePath",
      "to",
      "destination",
      "from",
    );
    if (path) {
      uniquePaths.add(path.replace(/\\/gu, "/"));
    }
  }
  return { edits: completedEdits.length, paths: uniquePaths };
}

const COMMAND_ACTIVITIES: readonly (readonly [RegExp, string])[] = [
  [/\bplaywright\b|\be2e\b|\bcypress\b/iu, "Running browser tests"],
  [
    /\b(?:vitest|jest|mocha|pytest|unittest)\b|\b(?:npm|pnpm|yarn|bun|cargo|go)\s+(?:run\s+)?test\b|node --test/iu,
    "Running tests",
  ],
  [/\b(?:tsc|typecheck|type-check|mypy)\b/iu, "Checking types"],
  [/\b(?:eslint|lint|prettier|ruff|biome)\b/iu, "Checking style"],
  [/\bbuild\b/iu, "Building"],
];

/** Plain words for a well-known command; undefined for anything else. */
export function describeCommandActivity(
  command: string | undefined,
): string | undefined {
  if (!command) return undefined;
  const isInstall =
    /^(?:corepack\s+)?(?:npm|pnpm|yarn|bun|pip3?)\s+(?:install|add|ci|i)\b/iu.test(
      command.trim(),
    );
  if (isInstall) return "Installing packages";
  return COMMAND_ACTIVITIES.find(([pattern]) => pattern.test(command))?.[1];
}

export interface LivePlanStep {
  readonly status: "done" | "in_progress" | "pending";
  readonly title: string;
}

export const PLAN_STEP_NAME = "plan.update";

/** The newest plan the model has shown, if any. */
export function livePlanFromSteps(
  steps: readonly RichToolStep[] | undefined,
): readonly LivePlanStep[] | undefined {
  const latest = steps?.findLast(
    (step) => step.name === PLAN_STEP_NAME && step.status !== "failed",
  );
  const raw = latest ? parseStepArgs(latest)?.["steps"] : undefined;
  if (!Array.isArray(raw)) return undefined;
  const plan = raw.flatMap((entry): readonly LivePlanStep[] => {
    if (!entry || typeof entry !== "object") return [];
    const { status, title } = entry as Record<string, unknown>;
    if (typeof title !== "string" || !title.trim()) return [];
    return [
      {
        status:
          status === "done" || status === "in_progress" ? status : "pending",
        title: title.trim(),
      },
    ];
  });
  return plan.length > 0 ? plan : undefined;
}

const VERIFY_GATE_WORDS: Readonly<Record<string, string>> = {
  build: "build",
  e2e: "browser tests",
  lint: "style",
  typecheck: "types",
  unit: "unit tests",
};

/** Checks whose latest result in this reply was a full pass, in plain words. */
export function passedChecksFromSteps(
  steps: readonly RichToolStep[] | undefined,
): readonly string[] {
  const latest = new Map<string, boolean>();
  for (const step of steps ?? []) {
    if (CODE_EDIT_TOOL_NAMES.has(step.name) && step.status === "completed") {
      latest.clear();
    }
    if (step.name !== "code.verify" || !step.outputPreview) continue;
    for (const [, gate, status, scope, reason] of step.outputPreview.matchAll(
      /- (typecheck|lint|unit|build|e2e): status=(\w+), scope=(full|targeted)([^\n]*?)(?= - (?:typecheck|lint|unit|build|e2e):|\n|$)/gu,
    )) {
      if (scope !== "full") continue;
      latest.set(
        gate!,
        status === "passed" ||
          (status === "skipped" &&
            (reason ?? "").includes("already_passed_at_current_revision")),
      );
    }
  }
  return [...latest]
    .filter(([, passed]) => passed)
    .map(([gate]) => VERIFY_GATE_WORDS[gate] ?? gate);
}
