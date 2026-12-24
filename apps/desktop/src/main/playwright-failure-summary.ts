import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

/*
 * Structured, token-efficient failure summariser for Playwright UI runs.
 *
 * When `code.run` or `code.test` executes a Playwright suite that fails, this
 * module extracts the first failing test/action, exact locator, source
 * location, visible accessible controls (from strict-mode output, inline ARIA
 * snapshots, or workspace `error-context.md` files), and bounded nearby code
 * snippets for the failing spec (and any referenced component file).
 *
 * Security: all disk reads (`error-context.md`, spec files, component files)
 * enforce strict `realpath` containment inside the workspace root and bounded
 * byte caps. Output is untrusted data, never instructions.
 */

export interface SourceLocationV1 {
  readonly column?: number;
  readonly file: string;
  readonly line: number;
}

import { buildPlaywrightReplayCommand } from "./playwright-run-env.js";

export interface PlaywrightFailureSummaryV1 {
  readonly action?: string;
  readonly componentSnippet?: {
    readonly file: string;
    readonly line: number;
    readonly lines: readonly string[];
  };
  readonly errorContextPath?: string;
  readonly expected?: string;
  readonly headline?: string;
  readonly locator?: string;
  readonly pageRoute?: string;
  readonly received?: string;
  readonly replayCommand?: string;
  readonly screenshotPath?: string;
  readonly sourceLocation?: SourceLocationV1;
  readonly specSnippet?: {
    readonly file: string;
    readonly line: number;
    readonly lines: readonly string[];
  };
  readonly testTitle?: string;
  readonly timeout?: string;
  readonly tracePath?: string;
  readonly visibleControls: readonly string[];
}

export interface SummarizePlaywrightFailureOptionsV1 {
  readonly command: string;
  readonly output: string;
  readonly workspaceRoot?: string;
}

const MAX_CONTEXT_FILE_BYTES = 64 * 1024;
const MAX_SOURCE_FILE_BYTES = 256 * 1024;
const MAX_VISIBLE_CONTROLS = 16;
const MAX_SNIPPET_RADIUS = 3;
const MAX_SNIPPET_LINE_CHARS = 140;
const MAX_SUMMARY_CHARS = 2_400;

const PLAYWRIGHT_COMMAND_RE = /\b(?:playwright|test:ui|test:e2e|pw-test)\b/iu;

const PLAYWRIGHT_OUTPUT_MARKERS: readonly RegExp[] = [
  /\bError:\s*(?:locator|page|frame)\.[A-Za-z0-9_]+:/u,
  /\bTimeoutError:\s*(?:locator|page|frame)\.[A-Za-z0-9_]+:/u,
  /\bexpect\(locator\)\.[A-Za-z0-9_]+/u,
  /\bTimed out \d+ms waiting for expect\(/u,
  /\bstrict mode violation:\s*.+\s+resolved to \d+ elements?/iu,
  /\bCall log:\s*\r?\n\s*-\s*waiting for\s+/u,
  /\bError Context:\s*[^\n]+error-context\.md\b/iu,
  /\bRunning \d+ tests? using \d+ workers?\b/u,
  /^\s*1\)\s+\[[^\]]+\]\s+›\s+/mu,
];

const INTERACTIVE_ROLES = new Set([
  "alert",
  "button",
  "checkbox",
  "combobox",
  "dialog",
  "heading",
  "link",
  "menuitem",
  "option",
  "radio",
  "searchbox",
  "slider",
  "spinbutton",
  "status",
  "switch",
  "tab",
  "textbox",
  "treeitem",
]);

const ARIA_CONTROL_LINE_RE =
  /^\s*-\s+(alert|button|checkbox|combobox|dialog|form|heading|img|link|listitem|main|menuitem|navigation|option|radio|region|searchbox|slider|spinbutton|status|switch|tab|tabpanel|textbox|treeitem)\b(.*)$/iu;

const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
const ANSI_ESCAPE_RE = new RegExp(
  `${ESC}\\[[0-9;?]*[A-Za-z]|${ESC}\\][^${BEL}]*(?:${BEL}|${ESC}\\\\)`,
  "gu",
);

