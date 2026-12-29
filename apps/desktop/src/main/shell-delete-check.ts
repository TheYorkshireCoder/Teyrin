import { execFileSync } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, resolve } from "node:path";

/*
 * Whether a shell command deletes or discards data, so that it is always
 * approved individually. The command is split into the parts a shell would run
 * and each part is judged by what it starts, so "for f in *; do rm $f; done"
 * is caught and a search for "rm -rf" is not.
 *
 * This reads commands; it does not run them. What a script file, a variable
 * or encoded text would do can't be seen from here.
 */

export interface ShellDeleteCheckOptionsV1 {
  /** Workspace working directory used to inspect stdout `>` redirect targets. */
  readonly cwd?: string;
}

const DELETERS = new Set([
  "rm",
  "rmdir",
  "unlink",
  "shred",
  "srm",
  "trash",
  "trash-put",
  "truncate",
  "wipefs",
  "rimraf",
  "del-cli",
  "trash-cli",
  "del",
  "erase",
  "rd",
  "ri",
  "remove-item",
  "clear-content",
  "clc",
  "clear-recyclebin",
  "dropdb",
  "dropuser",
]);
/** These start another command, given somewhere in their own words. */
const WRAPPERS = new Set([
  "sudo",
  "doas",
  "env",
  "command",
  "builtin",
  "exec",
  "nohup",
  "time",
  "timeout",
  "gtimeout",
  "nice",
  "ionice",
  "stdbuf",
  "setsid",
  "caffeinate",
  "watch",
  "parallel",
  "xargs",
  "gxargs",
  "busybox",
  "start",
  "start-process",
  "mise",
  "direnv",
  "uv",
  "poetry",
  "pipenv",
  "conda",
  "gio",
  // Windows: "if exist x del x" and "forfiles /c ...".
  "exist",
  "forfiles",
]);
const PACKAGE_RUNNERS = new Set([
  "pnpm",
  "pnpx",
  "npm",
  "npx",
  "yarn",
  "yarnpkg",
  "bun",
  "bunx",
  "corepack",
]);
const SHELLS = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "fish",
  "cmd",
  "powershell",
  "pwsh",
  "eval",
  "su",
  "wsl",
  "ssh",
  "iex",
  "invoke-expression",
]);
const KEYWORDS = new Set([
  "if",
  "then",
  "else",
  "elif",
  "while",
  "until",
  "do",
  "!",
]);
/** These print, search or store words, and never run them. */
const TEXT_ONLY = new Set([
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "ag",
  "ack",
  "echo",
  "printf",
  "git",
  "select-string",
  "write-host",
  "write-output",
]);
const INTERPRETER_RE =
  /^(?:node|nodejs|deno|bun|tsx|ts-node|python[\d.]*|py|ruby|perl|php|osascript|pwsh|powershell)$/u;
