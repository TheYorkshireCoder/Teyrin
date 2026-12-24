import { lstat, readFile, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";

/*
 * Finds a project folder on the owner's computer by name, so a chat can go
 * from "review alphalab" to the right folder without the owner browsing for
 * it. Only folder names under the usual development folders are read (plus
 * each match's .git/config for its remote); nothing is opened or granted
 * here: opening a match needs the owner's approval (code.open_local_folder).
 */

export interface LocalRepositoryMatchV1 {
  readonly path: string;
  readonly name: string;
  readonly isGit: boolean;
  /** The origin remote, with any credentials removed. */
  readonly remoteUrl?: string;
  /** 3 exact name, 2 the remote's repository name, 1 partial. */
  readonly score: number;
  readonly modifiedAt?: string;
}

export interface FindLocalRepositoriesOptionsV1 {
  readonly home?: string;
  /** Folders to search, relative to home; defaults to DEFAULT_SEARCH_ROOTS. */
  readonly roots?: readonly string[];
  readonly maxDepth?: number;
  readonly maxDirectories?: number;
  readonly limit?: number;
}

export const DEFAULT_SEARCH_ROOTS: readonly string[] = [
  "Developer",
  "Projects",
  "projects",
  "Code",
  "code",
  "src",
  "dev",
  "repos",
  "Repos",
  "git",
  "GitHub",
  "github",
  "workspace",
  "Workspace",
  "Documents/GitHub",
  "Documents/Projects",
  "Documents/Code",
  "Desktop",
  "",
];

const SKIPPED = new Set([
  "node_modules",
  "Library",
  "Applications",
  "Pictures",
  "Music",
  "Movies",
  "dist",
  "build",
  "target",
  "vendor",
  "Pods",
  "DerivedData",
  "venv",
]);

export function normaliseProjectName(value: string): string {
  return value
    .toLowerCase()
    .replace(/\.git$/u, "")
    .replace(/[^a-z0-9]+/gu, "");
}

/** Strips credentials and query strings from a remote URL so tokens never reach a model. */
export function redactRemoteUrl(url: string): string {
  return url
    .trim()
    .replace(/^([a-z][a-z0-9+.-]*:\/\/)[^@/\s]+@/iu, "$1")
    .replace(/\?[^\s#]*/u, "");
}

export function parseOriginUrl(gitConfig: string): string | undefined {
  const section = /\[remote\s+"origin"\]([^[]*)/u.exec(gitConfig);
  const url = section?.[1] ? /^\s*url\s*=\s*(.+)$/mu.exec(section[1]) : null;
  return url?.[1] ? redactRemoteUrl(url[1]) : undefined;
}

function remoteRepoName(url: string | undefined): string | undefined {
  if (!url) return undefined;
  const match = /([^/:]+?)(?:\.git)?\/?$/u.exec(url);
  return match?.[1];
}

async function inspect(
  path: string,
  wanted: string,
): Promise<LocalRepositoryMatchV1 | undefined> {
  const name = basename(path);
  const normalName = normaliseProjectName(name);
  let isGit = false;
  let remoteUrl: string | undefined;
  try {
    const gitPath = join(path, ".git");
    const git = await lstat(gitPath);
    if (!git.isSymbolicLink()) {
      isGit = true;
      if (git.isDirectory()) {
        const configPath = join(gitPath, "config");
        const configStat = await lstat(configPath);
        if (configStat.isFile() && !configStat.isSymbolicLink()) {
          remoteUrl = parseOriginUrl(await readFile(configPath, "utf8"));
        }
      }
    }
  } catch {
    // Not a git repository.
  }
  const remoteName = remoteRepoName(remoteUrl);
  const score =
    normalName === wanted
      ? 3
      : remoteName && normaliseProjectName(remoteName) === wanted
        ? 2
        : wanted.length >= 3 && normalName.includes(wanted)
          ? 1
          : 0;
  if (score === 0) return undefined;
  let modifiedAt: string | undefined;
  try {
    modifiedAt = (await stat(path)).mtime.toISOString();
  } catch {
    modifiedAt = undefined;
  }
  return {
    isGit,
    name,
    path,
    score,
    ...(remoteUrl ? { remoteUrl } : {}),
    ...(modifiedAt ? { modifiedAt } : {}),
  };
}

/** Breadth-first search of the development folders for a project by name. */
export async function findLocalRepositories(
  query: string,
  options: FindLocalRepositoriesOptionsV1 = {},
): Promise<readonly LocalRepositoryMatchV1[]> {
  const wanted = normaliseProjectName(query);
  if (!wanted) return [];
  const home = resolve(options.home ?? homedir());
  const maxDepth = options.maxDepth ?? 3;
  const maxDirectories = options.maxDirectories ?? 4_000;
  const seen = new Set<string>();
  const matches = new Map<string, LocalRepositoryMatchV1>();
  let visited = 0;

  const searchedRoots = new Set<string>();
  for (const root of options.roots ?? DEFAULT_SEARCH_ROOTS) {
    // "Code" and "code" are one folder on a case-insensitive disk.
    let start: string;
    try {
      start = await realpath(resolve(home, root));
    } catch {
      continue;
    }
    if (searchedRoots.has(start)) continue;
    searchedRoots.add(start);
    // The home folder itself is only searched one level deep.
    const rootDepth = root === "" ? 1 : maxDepth;
    const queue: { path: string; depth: number }[] = [
      { path: start, depth: 0 },
    ];
    while (queue.length > 0 && visited < maxDirectories) {
      const { path, depth } = queue.shift()!;
      if (seen.has(path)) continue;
      seen.add(path);
      visited += 1;
      let entries;
      try {
        entries = await readdir(path, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        // Symbolic links are not followed, so the search stays in place.
        if (!entry.isDirectory()) continue;
        if (entry.name.startsWith(".") || SKIPPED.has(entry.name)) continue;
        const child = join(path, entry.name);
        if (!matches.has(child)) {
          const match = await inspect(child, wanted);
          if (match) matches.set(child, match);
        }
        if (depth + 1 < rootDepth) {
          // Inside a git repository only its top level matters.
          const isRepo = await lstat(join(child, ".git")).then(
            (info) => !info.isSymbolicLink(),
            () => false,
          );
          if (!isRepo) queue.push({ path: child, depth: depth + 1 });
        }
      }
    }
  }

  return [...matches.values()]
    .sort(
      (a, b) =>
        b.score - a.score ||
        Number(b.isGit) - Number(a.isGit) ||
        (b.modifiedAt ?? "").localeCompare(a.modifiedAt ?? ""),
    )
    .slice(0, options.limit ?? 8);
}

/**
 * Whether a folder may be offered for opening in a chat: an existing
 * directory inside the home folder, not the home folder itself, not inside
 * ~/Library or a hidden folder. Returns the real path or a reason.
 */
export async function checkOpenableFolder(
  candidate: string,
  home: string = homedir(),
): Promise<{ readonly path: string } | { readonly reason: string }> {
  if (!isAbsolute(candidate)) return { reason: "Give the full folder path." };
  let real: string;
  let realHome: string;
  try {
    real = await realpath(candidate);
    realHome = await realpath(home);
  } catch {
    return { reason: "That folder does not exist." };
  }
  try {
    if (!(await stat(real)).isDirectory())
      return { reason: "That is a file, not a folder." };
  } catch {
    return { reason: "That folder cannot be read." };
  }
  const inside = relative(realHome, real);
  if (!inside || inside.startsWith("..") || isAbsolute(inside))
    return {
      reason:
        "Only folders inside your home folder (not the home folder itself) can be opened from chat.",
    };
  const parts = inside.split(sep);
  if (
    parts[0]?.toLowerCase() === "library" ||
    parts.some((part) => part.startsWith("."))
  )
    return {
      reason: "Folders inside Library or hidden folders cannot be opened.",
    };
  return { path: real };
}

const CODEBASE_WORK_PATTERN =
  /\b(?:code ?base|codebases|repo|repos|repository|repositories|source code|project|projects|folder|app|apps|application|review|audit|refactor|bugs?|fix|implement|build|work(?:ing)? on|open|clone|branch|commit|tests?|worktree|pull request|PR|module|package|feature|deploy)\b/iu;

/**
 * Whether a folderless chat prompt may be asking about a codebase on this
 * computer ("review alphalab codebase", "work on Teyrin"), so the folder
 * finder is worth offering. Roadmap reads go to GitHub instead.
 */
const NEW_BUILD_PATTERN =
  /\b(?:build|make|create|code|write|develop|design|set up|start)\b(?:\s+\S+){0,6}?\s+(?:app|apps|application|website|web ?site|site|web ?app|game|tool|dashboard|page|landing page|extension|plugin|bot|script|api|prototype|calculator|tracker|planner|timer|portfolio|blog|shop|store|form|quiz|cli|program|software)\b/iu;

/**
 * Whether a folderless chat prompt asks for something new to be built
 * ("build me a habit tracker app", "make a website for my bakery"), so a new
 * project folder is worth offering.
 */
export function asksToBuildSomethingNew(prompt: string): boolean {
  return NEW_BUILD_PATTERN.test(prompt);
}

export function mentionsCodebaseWork(prompt: string): boolean {
  if (/\broadmap\b/iu.test(prompt)) return false;
  return CODEBASE_WORK_PATTERN.test(prompt);
}