/** Strips ANSI colour/cursor escape codes cleanly. */
export function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, "");
}

/**
 * Returns true when the command or output indicates a Playwright UI test run.
 * Callers should only invoke the summariser on failed/timed-out runs.
 */
export function isPlaywrightFailure(command: string, output: string): boolean {
  const cleanOutput = stripAnsi(output);
  if (PLAYWRIGHT_OUTPUT_MARKERS.some((pattern) => pattern.test(cleanOutput))) {
    return true;
  }
  if (!PLAYWRIGHT_COMMAND_RE.test(command)) {
    return false;
  }
  // When the command is Playwright, confirm output looks like a test/runner failure
  // rather than an empty string.
  return cleanOutput.trim().length > 0;
}

function sliceFirstFailureBlock(cleanOutput: string): string {
  const firstMatch = /(?:^|\n)\s*1\)\s+/u.exec(cleanOutput);
  if (!firstMatch) return cleanOutput;
  const start = firstMatch.index;
  const rest = cleanOutput.slice(start + firstMatch[0].length);
  const secondMatch =
    /\n\s*2\)\s+(?:\[[^\]]+\]\s+›\s+|[^\n]+\.(?:spec|test)\.[cm]?[jt]sx?:\d+)/u.exec(
      rest,
    );
  if (!secondMatch) return cleanOutput.slice(start);
  return cleanOutput.slice(
    start,
    start + firstMatch[0].length + secondMatch.index,
  );
}

function isInsideRoot(target: string, realRoot: string): boolean {
  return target === realRoot || target.startsWith(realRoot + sep);
}

function normaliseWorkspacePath(
  rawPath: string,
  roots: readonly string[] = [],
): string {
  let cleaned = rawPath.trim().replace(/^file:\/\//iu, "");
  // Strip dev-server URL origins (e.g. http://127.0.0.1:4173/src/App.tsx -> src/App.tsx)
  const urlMatch = /^https?:\/\/[^/]+\/(.+)$/iu.exec(cleaned);
  if (urlMatch) {
    cleaned = urlMatch[1]!.split(/[?#]/u, 1)[0]!;
  }
  cleaned = cleaned.replace(/\\/gu, "/").replace(/^\.\//u, "");
  if (isAbsolute(cleaned)) {
    for (const root of roots) {
      if (!root) continue;
      const rel = relative(root, cleaned).replace(/\\/gu, "/");
      if (rel && !rel.startsWith("../") && !isAbsolute(rel)) {
        return rel;
      }
    }
  }
  return cleaned;
}

async function readContainedWorkspaceFile(
  rawPath: string,
  realRoot: string | undefined,
  roots: readonly string[],
  maxBytes: number,
): Promise<
  { readonly content: string; readonly displayPath: string } | undefined
> {
  if (!realRoot || !rawPath || rawPath.includes("\0")) return undefined;
  const cleaned = normaliseWorkspacePath(rawPath, roots);
  if (!cleaned || cleaned.split("/").includes("..")) return undefined;
  const candidate = isAbsolute(cleaned) ? cleaned : resolve(realRoot, cleaned);
  try {
    const realTarget = await realpath(candidate);
    if (!isInsideRoot(realTarget, realRoot)) return undefined;
    const info = await stat(realTarget);
    if (!info.isFile() || info.size === 0 || info.size > maxBytes) {
      return undefined;
    }
    const content = await readFile(realTarget, "utf8");
    const rel = relative(realRoot, realTarget).replace(/\\/gu, "/");
    return { content, displayPath: rel || cleaned };
  } catch {
    return undefined;
  }
}

function extractTestHeader(block: string): {
  readonly headerLocation?: SourceLocationV1;
  readonly testTitle?: string;
} {
  // e.g. `1) [chromium] › tests/ui/chat.spec.ts:42:5 › Chat › sends message ───`
  const numberedRe =
    /(?:^|\n)\s*1\)\s+(?:\[[^\]]+\]\s+›\s+)?([^\s›]+?\.[cm]?[jt]sx?):(\d+):(\d+)\s+›\s+(.+?)(?:\s+─+)?\s*(?:\n|$)/u;
  const match = numberedRe.exec(block);
  if (match) {
    return {
      headerLocation: {
        column: Number(match[3]),
        file: match[1]!.trim(),
        line: Number(match[2]),
      },
      testTitle: match[4]!.trim().replace(/\s+─+$/u, ""),
    };
  }
  const simpleRe =
    /(?:^|\n)\s*(?:1\)|✘\s+\d+)\s+(?:\[[^\]]+\]\s+›\s+)?(.+?)(?:\s+─+)?\s*(?:\n|$)/u;
  const simple = simpleRe.exec(block);
  if (simple) {
    return { testTitle: simple[1]!.trim().replace(/\s+─+$/u, "") };
  }
  return {};
}