const CODE_DELETE_RE =
  /\b(?:rm|rmSync|rmdir|rmdirSync|unlink|unlinkSync|rmtree|removedirs|rm_rf|rm_r|rimraf|send2trash)\s*\(|\bos\.remove\s*\(|\bFileUtils\.rm|\b(?:File|Dir)\.(?:delete|unlink)\b|\bunlink\s+(?:["'$@%]|(?:qw|glob|shift)\b)|["'`](?:rm|rmdir|unlink)(?:["'`]\s*,|\s+-)|\bto delete\b/u;
const DOTNET_DELETE_RE = /IO\.(?:File|Directory)\]::Delete\b/iu;
const SQL_DELETE_RE =
  /\b(?:drop\s+(?:table|database|schema)|truncate\s+(?:table\s+)?\w|delete\s+from)\b/iu;
const MONGO_DELETE_RE =
  /\b(?:dropDatabase|drop|deleteMany|deleteOne|remove)\s*\(/u;
const MAX_DEPTH = 6;
/**
 * Characters read for one command, counting repeats. Past this, or past
 * MAX_DEPTH, the owner is asked: a command nobody can follow is not waved
 * through, and it can't hold the app up either.
 */
const MAX_WORK = 2_000_000;

interface EffortV1 {
  left: number;
}

interface ShellOutputRedirectV1 {
  readonly bareTruncate: boolean;
  readonly target: string;
}

interface ParsedV1 {
  readonly commands: readonly (readonly string[])[];
  /** Commands inside "$(…)" or backticks within double quotes. */
  readonly nested: readonly string[];
  readonly redirects: readonly ShellOutputRedirectV1[];
  readonly unclosed: boolean;
}

function isSafeRedirectTarget(target: string): boolean {
  const clean = target.trim().toLowerCase();
  return (
    clean === "" ||
    clean === "/dev/null" ||
    clean === "nul" ||
    clean === "/dev/stdout" ||
    clean === "/dev/stderr" ||
    clean.startsWith("&")
  );
}

function isBareTruncationWords(
  words: readonly string[],
  redirectTargetIndices: ReadonlySet<number>,
): boolean {
  const meaningful: string[] = [];
  for (let i = 0; i < words.length; i += 1) {
    if (redirectTargetIndices.has(i)) continue;
    const token = words[i]!;
    if (
      KEYWORDS.has(token) ||
      /^[A-Za-z_]\w*=/u.test(token) ||
      /^(?:\d*>>?|\d*>\|?|\d*<&|\d*>&|\d*<)/u.test(token)
    ) {
      continue;
    }
    meaningful.push(token);
  }
  if (meaningful.length === 0) return true;
  if (meaningful.length === 1) {
    const prog = programOf(meaningful[0]!);
    return prog === ":" || prog === "true";
  }
  return false;
}

function readRedirectTarget(source: string, startIndex: number): string {
  let scan = startIndex;
  while (scan < source.length && /[ \t]/u.test(source[scan]!)) scan += 1;
  let target = "";
  while (scan < source.length) {
    const ch = source[scan]!;
    if (ch === "'") {
      const end = source.indexOf("'", scan + 1);
      if (end < 0) {
        target += source.slice(scan + 1);
        break;
      }
      target += source.slice(scan + 1, end);
      scan = end + 1;
      continue;
    }
    if (ch === '"') {
      scan += 1;
      while (scan < source.length && source[scan] !== '"') {
        if (source[scan] === "\\" && scan + 1 < source.length) {
          target += source[scan + 1]!;
          scan += 2;
          continue;
        }
        target += source[scan]!;
        scan += 1;
      }
      if (scan < source.length && source[scan] === '"') scan += 1;
      continue;
    }
    if (ch === "\\" && scan + 1 < source.length) {
      target += source[scan + 1]!;
      scan += 2;
      continue;
    }
    if (/[\s;&|\n()`<>]/u.test(ch)) break;
    target += ch;
    scan += 1;
  }
  return target;
}

