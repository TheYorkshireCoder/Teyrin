import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

function sourcePath(relativePath: string): string {
  const cwd = process.cwd();
  const root = /[\\/]apps[\\/]desktop$/u.test(cwd)
    ? cwd
    : join(cwd, "apps", "desktop");
  return join(root, relativePath);
}

const mainSource = readFileSync(sourcePath("src/main/main.ts"), "utf8");
const preloadSource = readFileSync(sourcePath("src/main/preload.ts"), "utf8");
const rendererSource = readFileSync(
  sourcePath("src/renderer/main.tsx"),
  "utf8",
);

describe("Development Agent removal and chat-loop containment", () => {
  it("exposes no legacy Development Agent IPC channels in main or preload", () => {
    for (const channel of [
      "teyrin:development-agent:get-state",
      "teyrin:development-agent:register-repository",
      "teyrin:development-agent:start",
      "teyrin:development-agent:validate",
      "teyrin:development-agent:cancel",
    ]) {
      assert.equal(
        mainSource.includes(channel),
        false,
        "unexpected legacy channel in main.ts: " + channel,
      );
      assert.equal(
        preloadSource.includes(channel),
        false,
        "unexpected legacy channel in preload.ts: " + channel,
      );
    }
  });

  it("keeps chat free of legacy development dispatch, review engine, and Mission Control backend", () => {
    // Chat has no legacy development dispatch: every request runs through the
    // single tool loop.
    assert.doesNotMatch(
      mainSource,
      /tryDevelopmentFromChat|inferDevelopmentChatIntent/u,
    );
    assert.doesNotMatch(
      mainSource,
      /developmentAgentRuntime|DevelopmentAgentDesktopRuntime/u,
    );
    assert.doesNotMatch(
      mainSource,
      /missionControlEngine|MissionControlEngine|teyrin:mission-control:/u,
    );
    assert.doesNotMatch(
      preloadSource,
      /teyrin:mission-control:|teyrin:review:/u,
    );
  });

  it("exposes no legacy Development Agent controls in the renderer", () => {
    assert.doesNotMatch(
      rendererSource,
      /window\.teyrin\?\.developmentAgent|registerRepository|developmentAgent\.(start|validate|cancel)|Start isolated run|Run targeted checks/u,
    );
  });
});