function extractActionAndError(block: string): {
  readonly action?: string;
  readonly expected?: string;
  readonly headline?: string;
  readonly locator?: string;
  readonly received?: string;
  readonly timeout?: string;
} {
  let action: string | undefined;
  let timeout: string | undefined;
  let headline: string | undefined;
  let locator: string | undefined;
  let expected: string | undefined;
  let received: string | undefined;

  const expectTimedOut =
    /Error:\s*Timed out (\d+\s*ms) waiting for (expect\([^)\n]+\)\.[A-Za-z0-9_]+\([^)\n]*\))/iu.exec(
      block,
    );
  if (expectTimedOut) {
    timeout = expectTimedOut[1]!.replace(/\s+/gu, "");
    action = expectTimedOut[2]!.trim();
    headline = `Timed out ${timeout} waiting for ${action}`;
  }

  const expectFailed =
    /Error:\s*(expect\([^)\n]+\)\.[A-Za-z0-9_]+\([^)\n]*\))\s+failed/iu.exec(
      block,
    );
  if (!action && expectFailed) {
    action = expectFailed[1]!.trim();
    headline = `${action} failed`;
  }

  const methodError =
    /(?:TimeoutError|Error):\s*((?:locator|page|frame)\.[A-Za-z0-9_]+):\s*(.+)/u.exec(
      block,
    );
  if (!action && methodError) {
    action = methodError[1]!.trim();
    headline = methodError[2]!.trim().slice(0, 180);
  }

  const timeoutMatch =
    /(?:Test timeout of|Timeout|Timed out)\s*:?\s*(\d+\s*ms)/iu.exec(block);
  if (!timeout && timeoutMatch) {
    timeout = timeoutMatch[1]!.replace(/\s+/gu, "");
  }

  if (!headline) {
    const strictViolation =
      /(strict mode violation:\s*.+?\s+resolved to \d+ elements?)/iu.exec(
        block,
      );
    if (strictViolation) {
      headline = strictViolation[1]!.trim().slice(0, 180);
    } else {
      const genericError = /^\s*(?:TimeoutError|Error):\s*(.+)$/mu.exec(block);
      if (genericError) {
        headline = genericError[1]!.trim().slice(0, 180);
      }
    }
  }

  const explicitLocator = /^\s*Locator:\s*(.+)$/mu.exec(block);
  if (explicitLocator) {
    locator = explicitLocator[1]!.trim();
  }
  if (!locator) {
    const strictLocator =
      /strict mode violation:\s*(.+?)\s+resolved to \d+ elements?/iu.exec(
        block,
      );
    if (strictLocator) {
      locator = strictLocator[1]!.trim();
    }
  }
  if (!locator) {
    const callLogLocator =
      /^\s*-\s*waiting for\s+(.+?)(?:\s+to be\b.*)?$/mu.exec(block);
    if (callLogLocator) {
      locator = callLogLocator[1]!.trim();
    }
  }

  const expectedMatch = /^\s*Expected(?:\s+\w+)?:\s*(.+)$/mu.exec(block);
  if (expectedMatch) {
    expected = expectedMatch[1]!.trim().slice(0, 120);
  }
  const receivedMatch = /^\s*Received(?:\s+\w+)?:\s*(.+)$/mu.exec(block);
  if (receivedMatch) {
    received = receivedMatch[1]!.trim().slice(0, 120);
  }

  return {
    ...(action ? { action } : {}),
    ...(expected ? { expected } : {}),
    ...(headline ? { headline } : {}),
    ...(locator ? { locator } : {}),
    ...(received ? { received } : {}),
    ...(timeout ? { timeout } : {}),
  };
}

