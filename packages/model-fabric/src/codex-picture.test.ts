import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import { createPictureWithCodex } from "./codex-picture.js";
import type { LocalCliChildProcess } from "./local-cli.js";

const THREAD = "01a2c870-9aff-7563-aab7-df71b1d1fbab";

class FakeCodex extends EventEmitter implements LocalCliChildProcess {
  readonly pid = 424243;
  readonly stderr = new PassThrough();
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  stopped = false;

  kill(): boolean {
    this.stopped = true;
    return true;
  }
}

async function withHome(run: (home: string) => Promise<void>): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), "teyrin-codex-picture-"));
  try {
    await run(home);
  } finally {
    await rm(home, { force: true, recursive: true });
  }
}

function fake(
  lines: readonly unknown[],
  seen: { args?: readonly string[]; env?: NodeJS.ProcessEnv; prompt?: string },
  before?: () => Promise<void>,
) {
  return (
    _command: string,
    args: readonly string[],
    options: { readonly env?: NodeJS.ProcessEnv },
  ) => {
    const child = new FakeCodex();
    seen.args = args;
    if (options.env) seen.env = options.env;
    let prompt = "";
    child.stdin.on("data", (chunk: Buffer) => (prompt += chunk.toString()));
    child.stdin.on("finish", () => {
      seen.prompt = prompt;
      void (before?.() ?? Promise.resolve()).then(() => {
        for (const line of lines) {
          child.stdout.write(`${JSON.stringify(line)}\n`);
        }
        child.stdout.end();
        setImmediate(() => child.emit("close", 0, null));
      });
    });
    return child;
  };
}

test("a picture is made with the ChatGPT plan with every other ability off, and the run leaves nothing behind", async () => {
  await withHome(async (home) => {
    const folder = join(home, "generated_images", THREAD);
    const seen: Parameters<typeof fake>[1] = {};
    const picture = await createPictureWithCodex({
      aspectRatio: "16:9",
      env: { CODEX_HOME: home, OPENAI_API_KEY: "not-for-this", PATH: "/bin" },
      platform: "linux",
      prompt: "a sleeping cat",
      resolveCommand: async () => "/usr/local/bin/codex",
      sources: [{ bytes: new Uint8Array([9]), mediaType: "image/png" }],
      spawnImplementation: fake(
        [
          { thread_id: THREAD, type: "thread.started" },
          {
            item: { text: "done", type: "agent_message" },
            type: "item.completed",
          },
        ],
        seen,
        async () => {
          await mkdir(folder, { recursive: true });
          await writeFile(join(folder, "exec-1.png"), new Uint8Array([1, 2]));
        },
      ),
    });
    assert.deepEqual([...picture], [1, 2]);
    assert.equal(existsSync(folder), false);
    const args = (seen.args ?? []).join(" ");
    for (const off of ["shell_tool", "unified_exec", "apps", "browser_use"]) {
      assert.ok(args.includes(`--disable ${off}`), off);
    }
    assert.match(args, /--sandbox read-only .*mcp_servers=\{\}/u);
    assert.match(args, /features\.view_image=false/u);
    assert.match(args, /model_instructions_file=/u);
    assert.match(args, /--ephemeral/u);
    assert.ok(!args.includes("sleeping cat"), "the words go over stdin only");
    assert.equal(seen.env?.["OPENAI_API_KEY"], undefined);
    assert.match(seen.prompt ?? "", /16:9[\s\S]*a sleeping cat/u);
    const image = (seen.args ?? []).find((arg) => arg.startsWith("--image="));
    assert.ok(image);
    assert.equal(existsSync(image.slice("--image=".length)), false);
  });
});

test("a refusal, a limit and Stop are said plainly, and a strange run id is never used as a folder", async () => {
  await withHome(async (home) => {
    const common = {
      env: { CODEX_HOME: home, PATH: "/bin" },
      platform: "linux" as const,
      prompt: "x",
      resolveCommand: async () => "/usr/local/bin/codex",
    };
    await assert.rejects(
      createPictureWithCodex({
        ...common,
        spawnImplementation: fake(
          [
            { thread_id: THREAD, type: "thread.started" },
            {
              error: { message: "You've hit your usage limit." },
              type: "turn.failed",
            },
          ],
          {},
        ),
      }),
      /did not make the picture: You've hit your usage limit/u,
    );
    await mkdir(join(home, "keep"), { recursive: true });
    await assert.rejects(
      createPictureWithCodex({
        ...common,
        spawnImplementation: fake(
          [{ thread_id: "../keep", type: "thread.started" }],
          {},
        ),
      }),
      /did not make the picture\./u,
    );
    assert.equal(existsSync(join(home, "keep")), true);

    const stop = new AbortController();
    const child = new FakeCodex();
    const stopped = createPictureWithCodex({
      ...common,
      signal: stop.signal,
      spawnImplementation: () => child,
    });
    setTimeout(() => stop.abort(), 20);
    await assert.rejects(stopped, /stopped/u);
    assert.equal(child.stopped, true);
    await assert.rejects(
      createPictureWithCodex({
        ...common,
        resolveCommand: async () => undefined,
      }),
      /not set up/u,
    );
  });
});