function parse(source: string): ParsedV1 {
  const commands: string[][] = [];
  const nested: string[] = [];
  const redirects: ShellOutputRedirectV1[] = [];
  let words: string[] = [];
  let pendingTargets: string[] = [];
  let pendingRedirectTargetIndices = new Set<number>();
  let expectRedirectTarget = false;
  let word = "";
  let started = false;
  let unclosed = false;
  const endWord = () => {
    if (started) {
      const idx = words.length;
      words.push(word);
      if (expectRedirectTarget) {
        pendingRedirectTargetIndices.add(idx);
        expectRedirectTarget = false;
      }
    }
    word = "";
    started = false;
  };
  const endCommand = () => {
    endWord();
    if (pendingTargets.length > 0) {
      const bareTruncate = isBareTruncationWords(
        words,
        pendingRedirectTargetIndices,
      );
      for (const target of pendingTargets) {
        redirects.push({ bareTruncate, target });
      }
      pendingTargets = [];
    }
    pendingRedirectTargetIndices = new Set<number>();
    expectRedirectTarget = false;
    if (words.length > 0) commands.push(words);
    words = [];
  };
  for (let at = 0; at < source.length; at += 1) {
    const char = source[at]!;
    const next = source[at + 1];
    if (char === "\\") {
      // A line that continues, or the next character taken literally. In a
      // Windows path the character simply loses its slash, which is harmless.
      if (next === "\n") at += 1;
      else if (next === "\r" && source[at + 2] === "\n") at += 2;
      else if (next !== undefined) {
        // Kept, so that "C:\\tools\\rm.exe" and "/bin/rm" both end in a name.
        word += started ? `\\${next}` : next;
        started = true;
        at += 1;
      }
    } else if (char === "'") {
      const end = source.indexOf("'", at + 1);
      if (end < 0) {
        unclosed = true;
        word += source.slice(at + 1);
        started = true;
        break;
      }
      word += source.slice(at + 1, end);
      started = true;
      at = end;
    } else if (char === '"') {
      started = true;
      let closed = false;
      for (at += 1; at < source.length; at += 1) {
        const inner = source[at]!;
        if (inner === '"') {
          closed = true;
          break;
        }
        if (inner === "\\" && /["\\$`]/u.test(source[at + 1] ?? "")) {
          word += source[at + 1]!;
          at += 1;
          continue;
        }
        if (inner === "$" && source[at + 1] === "(") {
          nested.push(source.slice(at + 2));
        } else if (inner === "`") {
          nested.push(source.slice(at + 1));
        }
        word += inner;
      }
      if (!closed) unclosed = true;
    } else if (char === "#" && !started) {
      while (at + 1 < source.length && source[at + 1] !== "\n") at += 1;
    } else if (char === ">" && next === ">") {
      // Append redirection (`>> file`): consumes both `>` characters so it is
      // never misparsed as a clobber redirection.
      word += ">>";
      started = true;
      at += 1;
    } else if (char === ">" && next !== "&") {
      // Unquoted output clobber redirection (`> file`, `1> file`, `>| file`).
      // Ignore stderr redirections (`2>`) and harmless sinks (`/dev/null`, `NUL`).
      const prevFd = started ? word : "";
      const isStderrOnly = prevFd === "2";
      const hasPipeOverride = next === "|";
      if (!isStderrOnly) {
        const rawTarget = readRedirectTarget(
          source,
          at + (hasPipeOverride ? 2 : 1),
        );
        if (!isSafeRedirectTarget(rawTarget)) {
          pendingTargets.push(rawTarget);
        }
      }
      word += hasPipeOverride ? ">|" : ">";
      started = true;
      if (hasPipeOverride) at += 1;
      endWord();
      expectRedirectTarget = true;
    } else if (char === "$" && next === "{") {
      word += char + next;
      started = true;
      at += 1;
    } else if (char === "{" && !started && next !== "}") {
      endCommand();
    } else if (char === "}" && !started) {
      endCommand();
    } else if (/[;&|\n()`]/u.test(char)) {
      endCommand();
    } else if (/\s/u.test(char)) {
      endWord();
    } else {
      word += char;
      started = true;
    }
  }
  endCommand();
  return { commands, nested, redirects, unclosed };
}

/**
 * Checks whether an existing file is tracked by Git with zero staged or
 * unstaged modifications (so overwriting it is cleanly reversible via Git).
 * Fails closed (`false`) if outside a Git repo, untracked, ignored, or dirty.
 */
function isCleanGitTrackedFile(filePath: string): boolean {
  try {
    if (!existsSync(filePath) || !statSync(filePath).isFile()) {
      return false;
    }
    const realDir = realpathSync(dirname(filePath));
    const fileName = basename(filePath);
    execFileSync(
      "git",
      ["-C", realDir, "ls-files", "--error-unmatch", "--", fileName],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 1_500,
      },
    );
    const statusOut = execFileSync(
      "git",
      ["-C", realDir, "status", "--porcelain=v1", "--", fileName],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 1_500,
      },
    );
    return statusOut.trim() === "";
  } catch {
    return false;
  }
}

function expandHomePath(target: string): string {
  if (target === "~") return homedir();
  if (target.startsWith("~/") || target.startsWith("~\\")) {
    return resolve(homedir(), target.slice(2));
  }
  return target;
}

function targetOverwriteDeletesData(
  target: string,
  cwd: string | undefined,
  askWhenCwdUnknown: boolean,
): boolean {
  if (isSafeRedirectTarget(target)) return false;
  // Dynamic shell targets (`$FILE`, globs, command substitutions) cannot be
  // verified as new or clean Git-tracked files, so ask conservatively.
  if (/[`$*?[\]]/u.test(target)) return true;

  const expanded = expandHomePath(target);
  const validCwd = cwd && isAbsolute(cwd) && existsSync(cwd) ? cwd : undefined;
  const resolvedPath = isAbsolute(expanded)
    ? expanded
    : validCwd
      ? resolve(validCwd, expanded)
      : undefined;

  if (resolvedPath !== undefined) {
    if (!existsSync(resolvedPath)) {
      return false;
    }
    return !isCleanGitTrackedFile(resolvedPath);
  }

  return askWhenCwdUnknown;
}

function redirectDeletesData(
  redirect: ShellOutputRedirectV1,
  cwd: string | undefined,
): boolean {
  // Without a known workspace cwd, bare truncations (`> notes.md`, `: > notes.md`)
  // always default conservatively to asking; everyday commands writing stdout
  // (`npm test > out.log 2>&1`, `cat > src/new.ts`) do not interrupt Bypass.
  return targetOverwriteDeletesData(
    redirect.target,
    cwd,
    redirect.bareTruncate,
  );
}

/**
 * Checks whether `tee` overwrites an existing untracked or dirty Git file
 * (or targets a relative path with unknown `cwd`). Append mode (`-a` /
 * `--append`) and harmless sinks (`/dev/null`, stdout) never discard data.
 */
function teeOverwritesData(
  rest: readonly string[],
  cwd: string | undefined,
): boolean {
  let append = false;
  let afterDashDash = false;
  const targets: string[] = [];
  for (let i = 0; i < rest.length; i += 1) {
    const word = rest[i]!;
    // Skip standalone shell redirection operators and their target tokens
    // (e.g. `tee notes.md < /dev/null`, `tee notes.md 2> err.log`).
    if (/^(?:\d*<<?<?|\d*<>|\d*>>?|\d*>\|?|&>>?)$/u.test(word)) {
      i += 1;
      continue;
    }
    // Skip redirection tokens attached directly to their target (`</dev/null`, `2>&1`).
    if (/^(?:\d*[<>]|&>)/u.test(word)) {
      continue;
    }
    if (!afterDashDash && word === "--") {
      afterDashDash = true;
      continue;
    }
    if (!afterDashDash && word === "-") {
      continue;
    }
    if (!afterDashDash && word.startsWith("--")) {
      if (word === "--append") append = true;
      continue;
    }
    if (!afterDashDash && word.startsWith("-") && word.length > 1) {
      if (/^-[a-zA-Z]*a[a-zA-Z]*$/u.test(word)) append = true;
      continue;
    }
    targets.push(word);
  }
  if (append || targets.length === 0) return false;
  return targets.some((target) =>
    targetOverwriteDeletesData(target, cwd, true),
  );
}

const DOCKER_GLOBAL_VALUE_FLAGS = new Set([
  "-H",
  "--host",
  "-c",
  "--context",
  "--config",
  "-l",
  "--log-level",
  "--tlscacert",
  "--tlscert",
  "--tlskey",
]);

const COMPOSE_VALUE_FLAGS = new Set([
  "-f",
  "--file",
  "-p",
  "--project-name",
  "--profile",
  "--env-file",
  "--project-directory",
  "-H",
  "--host",
  "-c",
  "--context",
  "--ansi",
  "--progress",
]);

function skipCliFlags(
  args: readonly string[],
  valueFlags: ReadonlySet<string>,
): readonly string[] {
  let at = 0;
  while (at < args.length) {
    const word = args[at]!;
    if (word === "--") {
      at += 1;
      break;
    }
    if (!word.startsWith("-")) break;
    if (word.includes("=")) {
      at += 1;
      continue;
    }
    if (valueFlags.has(word) && at + 1 < args.length) {
      at += 2;
      continue;
    }
    at += 1;
  }
  return args.slice(at);
}

function composeSubcommandDeletes(args: readonly string[]): boolean {
  const remaining = skipCliFlags(args, COMPOSE_VALUE_FLAGS);
  const sub = remaining[0]?.toLowerCase();
  return sub === "down" || sub === "rm";
}

function containerCliDeletes(
  program: string,
  rest: readonly string[],
  source: string,
  depth: number,
  effort: EffortV1,
  cwd: string | undefined,
): boolean {
  if (program === "docker-compose" || program === "podman-compose") {
    return composeSubcommandDeletes(rest);
  }
  const remaining = skipCliFlags(rest, DOCKER_GLOBAL_VALUE_FLAGS);
  const sub = remaining[0]?.toLowerCase();
  const subRest = remaining.slice(1);
  if (!sub) return false;
  if (sub === "rm" || sub === "rmi") return true;
  if (sub === "compose") return composeSubcommandDeletes(subRest);
  if (sub === "volume") {
    const action = subRest[0]?.toLowerCase();
    return action === "rm" || action === "remove" || action === "prune";
  }
  if (
    sub === "system" ||
    sub === "image" ||
    sub === "container" ||
    sub === "network" ||
    sub === "builder" ||
    sub === "buildx"
  ) {
    const action = subRest[0]?.toLowerCase();
    if (subRest.some((word) => word.toLowerCase() === "prune")) return true;
    if (sub !== "system" && (action === "rm" || action === "remove")) {
      return true;
    }
    return false;
  }
  if (sub === "exec") {
    return subRest.some((_, at) =>
      commandDeletes(subRest.slice(at), source, depth + 1, effort, cwd, true),
    );
  }
  return false;
}

/** "/usr/bin/rm", "C:\\tools\\RM.EXE", and "prisma@5" all normalize cleanly. */
function programOf(word: string): string {
  const leaf = (word.split(/[/\\]/u).at(-1) ?? "")
    .replace(/\.(?:exe|cmd|bat)$/iu, "")
    .toLowerCase();
  const atIdx = leaf.indexOf("@", 1);
  return atIdx > 0 ? leaf.slice(0, atIdx) : leaf;
}

const RUNNER_VALUE_FLAGS = new Set([
  "-c",
  "--call",
  "-p",
  "--package",
  "--shell",
  "--cache",
  "--prefix",
  "--userconfig",
  "-w",
  "--workspace",
  "--cwd",
  "-C",
  "--dir",
  "-F",
  "--filter",
  "--node-options",
]);

function skipPackageRunnerFlags(args: readonly string[]): {
  readonly callScripts: readonly string[];
  readonly remaining: readonly string[];
} {
  const callScripts: string[] = [];
  let at = 0;
  while (at < args.length) {
    const word = args[at]!;
    if (word === "--") {
      at += 1;
      break;
    }
    if (!word.startsWith("-")) break;
    if (word.startsWith("--call=")) {
      callScripts.push(word.slice("--call=".length));
      at += 1;
      continue;
    }
    if ((word === "-c" || word === "--call") && at + 1 < args.length) {
      callScripts.push(args[at + 1]!);
      at += 2;
      continue;
    }
    if (word.includes("=")) {
      at += 1;
      continue;
    }
    if (RUNNER_VALUE_FLAGS.has(word) && at + 1 < args.length) {
      at += 2;
      continue;
    }
    at += 1;
  }
  return { callScripts, remaining: args.slice(at) };
}

/**
 * Unwraps package-runner invocations (`npx`, `pnpx`, `bunx`, `pnpm dlx`,
 * `pnpm exec`, `yarn dlx`, `yarn exec`, `npm exec`, `npm x`, `bun x`,
 * `corepack pnpm ...`) including runner flags like `-y` / `--yes` / `-p pkg`.
 */
function unwrapPackageRunner(
  program: string,
  rest: readonly string[],
): {
  readonly callScripts: readonly string[];
  readonly unwrapped?: readonly string[];
} {
  if (program === "corepack") {
    const { callScripts, remaining } = skipPackageRunnerFlags(rest);
    if (remaining.length > 0 && PACKAGE_RUNNERS.has(programOf(remaining[0]!))) {
      return { callScripts, unwrapped: remaining };
    }
    return { callScripts };
  }
  if (program === "npx" || program === "pnpx" || program === "bunx") {
    const { callScripts, remaining } = skipPackageRunnerFlags(rest);
    return {
      callScripts,
      ...(remaining.length > 0 ? { unwrapped: remaining } : {}),
    };
  }
  if (
    program === "pnpm" ||
    program === "npm" ||
    program === "yarn" ||
    program === "yarnpkg" ||
    program === "bun"
  ) {
    const { callScripts: preScripts, remaining: afterGlobal } =
      skipPackageRunnerFlags(rest);
    const subcommand = afterGlobal[0]?.toLowerCase();
    if (subcommand === "dlx" || subcommand === "exec" || subcommand === "x") {
      const { callScripts: postScripts, remaining } = skipPackageRunnerFlags(
        afterGlobal.slice(1),
      );
      return {
        callScripts: [...preScripts, ...postScripts],
        ...(remaining.length > 0 ? { unwrapped: remaining } : {}),
      };
    }
    return { callScripts: preScripts };
  }
  return { callScripts: [] };
}

function perlCommandDeletes(rest: readonly string[]): boolean {
  let expectsCodeArg = false;
  let hasInlineCode = false;
  for (const word of rest) {
    if (expectsCodeArg) {
      if (/\b(?:unlink|rmdir)\b/u.test(word)) return true;
      expectsCodeArg = false;
      continue;
    }
    if (word === "--") break;
    if (/^-[a-zA-Z]*[eE]$/u.test(word)) {
      hasInlineCode = true;
      expectsCodeArg = true;
      continue;
    }
    if (/^-[a-zA-Z]*[eE].+$/u.test(word)) {
      hasInlineCode = true;
      if (/\b(?:unlink|rmdir)\b/u.test(word.slice(2))) return true;
      continue;
    }
  }
  if (
    !hasInlineCode &&
    rest.some((word) => /\b(?:unlink|rmdir)\b/u.test(word))
  ) {
    // e.g. heredoc / stdin script passed alongside perl without -e
    return rest.every((w) => w.startsWith("-") || w === "");
  }
  return false;
}

function gitDiscards(words: readonly string[]): boolean {
  let at = 1;
  while (at < words.length && words[at]!.startsWith("-")) {
    at += /^(?:-C|-c|--git-dir|--work-tree|--namespace)$/u.test(words[at]!)
      ? 2
      : 1;
  }
  const action = words[at];
  const rest = words.slice(at + 1);
  const has = (short: string, long: string) =>
    rest.some(
      (word) =>
        word === long ||
        (/^-[a-z]+$/iu.test(word) && word.slice(1).includes(short)),
    );
  switch (action) {
    case "clean":
      return has("f", "--force") && !has("n", "--dry-run");
    case "reset":
      return rest.includes("--hard");
    case "rm":
      return !rest.includes("--cached") && !has("n", "--dry-run");
    case "restore":
      return !has("S", "--staged") || has("W", "--worktree");
    case "checkout":
      return rest.includes("--") || rest.includes(".") || has("f", "--force");
    case "switch":
      return has("f", "--force") || rest.includes("--discard-changes");
    case "stash":
      return rest[0] === "drop" || rest[0] === "clear";
    case "branch":
      return has("D", "-D") || (has("d", "--delete") && has("f", "--force"));
    case "tag":
      return has("d", "--delete");
    case "push":
      return (
        has("f", "--force") ||
        rest.some(
          (word) =>
            word === "--force-with-lease" ||
            word.startsWith("--force-with-lease=") ||
            word === "--force-if-includes" ||
            word === "--delete" ||
            word === "-d" ||
            (word.startsWith(":") && word.length > 1) ||
            (word.startsWith("+") && word.includes(":")),
        )
      );
    case "reflog":
      return rest[0] === "expire" || rest[0] === "delete";
    case "worktree":
      return rest[0] === "remove" && has("f", "--force");
    default:
      return false;
  }
}

function commandDeletes(
  given: readonly string[],
  source: string,
  depth: number,
  effort: EffortV1,
  cwd: string | undefined,
  inWrapper = false,
): boolean {
  let words = given;
  while (words.length > 0) {
    const head = words[0]!;
    if (/^(?:\d*<<?<?|\d*<>|\d*>>?|\d*>\|?|&>>?)$/u.test(head)) {
      words = words.slice(2);
      continue;
    }
    if (KEYWORDS.has(head) || /^[A-Za-z_]\w*=|^(?:\d*[<>]|&>)/u.test(head)) {
      words = words.slice(1);
      continue;
    }
    break;
  }
  const first = words[0];
  if (first === undefined) return false;
  const line = words.join(" ");
  effort.left -= line.length + words.length;
  if (depth > MAX_DEPTH || effort.left < 0) return true;
  const program = programOf(first);
  const rest = words.slice(1);
  const names = rest.map(programOf);

  if (DELETERS.has(program) || program.startsWith("mkfs")) return true;
  if (
    !TEXT_ONLY.has(program) &&
    (rest.some((word) => SQL_DELETE_RE.test(word)) || SQL_DELETE_RE.test(line))
  ) {
    return true;
  }
  if (INTERPRETER_RE.test(program)) {
    effort.left -= source.length;
    if (CODE_DELETE_RE.test(source)) return true;
    if (program === "perl" && perlCommandDeletes(rest)) return true;
  }
  if (SHELLS.has(program)) {
    const inside = rest.filter((word) => !/^(?:-|\/[a-z]$)/iu.test(word));
    return (
      textDeletes(inside.join(" "), depth + 1, effort, cwd) ||
      inside.some((word) => textDeletes(word, depth + 1, effort, cwd))
    );
  }
  if (WRAPPERS.has(program)) {
    // The outer wrapper is already trying every word from here on.
    if (inWrapper) return false;
    // Which word starts the command depends on each wrapper's own options, so
    // each is tried, up to a program that only handles text.
    const text = names.findIndex(
      (name) => TEXT_ONLY.has(name) && name !== "git",
    );
    return (text < 0 ? rest : rest.slice(0, text)).some(
      (word, at) =>
        commandDeletes(rest.slice(at), source, depth + 1, effort, cwd, true) ||
        (/\s/u.test(word) && textDeletes(word, depth + 1, effort, cwd)),
    );
  }
  switch (program) {
    case "git":
      return gitDiscards(words);
    case "gh":
      return (
        rest.includes("delete") ||
        (rest[0] === "repo" && rest[1] === "delete") ||
        (rest[0] === "release" && rest[1] === "delete")
      );
    case "terraform":
    case "tofu":
      return rest[0] === "destroy" || rest.includes("-destroy");
    case "aws":
      return (
        (rest[0] === "s3" && (rest[1] === "rm" || rest[1] === "rb")) ||
        rest.some((word) =>
          /^(?:delete|destroy|purge|terminate|remove)-/iu.test(word),
        )
      );
    case "gcloud":
    case "az":
      return rest.some((word) =>
        /^(?:delete|destroy|purge|rm|remove)$/iu.test(word),
      );
    case "kubectl":
    case "oc":
      return rest.includes("delete");
    case "helm":
      return rest[0] === "uninstall" || rest[0] === "delete";
    case "heroku":
      return rest.some((word) =>
        /^(?:apps:destroy|destroy|pg:reset|pg:destroy)$/iu.test(word),
      );
    case "fly":
    case "flyctl":
      return rest.some((word) => /^(?:destroy|delete|unset)$/iu.test(word));
    case "vercel":
      return (
        rest[0] === "rm" ||
        rest[0] === "remove" ||
        (rest[0] === "env" && rest[1] === "rm") ||
        (rest[0] === "projects" && rest[1] === "rm")
      );
    case "netlify":
      return rest.some((word) =>
        /^(?:sites:delete|env:unset|delete)$/iu.test(word),
      );
    case "supabase":
      return (
        (rest[0] === "db" && rest[1] === "reset") ||
        rest.includes("delete") ||
        rest.includes("destroy")
      );
    case "prisma":
      return (
        (rest[0] === "migrate" && rest[1] === "reset") ||
        rest.includes("--force-reset")
      );
    case "wrangler":
    case "cf":
      return rest.includes("delete");
    case "redis-cli":
      return rest.some((word) =>
        /^(?:flushall|flushdb|del|unlink)$/iu.test(word),
      );
    case "mongosh":
    case "mongo":
      return MONGO_DELETE_RE.test(line);
    case "find":
    case "gfind":
    case "fd":
      return (
        rest.includes("-delete") ||
        rest.some(
          (word, at) =>
            /^(?:-exec|-execdir|-ok|-okdir|-x|-X|--exec|--exec-batch)$/u.test(
              word,
            ) &&
            commandDeletes(rest.slice(at + 1), source, depth + 1, effort, cwd),
        )
      );
    case "which":
      return names.some((name) => DELETERS.has(name));
    case "rsync":
      return rest.some((word) => word.startsWith("--delete"));
    case "dd":
      return (
        rest.some((word) => word.startsWith("of=/dev/")) ||
        (rest.includes("if=/dev/null") &&
          rest.some(
            (word) =>
              word.startsWith("of=") && !isSafeRedirectTarget(word.slice(3)),
          ))
      );
    case "diskutil":
      return names.some((name) => /^(?:erase|delete|zero)/u.test(name));
    case "cp": {
      const operands: string[] = [];
      let afterDashDash = false;
      for (const word of rest) {
        if (!afterDashDash && word === "--") {
          afterDashDash = true;
          continue;
        }
        if (!afterDashDash && word.startsWith("-")) continue;
        operands.push(word);
      }
      return (
        operands.length >= 2 &&
        operands.slice(0, -1).some((src) => src === "/dev/null") &&
        !isSafeRedirectTarget(operands.at(-1) ?? "")
      );
    }
    case "mv":
      return rest.some((word) => /^\/dev\/null$|\.Trash(?:\/|$)/u.test(word));
    case "tee":
      return teeOverwritesData(rest, cwd);
    case "docker":
    case "podman":
    case "docker-compose":
    case "podman-compose":
      return containerCliDeletes(program, rest, source, depth, effort, cwd);
    default: {
      if (!PACKAGE_RUNNERS.has(program)) return false;
      if (
        rest[0] === "unpublish" ||
        names.some((name) => /^(?:rimraf|del-cli|trash-cli)$/u.test(name))
      ) {
        return true;
      }
      const { callScripts, unwrapped } = unwrapPackageRunner(program, rest);
      if (
        callScripts.some((script) =>
          textDeletes(script, depth + 1, effort, cwd),
        )
      ) {
        return true;
      }
      if (unwrapped && unwrapped.length > 0) {
        return commandDeletes(unwrapped, source, depth + 1, effort, cwd);
      }
      return false;
    }
  }
}

function commandSpendsMoney(given: readonly string[], depth = 0): boolean {
  if (depth > MAX_DEPTH) return false;
  let words = given;
  while (words.length > 0) {
    const head = words[0]!;
    if (/^(?:\d*<<?<?|\d*<>|\d*>>?|\d*>\|?|&>>?)$/u.test(head)) {
      words = words.slice(2);
      continue;
    }
    if (KEYWORDS.has(head) || /^[A-Za-z_]\w*=|^(?:\d*[<>]|&>)/u.test(head)) {
      words = words.slice(1);
      continue;
    }
    break;
  }
  const first = words[0];
  if (!first) return false;
  const program = programOf(first);
  const rawRest = words.slice(1);
  if (PACKAGE_RUNNERS.has(program)) {
    const { callScripts, unwrapped } = unwrapPackageRunner(program, rawRest);
    if (callScripts.some((script) => shellCommandSpendsMoney(script))) {
      return true;
    }
    if (unwrapped && unwrapped.length > 0) {
      return commandSpendsMoney(unwrapped, depth + 1);
    }
  }
  const rest = rawRest.map((w) => w.toLowerCase());
  if (program === "stripe") {
    const resource = rest[0] ?? "";
    const action = rest[1] ?? "";
    if (
      /^(?:refunds|payouts|charges|transfers|payment_intents|invoices|subscriptions|checkout)$/u.test(
        resource,
      ) &&
      /^(?:create|confirm|pay|capture|finalize|send|delete)$/u.test(action)
    ) {
      return true;
    }
  }
  return false;
}

function textDeletes(
  command: string,
  depth: number,
  effort: EffortV1,
  cwd: string | undefined,
): boolean {
  effort.left -= command.length;
  if (depth > MAX_DEPTH || effort.left < 0) return true;
  if (DOTNET_DELETE_RE.test(command)) return true;
  const { commands, nested, redirects, unclosed } = parse(command);
  if (redirects.some((redirect) => redirectDeletesData(redirect, cwd))) {
    return true;
  }
  // Quotes that never close can hide the rest, so any mention is enough.
  if (
    unclosed &&
    /\b(?:rm|rmdir|unlink|shred|del|erase|rd|remove-item)\b/iu.test(command)
  ) {
    return true;
  }
  return (
    commands.some((words) =>
      commandDeletes(words, command, depth, effort, cwd),
    ) ||
    nested.some((inner) => {
      const end = inner.search(/[)`]/u);
      return textDeletes(
        end < 0 ? inner : inner.slice(0, end),
        depth + 1,
        effort,
        cwd,
      );
    })
  );
}

export function shellCommandDeletes(
  command: string,
  options?: ShellDeleteCheckOptionsV1,
): boolean {
  return textDeletes(command, 0, { left: MAX_WORK }, options?.cwd);
}

export function shellCommandSpendsMoney(command: string): boolean {
  const { commands, nested } = parse(command);
  if (commands.some((words) => commandSpendsMoney(words))) return true;
  return nested.some((inner) => {
    const end = inner.search(/[)`]/u);
    return shellCommandSpendsMoney(end < 0 ? inner : inner.slice(0, end));
  });
}
