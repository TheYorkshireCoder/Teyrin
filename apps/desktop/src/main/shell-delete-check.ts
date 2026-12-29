/*
 * Whether a shell command deletes or discards data, so that it is always
 * approved individually. The command is split into the parts a shell would run
 * and each part is judged by what it starts, so "for f in *; do rm $f; done"
 * is caught and a search for "rm -rf" is not.
 *
 * This reads commands; it does not run them. What a script file, a variable
 * or encoded text would do can't be seen from here.
 */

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
  "npm",
  "npx",
  "yarn",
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
  /\b(?:rm|rmSync|rmdir|rmdirSync|unlink|unlinkSync|rmtree|removedirs|rm_rf|rm_r|rimraf|send2trash)\s*\(|\bos\.remove\s*\(|\bFileUtils\.rm|\b(?:File|Dir)\.delete\b|\bunlink\s+["'$]|["'`](?:rm|rmdir|unlink)(?:["'`]\s*,|\s+-)|\bto delete\b/u;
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

interface ParsedV1 {
  readonly commands: readonly (readonly string[])[];
  /** Commands inside "$(…)" or backticks within double quotes. */
  readonly nested: readonly string[];
  readonly truncatesFile: boolean;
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

function parse(source: string): ParsedV1 {
  const commands: string[][] = [];
  const nested: string[] = [];
  let words: string[] = [];
  let word = "";
  let started = false;
  let unclosed = false;
  let truncatesFile = false;
  const endWord = () => {
    if (started) words.push(word);
    word = "";
    started = false;
  };
  const endCommand = () => {
    endWord();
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
    } else if (char === ">" && next !== ">" && next !== "&") {
      // Unquoted output clobber redirection (`> file`, `1> file`, `>| file`).
      // Ignore stderr redirections (`2>`) and harmless sinks (`/dev/null`, `NUL`).
      const prevFd = started ? word : "";
      const isStderrOnly = prevFd === "2";
      if (!isStderrOnly) {
        let scan = at + (next === "|" ? 2 : 1);
        while (scan < source.length && /[ \t]/u.test(source[scan]!)) scan += 1;
        const targetStart = scan;
        while (scan < source.length && !/[\s;&|\n()`<>]/u.test(source[scan]!)) {
          scan += 1;
        }
        const rawTarget = source
          .slice(targetStart, scan)
          .replace(/^['"]|['"]$/gu, "");
        if (!isSafeRedirectTarget(rawTarget)) {
          truncatesFile = true;
        }
      }
      word += char;
      started = true;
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
  return { commands, nested, truncatesFile, unclosed };
}

/** "/usr/bin/rm" and "C:\\tools\\RM.EXE" are both "rm". */
function programOf(word: string): string {
  return (word.split(/[/\\]/u).at(-1) ?? "")
    .replace(/\.(?:exe|cmd|bat)$/iu, "")
    .toLowerCase();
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
  inWrapper = false,
): boolean {
  let words = given;
  while (
    words.length > 0 &&
    (KEYWORDS.has(words[0]!) || /^[A-Za-z_]\w*=|^[<>]/u.test(words[0]!))
  ) {
    words = words.slice(1);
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
  }
  if (SHELLS.has(program)) {
    const inside = rest.filter((word) => !/^(?:-|\/[a-z]$)/iu.test(word));
    return (
      textDeletes(inside.join(" "), depth + 1, effort) ||
      inside.some((word) => textDeletes(word, depth + 1, effort))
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
        commandDeletes(rest.slice(at), source, depth + 1, effort, true) ||
        (/\s/u.test(word) && textDeletes(word, depth + 1, effort)),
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
            ) && commandDeletes(rest.slice(at + 1), source, depth + 1, effort),
        )
      );
    case "which":
      return names.some((name) => DELETERS.has(name));
    case "rsync":
      return rest.some((word) => word.startsWith("--delete"));
    case "dd":
      return rest.some((word) => word.startsWith("of=/dev/"));
    case "diskutil":
      return names.some((name) => /^(?:erase|delete|zero)/u.test(name));
    case "mv":
      return rest.some((word) => /^\/dev\/null$|\.Trash(?:\/|$)/u.test(word));
    case "docker":
    case "podman":
      return (
        rest[0] === "rm" ||
        rest[0] === "rmi" ||
        (rest[0] === "compose" &&
          rest.includes("down") &&
          (rest.includes("-v") || rest.includes("--volumes"))) ||
        (rest.includes("volume") && /\b(?:rm|prune)\b/u.test(rest.join(" "))) ||
        ((rest[0] === "system" ||
          rest[0] === "image" ||
          rest[0] === "container") &&
          rest[1] === "prune") ||
        (rest[0] === "exec" &&
          rest.some((_, at) =>
            commandDeletes(rest.slice(at), source, depth + 1, effort, true),
          ))
      );
    case "docker-compose":
      return (
        rest.includes("down") &&
        (rest.includes("-v") || rest.includes("--volumes"))
      );
    default:
      return (
        PACKAGE_RUNNERS.has(program) &&
        (rest[0] === "unpublish" ||
          names.some((name) => /^(?:rimraf|del-cli|trash-cli)$/u.test(name)) ||
          (/^(?:exec|dlx|x)$/u.test(rest[0] ?? "") &&
            commandDeletes(rest.slice(1), source, depth + 1, effort)))
      );
  }
}

function commandSpendsMoney(given: readonly string[]): boolean {
  let words = given;
  while (
    words.length > 0 &&
    (KEYWORDS.has(words[0]!) || /^[A-Za-z_]\w*=|^[<>]/u.test(words[0]!))
  ) {
    words = words.slice(1);
  }
  const first = words[0];
  if (!first) return false;
  const program = programOf(first);
  const rest = words.slice(1).map((w) => w.toLowerCase());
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
): boolean {
  effort.left -= command.length;
  if (depth > MAX_DEPTH || effort.left < 0) return true;
  if (DOTNET_DELETE_RE.test(command)) return true;
  const { commands, nested, truncatesFile, unclosed } = parse(command);
  if (truncatesFile) return true;
  // Quotes that never close can hide the rest, so any mention is enough.
  if (
    unclosed &&
    /\b(?:rm|rmdir|unlink|shred|del|erase|rd|remove-item)\b/iu.test(command)
  ) {
    return true;
  }
  return (
    commands.some((words) => commandDeletes(words, command, depth, effort)) ||
    nested.some((inner) => {
      const end = inner.search(/[)`]/u);
      return textDeletes(
        end < 0 ? inner : inner.slice(0, end),
        depth + 1,
        effort,
      );
    })
  );
}

export function shellCommandDeletes(command: string): boolean {
  return textDeletes(command, 0, { left: MAX_WORK });
}

export function shellCommandSpendsMoney(command: string): boolean {
  const { commands, nested } = parse(command);
  if (commands.some((words) => commandSpendsMoney(words))) return true;
  return nested.some((inner) => {
    const end = inner.search(/[)`]/u);
    return shellCommandSpendsMoney(end < 0 ? inner : inner.slice(0, end));
  });
}
