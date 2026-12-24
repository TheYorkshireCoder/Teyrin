/**
 * Which folder an Orchestrate run will change, checked before planning (M10).
 *
 * Orchestrate works on the folder open in Code. When the request asks for a
 * disposable, scratch or test workspace, a run must not quietly plan against
 * (and branch from) whatever real repository happens to be open: unless the
 * open folder is plainly a throwaway one (in a temporary folder, or named
 * like one), the run stops before the architect is called or a worktree is
 * made, and says which folder is open and what to do.
 */
import { tmpdir } from "node:os";
import { basename, resolve, sep } from "node:path";

const DISPOSABLE_REQUEST_RE =
  /\b(?:disposable|throw[\s-]?away|scratch|temporary|temp|sandbox(?:ed)?|test(?:ing)?|dummy|fixture|demo|practice)\s+(?:git\s+)?(?:workspace|repo(?:sitory)?|folder|project|directory|codebase|checkout)\b/iu;

const DISPOSABLE_NAME_RE =
  /(?:^|[^a-z])(?:disposable|throw-?away|scratch|tmp|temp|sandbox|playground|test|demo|fixture|dummy|practice|example)(?:[^a-z]|$)/iu;

/** The request asks Orchestrate to work in a disposable workspace. */
export function requestsDisposableWorkspace(prompt: string): boolean {
  return DISPOSABLE_REQUEST_RE.test(prompt);
}

function isUnderTemporaryFolder(
  root: string,
  temporaryRoots: readonly string[],
): boolean {
  const resolved = resolve(root);
  return temporaryRoots.some((temporary) => {
    const base = resolve(temporary);
    return resolved === base || resolved.startsWith(base + sep);
  });
}

/**
 * Why this run must not start, or undefined. Only asked when the request
 * wants a disposable workspace.
 */
export function disposableWorkspaceProblem(input: {
  readonly prompt: string;
  readonly workspaceName: string;
  readonly workspaceRoot: string;
  readonly temporaryRoots?: readonly string[];
}): string | undefined {
  if (!requestsDisposableWorkspace(input.prompt)) return undefined;
  const temporaryRoots = input.temporaryRoots ?? [
    tmpdir(),
    "/tmp",
    "/private/tmp",
    "/var/folders",
    "/private/var/folders",
  ];
  if (
    isUnderTemporaryFolder(input.workspaceRoot, temporaryRoots) ||
    DISPOSABLE_NAME_RE.test(input.workspaceName) ||
    DISPOSABLE_NAME_RE.test(basename(input.workspaceRoot))
  ) {
    return undefined;
  }
  return `You asked for a disposable workspace, but the folder open in Code is "${input.workspaceName}" (${input.workspaceRoot}), which does not look disposable. Nothing was planned and no worktree was made. Open or create the disposable repository in Code, then send the request again.`;
}