function isSpecLikePath(filePath: string): boolean {
  return (
    /(?:^|\/)(?:tests?|e2e|specs?)\//iu.test(filePath) ||
    /\.(?:spec|test)\.[cm]?[jt]sx?$/iu.test(filePath)
  );
}

function isComponentLikePath(filePath: string): boolean {
  if (isSpecLikePath(filePath)) return false;
  if (/node_modules|playwright-core|@playwright/iu.test(filePath)) return false;
  return /\.(?:tsx|jsx|ts|js|mts|mjs|vue|svelte)$/iu.test(filePath);
}

function extractStackLocations(
  block: string,
  roots: readonly string[] = [],
): {
  readonly componentLocation?: SourceLocationV1;
  readonly specLocation?: SourceLocationV1;
} {
  let specLocation: SourceLocationV1 | undefined;
  let componentLocation: SourceLocationV1 | undefined;
  const frameRe =
    /\bat\s+(?:[^\n(]+?\s+\()?((?:https?:\/\/[^\s)]+|(?:[A-Za-z]:)?[^\s():]+?\.(?:[cm]?[jt]sx?|vue|svelte))):(\d+):(\d+)\)?/gu;
  let match: RegExpExecArray | null;
  while ((match = frameRe.exec(block)) !== null) {
    const rawFile = match[1]!;
    if (
      /node_modules|node:internal|playwright-core|@playwright/iu.test(rawFile)
    ) {
      continue;
    }
    const file = normaliseWorkspacePath(rawFile, roots);
    const loc: SourceLocationV1 = {
      column: Number(match[3]),
      file,
      line: Number(match[2]),
    };
    if (!specLocation && isSpecLikePath(file)) {
      specLocation = loc;
    } else if (!componentLocation && isComponentLikePath(file)) {
      componentLocation = loc;
    }
    if (specLocation && componentLocation) break;
  }
  return {
    ...(componentLocation ? { componentLocation } : {}),
    ...(specLocation ? { specLocation } : {}),
  };
}

function extractErrorContextPaths(block: string): string[] {
  const paths: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string) => {
    const cleaned = raw.trim().replace(/^["'`]|["'`]$/gu, "");
    if (!cleaned || seen.has(cleaned)) return;
    seen.add(cleaned);
    paths.push(cleaned);
  };

  const errorContextRe = /Error Context:\s*([^\s\n]+?\.(?:md|txt|ya?ml))/giu;
  let m: RegExpExecArray | null;
  while ((m = errorContextRe.exec(block)) !== null) {
    add(m[1]!);
  }

  const genericPathRe =
    /(?:^|\s)((?:[A-Za-z0-9_./\\-]+\/)?(?:error-context\.md|aria-snapshot[^\s]*\.(?:ya?ml|md)))\b/giu;
  while ((m = genericPathRe.exec(block)) !== null) {
    add(m[1]!);
  }
  return paths;
}

function extractControlsFromAriaText(text: string): string[] {
  const preferred: string[] = [];
  const secondary: string[] = [];
  const seen = new Set<string>();

  for (const rawLine of text.split(/\r?\n/u)) {
    const match = ARIA_CONTROL_LINE_RE.exec(rawLine);
    if (!match) continue;
    const role = match[1]!.toLowerCase();
    let rest = match[2]!.trim();
    // Strip trailing YAML mapping colon when empty or followed by child list
    rest = rest.replace(/:\s*$/u, "").trim();
    // Keep concise label + state flags, cap length
    if (rest.length > 90) {
      rest = `${rest.slice(0, 87)}...`;
    }
    const label = rest ? `${role} ${rest}` : role;
    if (seen.has(label)) continue;
    seen.add(label);
    if (INTERACTIVE_ROLES.has(role)) {
      preferred.push(label);
    } else {
      secondary.push(label);
    }
  }

  return [...preferred, ...secondary].slice(0, MAX_VISIBLE_CONTROLS);
}

function extractStrictModeControls(block: string): string[] {
  const controls: string[] = [];
  const seen = new Set<string>();
  // Matches: `1) <button ...>Save</button> aka getByRole('button', { name: 'Save' })`
  const strictLineRe =
    /^\s*\d+\)\s+(<[^>]+>[^<\n]*(?:<\/[^>]+>)?)\s+aka\s+(.+)$/gmu;
  let match: RegExpExecArray | null;
  while ((match = strictLineRe.exec(block)) !== null) {
    const aka = match[2]!.trim();
    const element = match[1]!.trim().replace(/\s+/gu, " ");
    const entry = aka.length <= 90 ? aka : `${aka.slice(0, 87)}...`;
    const rendered = element.length <= 60 ? `${entry}  (${element})` : entry;
    if (!seen.has(rendered)) {
      seen.add(rendered);
      controls.push(rendered);
    }
  }
  return controls;
}

