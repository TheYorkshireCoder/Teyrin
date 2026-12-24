import { execFile } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/*
 * One-click sign-in. Each AI company's own sign-in is run in a Terminal
 * window for the owner, so nobody has to know or type a command. Teyrin never
 * sees the account details: that tool opens the browser and keeps them.
 */

interface ProviderSetupV1 {
  /** The maker's own page for getting it. */
  readonly getUrl: string;
  /** Fixed words, never anything typed or read from elsewhere. */
  readonly signIn?: readonly string[];
}

const PROVIDER_SETUP: Readonly<Record<string, ProviderSetupV1>> = {
  "antigravity-cli": {
    getUrl: "https://antigravity.google/download",
    signIn: ["agy"],
  },
  "claude-cli": {
    getUrl: "https://code.claude.com/docs/en/setup",
    signIn: ["claude", "auth", "login"],
  },
  "codex-cli": {
    getUrl: "https://developers.openai.com/codex/cli",
    signIn: ["codex", "login"],
  },
  "gemini-cli": {
    getUrl: "https://github.com/google-gemini/gemini-cli",
    signIn: ["gemini"],
  },
  ollama: { getUrl: "https://ollama.com/download" },
  "opencode-cli": { getUrl: "https://opencode.ai/download" },
};

export function providerSetup(
  id: string,
  installed: boolean,
  platform: NodeJS.Platform = process.platform,
): { readonly canSignIn: boolean; readonly getUrl?: string } {
  const setup = Object.hasOwn(PROVIDER_SETUP, id)
    ? PROVIDER_SETUP[id]
    : undefined;
  return {
    canSignIn: installed && platform === "darwin" && Boolean(setup?.signIn),
    ...(setup ? { getUrl: setup.getUrl } : {}),
  };
}

/** The script the Terminal window runs. */
export function signInScript(id: string): string | undefined {
  const words = Object.hasOwn(PROVIDER_SETUP, id)
    ? PROVIDER_SETUP[id]!.signIn
    : undefined;
  return words
    ? [
        "#!/bin/sh",
        "clear",
        'echo "Sign in below. A browser window may open."',
        "echo",
        words.join(" "),
        "echo",
        'echo "When you have signed in, close this window and go back to Teyrin."',
        "",
      ].join("\n")
    : undefined;
}

/** Opens the sign-in. Only the owner's click in Teyrin leads here. */
export async function openProviderSignIn(
  id: unknown,
  open: (file: string) => Promise<void> = (file) =>
    new Promise((done, failed) => {
      execFile("/usr/bin/open", ["-a", "Terminal", file], (error) =>
        error ? failed(error) : done(),
      );
    }),
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  const script = typeof id === "string" ? signInScript(id) : undefined;
  if (!script || platform !== "darwin") {
    throw new TypeError("That account cannot be signed in to from here.");
  }
  const folder = await mkdtemp(join(tmpdir(), "teyrin-sign-in-"));
  const file = join(folder, "Sign in.command");
  await writeFile(file, script, { mode: 0o700 });
  await open(file);
}
