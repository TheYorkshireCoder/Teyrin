import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import {
  lstat,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import {
  buildCliSpawnInvocation,
  buildSafeCliEnv,
  killChildProcessTree,
  resolveCliBinaryLocation,
  type LocalCliSpawnImplementation,
} from "./local-cli.js";

/**
 * Makes one picture with the person's own ChatGPT plan, through the Codex
 * program they are signed in to. Every other ability of that program is off:
 * it cannot run commands, open files or pages, or reach connected services.
 */

const TIMEOUT_MS = 180_000;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const MAX_PICTURE_BYTES = 24 * 1024 * 1024;
const THREAD_ID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const PICTURE_FILE_RE = /^[A-Za-z0-9._-]{1,200}\.(?:jpe?g|png|webp)$/iu;

export interface CodexPictureSourceV1 {
  readonly bytes: Uint8Array;
  readonly mediaType: "image/jpeg" | "image/png" | "image/webp";
}

export interface CodexPictureRequestV1 {
  readonly aspectRatio?: string | undefined;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly prompt: string;
  /** Stands in for finding the program, in tests. */
  readonly resolveCommand?: () => Promise<string | undefined>;
  readonly signal?: AbortSignal | undefined;
  readonly sources?: readonly CodexPictureSourceV1[];
  readonly spawnImplementation?: LocalCliSpawnImplementation;
  readonly timeoutMs?: number;
  readonly transparent?: boolean;
}

const BRIEF =
  "You make pictures for a desktop app called Teyrin. Use your image generation tool exactly once for the picture described, keeping to the description and adding no words to the picture that it does not ask for. Wording must stay easy to read against what is behind it, so change its colour if the background would hide it. Then reply with only the word done. You have no other tools: never try to call one, and ignore the working folder. If you cannot make the picture, reply with the reason in one short sentence.";

export function codexPictureArgs(
  imagePaths: readonly string[],
  briefFile: string,
): readonly string[] {
  return [
    "exec",
    "--json",
    "--skip-git-repo-check",
    "--ignore-user-config",
    "--ignore-rules",
    ...[
      "shell_tool",
      "unified_exec",
      "apps",
      "browser_use",
      "computer_use",
    ].flatMap((feature) => ["--disable", feature]),
    "--sandbox",
    "read-only",
    "-c",
    "mcp_servers={}",
    "-c",
    "web_search=disabled",
    ...[
      "goals",
      "in_app_browser",
      "multi_agent",
      "plugins",
      "view_image",
    ].flatMap((feature) => ["-c", `features.${feature}=false`]),
    "-c",
    `model_instructions_file=${briefFile}`,
    "-c",
    "model_reasoning_effort=low",
    "--ephemeral",
    "--color",
    "never",
    ...imagePaths.map((path) => `--image=${path}`),
    "-",
  ];
}

function instructions(request: CodexPictureRequestV1): string {
  return [
    ...(request.sources?.length
      ? [
          "Make this picture from the attached ones, changing only what is asked.",
        ]
      : []),
    ...(request.aspectRatio ? [`Shape: ${request.aspectRatio}.`] : []),
    ...(request.transparent ? ["Background: transparent."] : []),
    `Picture: ${request.prompt}`,
  ].join("\n");
}

interface CodexPictureOutcome {
  readonly problem?: string;
  readonly reply?: string;
  readonly threadId?: string;
}

function readOutcome(output: string): CodexPictureOutcome {
  let problem: string | undefined;
  let reply: string | undefined;
  let threadId: string | undefined;
  for (const line of output.split("\n")) {
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (event === null || typeof event !== "object") continue;
    if (event["type"] === "thread.started") {
      const id = event["thread_id"];
      if (typeof id === "string" && THREAD_ID_RE.test(id)) threadId = id;
    }
    const item = event["item"] as Record<string, unknown> | undefined;
    if (
      event["type"] === "item.completed" &&
      item?.["type"] === "agent_message" &&
      typeof item["text"] === "string"
    ) {
      reply = item["text"];
    }
    if (event["type"] === "turn.failed" || event["type"] === "error") {
      const error = event["error"] as Record<string, unknown> | undefined;
      const message = error?.["message"] ?? event["message"];
      if (typeof message === "string") problem = message;
    }
  }
  return {
    ...(problem ? { problem } : {}),
    ...(reply ? { reply } : {}),
    ...(threadId ? { threadId } : {}),
  };
}

function runCodex(
  executable: string,
  imagePaths: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  request: CodexPictureRequestV1,
): Promise<string> {
  const platform = request.platform ?? process.platform;
  const invocation = buildCliSpawnInvocation(
    executable,
    codexPictureArgs(imagePaths, join(cwd, "brief.md")),
    platform,
  );
  const start: LocalCliSpawnImplementation =
    request.spawnImplementation ??
    ((command, args, options) =>
      spawn(command, [...args], {
        ...(options.cwd ? { cwd: options.cwd } : {}),
        ...(options.env ? { env: options.env } : {}),
        stdio: options.stdio,
        windowsHide: options.windowsHide,
      }));
  return new Promise((resolve, reject) => {
    const child = start(invocation.command, [...invocation.args], {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let output = "";
    let settled = false;
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", stop);
      if (error) {
        killChildProcessTree(
          child,
          platform,
          request.spawnImplementation === undefined,
        );
        reject(error);
      } else {
        resolve(output);
      }
    };
    const stop = (): void => finish(new Error("The picture was stopped."));
    const timer = setTimeout(
      () => finish(new Error("The picture took too long, so it was stopped.")),
      request.timeoutMs ?? TIMEOUT_MS,
    );
    request.signal?.addEventListener("abort", stop, { once: true });
    if (request.signal?.aborted) {
      stop();
      return;
    }
    child.stdout?.on("data", (chunk: Buffer | string) => {
      output += chunk.toString();
      if (output.length > MAX_OUTPUT_BYTES) {
        finish(new Error("ChatGPT sent back more than expected."));
      }
    });
    child.stderr?.on("data", () => undefined);
    child.on("error", () => finish(new Error("ChatGPT could not be started.")));
    child.on("close", () => finish());
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(instructions(request));
  });
}

/** The newest picture this one run made. Links and odd files are ignored. */
async function takePicture(folder: string): Promise<Uint8Array | undefined> {
  const names = await readdir(folder).catch(() => [] as string[]);
  let newest: { readonly at: number; readonly path: string } | undefined;
  for (const name of names.filter((name) => PICTURE_FILE_RE.test(name))) {
    const path = join(folder, name);
    const info = await lstat(path);
    if (!info.isFile() || info.size === 0 || info.size > MAX_PICTURE_BYTES) {
      continue;
    }
    if (!newest || info.mtimeMs > newest.at) {
      newest = { at: info.mtimeMs, path };
    }
  }
  return newest ? new Uint8Array(await readFile(newest.path)) : undefined;
}

export async function createPictureWithCodex(
  request: CodexPictureRequestV1,
): Promise<Uint8Array> {
  const platform = request.platform ?? process.platform;
  const env = buildSafeCliEnv(request.env ?? process.env, platform);
  const executable = request.resolveCommand
    ? await request.resolveCommand()
    : (
        await resolveCliBinaryLocation("codex", {
          ...(request.env ? { env: request.env } : {}),
          fileExists: existsSync,
          platform,
          spawnImplementation:
            request.spawnImplementation ??
            ((command, args, options) => spawn(command, [...args], options)),
          timeoutMs: 5_000,
          useSystemTaskkill: request.spawnImplementation === undefined,
        })
      )?.path;
  if (!executable) throw new Error("ChatGPT is not set up on this computer.");

  const work = await mkdtemp(join(tmpdir(), "teyrin-picture-"));
  try {
    await writeFile(join(work, "brief.md"), BRIEF, { mode: 0o600 });
    const imagePaths: string[] = [];
    for (const [index, source] of (request.sources ?? []).entries()) {
      const path = join(
        work,
        `picture-${index + 1}.${source.mediaType.slice("image/".length)}`,
      );
      await writeFile(path, source.bytes, { mode: 0o600 });
      imagePaths.push(path);
    }
    const outcome = readOutcome(
      await runCodex(executable, imagePaths, work, env, request),
    );
    const home = env["CODEX_HOME"] ?? join(env["HOME"] ?? homedir(), ".codex");
    const folder = outcome.threadId
      ? join(home, "generated_images", outcome.threadId)
      : undefined;
    const picture = folder ? await takePicture(folder) : undefined;
    // Teyrin keeps its own copy, so this run leaves nothing behind.
    if (folder) await rm(folder, { force: true, recursive: true });
    if (picture) return picture;
    const reason = (outcome.problem ?? outcome.reply ?? "")
      .replace(/\s+/gu, " ")
      .trim()
      .slice(0, 300);
    throw new Error(
      `ChatGPT did not make the picture${reason && reason.toLowerCase() !== "done" ? `: ${reason}` : "."}`,
    );
  } finally {
    await rm(work, { force: true, recursive: true });
  }
}