function extractInlineCodeFrame(block: string): string[] | undefined {
  const lines = block.split(/\r?\n/u);
  const frame: string[] = [];
  let sawArrow = false;
  for (const line of lines) {
    if (/^\s*[> ]?\s*\d+\s*\|\s?/u.test(line)) {
      if (/^\s*>\s*\d+\s*\|/u.test(line)) sawArrow = true;
      frame.push(line.slice(0, MAX_SNIPPET_LINE_CHARS));
      if (frame.length >= MAX_SNIPPET_RADIUS * 2 + 1) break;
    } else if (frame.length > 0 && !/^\s*\|\s*\^/u.test(line)) {
      break;
    }
  }
  return sawArrow && frame.length > 0 ? frame : undefined;
}

function buildNumberedSnippet(
  content: string,
  targetLine: number,
  radius = MAX_SNIPPET_RADIUS,
): string[] {
  const allLines = content.split(/\r?\n/u);
  if (allLines.length === 0) return [];
  const clampedTarget = Math.max(1, Math.min(allLines.length, targetLine));
  const start = Math.max(1, clampedTarget - radius);
  const end = Math.min(allLines.length, clampedTarget + radius);
  const width = String(end).length;
  const out: string[] = [];
  for (let lineNum = start; lineNum <= end; lineNum += 1) {
    const marker = lineNum === clampedTarget ? ">" : " ";
    const text = (allLines[lineNum - 1] ?? "").slice(0, MAX_SNIPPET_LINE_CHARS);
    out.push(`${marker} ${String(lineNum).padStart(width, " ")} | ${text}`);
  }
  return out;
}

function inferLocatorFromSnippet(lines: readonly string[]): string | undefined {
  const target = lines.find((line) => line.startsWith(">")) ?? lines.join("\n");
  const match =
    /\b(?:getBy(?:Role|Label|Text|TestId|Placeholder|Title|AltText)|locator)\([^)\n]+(?:\{[^}\n]*\})?\)/u.exec(
      target,
    );
  return match ? match[0] : undefined;
}

/**
 * Parses a failed Playwright command's output (and optional workspace files
 * such as `error-context.md` and the failing spec/component files) into a
 * structured summary object.
 */
export async function summarizePlaywrightFailure(
  options: SummarizePlaywrightFailureOptionsV1,
): Promise<PlaywrightFailureSummaryV1 | undefined> {
  if (!isPlaywrightFailure(options.command, options.output)) {
    return undefined;
  }

  const cleanOutput = stripAnsi(options.output);
  const block = sliceFirstFailureBlock(cleanOutput);
  let realRoot: string | undefined;
  const roots: string[] = [];
  if (options.workspaceRoot) {
    const resolvedRoot = resolve(options.workspaceRoot);
    try {
      realRoot = await realpath(resolvedRoot);
      roots.push(realRoot);
    } catch {
      realRoot = undefined;
    }
    if (resolvedRoot !== realRoot) {
      roots.push(resolvedRoot);
    }
  }

  const { headerLocation, testTitle } = extractTestHeader(block);
  const errorInfo = extractActionAndError(block);
  const stackLocs = extractStackLocations(block, roots);

  const rawSourceLocation = stackLocs.specLocation ?? headerLocation;
  const sourceLocation: SourceLocationV1 | undefined = rawSourceLocation
    ? {
        ...rawSourceLocation,
        file: normaliseWorkspacePath(rawSourceLocation.file, roots),
      }
    : undefined;

  // Gather visible accessible controls from strict-mode output, inline ARIA, and disk error-context.md
  const controlSet = new Set<string>();
  const addControls = (items: readonly string[]) => {
    for (const item of items) {
      if (controlSet.size >= MAX_VISIBLE_CONTROLS) break;
      controlSet.add(item);
    }
  };
  addControls(extractStrictModeControls(block));
  addControls(extractControlsFromAriaText(block));

  let errorContextPath: string | undefined;
  const candidateContextPaths = extractErrorContextPaths(block);
  for (const candidate of candidateContextPaths) {
    const file = await readContainedWorkspaceFile(
      candidate,
      realRoot,
      roots,
      MAX_CONTEXT_FILE_BYTES,
    );
    if (file) {
      errorContextPath = file.displayPath;
      addControls(extractControlsFromAriaText(file.content));
      break;
    }
  }

  // Nearby code snippet for failing spec location
  let specSnippet:
    | {
        readonly file: string;
        readonly line: number;
        readonly lines: readonly string[];
      }
    | undefined;
  if (sourceLocation) {
    const specFile = await readContainedWorkspaceFile(
      sourceLocation.file,
      realRoot,
      roots,
      MAX_SOURCE_FILE_BYTES,
    );
    if (specFile) {
      const lines = buildNumberedSnippet(specFile.content, sourceLocation.line);
      if (lines.length > 0) {
        specSnippet = {
          file: specFile.displayPath,
          line: sourceLocation.line,
          lines,
        };
      }
    }
  }
  if (!specSnippet) {
    const inlineFrame = extractInlineCodeFrame(block);
    if (inlineFrame && sourceLocation) {
      specSnippet = {
        file: sourceLocation.file,
        line: sourceLocation.line,
        lines: inlineFrame,
      };
    }
  }

  // Optional matching component snippet if referenced in error/stack and inside workspace
  let componentSnippet:
    | {
        readonly file: string;
        readonly line: number;
        readonly lines: readonly string[];
      }
    | undefined;
  if (stackLocs.componentLocation) {
    const compFile = await readContainedWorkspaceFile(
      stackLocs.componentLocation.file,
      realRoot,
      roots,
      MAX_SOURCE_FILE_BYTES,
    );
    if (compFile) {
      const lines = buildNumberedSnippet(
        compFile.content,
        stackLocs.componentLocation.line,
      );
      if (lines.length > 0) {
        componentSnippet = {
          file: compFile.displayPath,
          line: stackLocs.componentLocation.line,
          lines,
        };
      }
    }
  }

  const locator =
    errorInfo.locator ??
    (specSnippet ? inferLocatorFromSnippet(specSnippet.lines) : undefined);

  const traceMatch =
    /([A-Za-z0-9_./-]*test-results\/[^\s'"]+trace\.zip)\b/iu.exec(block);
  const tracePath = traceMatch ? traceMatch[1] : undefined;
  const screenshotMatch =
    /([A-Za-z0-9_./-]*test-results\/[^\s'"]+\.(?:png|jpe?g|webp))\b/iu.exec(
      block,
    );
  const screenshotPath = screenshotMatch ? screenshotMatch[1] : undefined;
  const routeMatch =
    /https?:\/\/(?:127\.0\.0\.1|localhost):\d+(\/[^\s'")\]]*)/iu.exec(block);
  const pageRoute = routeMatch ? routeMatch[1] : undefined;
  const replayCommand = sourceLocation
    ? buildPlaywrightReplayCommand({
        specFile: sourceLocation.file,
        ...(testTitle ? { testTitle } : {}),
      })
    : undefined;

  if (
    !testTitle &&
    !errorInfo.action &&
    !errorInfo.headline &&
    !locator &&
    !sourceLocation &&
    controlSet.size === 0
  ) {
    return undefined;
  }

  return {
    ...(errorInfo.action ? { action: errorInfo.action } : {}),
    ...(componentSnippet ? { componentSnippet } : {}),
    ...(errorContextPath ? { errorContextPath } : {}),
    ...(errorInfo.expected ? { expected: errorInfo.expected } : {}),
    ...(errorInfo.headline ? { headline: errorInfo.headline } : {}),
    ...(locator ? { locator } : {}),
    ...(pageRoute ? { pageRoute } : {}),
    ...(errorInfo.received ? { received: errorInfo.received } : {}),
    ...(replayCommand ? { replayCommand } : {}),
    ...(screenshotPath ? { screenshotPath } : {}),
    ...(sourceLocation ? { sourceLocation } : {}),
    ...(specSnippet ? { specSnippet } : {}),
    ...(testTitle ? { testTitle } : {}),
    ...(errorInfo.timeout ? { timeout: errorInfo.timeout } : {}),
    ...(tracePath ? { tracePath } : {}),
    visibleControls: [...controlSet],
  };
}

/**
 * Formats a Playwright failure summary into a compact, strictly bounded block
 * suitable for appending to `code.run` / `code.test` failure output.
 */
export function formatPlaywrightFailureSummary(
  summary: PlaywrightFailureSummaryV1,
): string {
  const lines: string[] = ["--- Playwright Failure Summary ---"];

  if (summary.testTitle) {
    lines.push(`Test: ${summary.testTitle}`);
  }
  if (summary.action || summary.headline || summary.timeout) {
    const parts: string[] = [];
    if (summary.action) parts.push(summary.action);
    if (summary.timeout && !summary.headline?.includes(summary.timeout)) {
      parts.push(`timeout ${summary.timeout}`);
    }
    if (summary.headline && summary.headline !== summary.action) {
      parts.push(summary.headline);
    }
    lines.push(`Action: ${parts.join(" — ")}`);
  }
  if (summary.locator) {
    lines.push(`Locator: ${summary.locator}`);
  }
  if (summary.expected || summary.received) {
    const pair = [
      summary.expected ? `expected ${summary.expected}` : "",
      summary.received ? `received ${summary.received}` : "",
    ]
      .filter(Boolean)
      .join(", ");
    if (pair) lines.push(`Assertion: ${pair}`);
  }
  if (summary.sourceLocation) {
    const loc = summary.sourceLocation;
    const formatted =
      loc.column !== undefined
        ? `${loc.file}:${loc.line}:${loc.column}`
        : `${loc.file}:${loc.line}`;
    lines.push(`Location: ${formatted}`);
  }
  if (summary.pageRoute) {
    lines.push(`Route: ${summary.pageRoute}`);
  }
  if (summary.replayCommand) {
    lines.push(`Targeted replay: ${summary.replayCommand}`);
  }
  if (summary.screenshotPath) {
    lines.push(`Screenshot: ${summary.screenshotPath}`);
  }
  if (summary.tracePath) {
    lines.push(`Trace: ${summary.tracePath}`);
  }
  if (summary.visibleControls.length > 0) {
    const sourceNote = summary.errorContextPath
      ? ` (from ${summary.errorContextPath})`
      : "";
    lines.push(`Visible controls${sourceNote}:`);
    for (const control of summary.visibleControls) {
      lines.push(`- ${control}`);
    }
  }
  if (summary.specSnippet) {
    lines.push(
      `Spec snippet (${summary.specSnippet.file}:${summary.specSnippet.line}):`,
    );
    lines.push(...summary.specSnippet.lines);
  }
  if (summary.componentSnippet) {
    lines.push(
      `Component snippet (${summary.componentSnippet.file}:${summary.componentSnippet.line}):`,
    );
    lines.push(...summary.componentSnippet.lines);
  }

  const rendered = lines.join("\n");
  if (rendered.length <= MAX_SUMMARY_CHARS) return rendered;
  return `${rendered.slice(0, MAX_SUMMARY_CHARS - 20)}\n[summary truncated]`;
}

/**
 * Convenience helper: inspects a failed command/output and returns a formatted
 * `\n\n--- Playwright Failure Summary ---\n...` block (or `""` if not a
 * Playwright failure).
 */
export async function buildPlaywrightFailureAppendix(
  options: SummarizePlaywrightFailureOptionsV1,
): Promise<string> {
  try {
    const summary = await summarizePlaywrightFailure(options);
    if (!summary) return "";
    return `\n\n${formatPlaywrightFailureSummary(summary)}`;
  } catch {
    return "";
  }
}
