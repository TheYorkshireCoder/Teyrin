import assert from "node:assert/strict";
import test from "node:test";

import {
  computerControlSupported,
  conversationWantsComputerControl,
  wantsComputerControl,
  wantsVisualReview,
} from "../src/main/computer-intent.js";
import { classifyTurnTaskKind } from "../src/main/founder-runtime-routing-helpers.js";
import {
  filterToolsForProfile,
  selectAdaptiveToolProfile,
} from "../src/main/tool-profiles.js";

test("requests to use an app or the screen offer computer control", () => {
  for (const prompt of [
    "open Notes and type hello",
    "Open notes app and write a shopping list",
    "launch Spotify",
    "switch to the Finder",
    "type hello in TextEdit",
    "Type my address into Word",
    "what's on my screen?",
    "take a screenshot of the desktop",
    "control my computer and tidy the windows",
    "press enter",
    "open the Bear app",
    "Can you use my mac to rename that window",
    "open notes on this computer and type hello",
    "open notes and type hello",
    "launch reminders and add milk",
  ]) {
    assert.equal(wantsComputerControl(prompt), true, prompt);
  }
});

test("ordinary chat and coding requests do not", () => {
  for (const prompt of [
    "find my notes about the budget",
    "write a word document about pages and numbers",
    "fix the bug in the app",
    "open the web app in the browser",
    "start the app with npm run dev",
    "what's on my calendar today?",
    "summarise these notes",
    "save it on my computer",
    "add a meeting to my calendar",
    "open the notes from yesterday's meeting",
    "the file is on my computer, can you summarise it",
    "",
  ]) {
    assert.equal(wantsComputerControl(prompt), false, prompt);
  }
});

test("computer control is offered on macOS, Windows and Linux", () => {
  assert.equal(computerControlSupported("darwin"), true);
  assert.equal(computerControlSupported("win32"), true);
  assert.equal(computerControlSupported("linux"), true);
  assert.equal(computerControlSupported("freebsd"), false);
});

const NOTES_TURN = [
  { content: "open notes on this computer and type hello", role: "user" },
  { content: "I can't open Notes from here.", role: "assistant" },
] as const;

test("a follow-up such as 'try again' keeps a computer request going", () => {
  for (const prompt of [
    "you should have computer control can you try again",
    "try again",
    "yes, I've enabled it",
    "go ahead",
  ]) {
    assert.equal(
      conversationWantsComputerControl(prompt, NOTES_TURN),
      true,
      prompt,
    );
  }
  for (const prompt of [
    "what's the weather tomorrow?",
    "thanks",
    "write me a poem about autumn",
  ]) {
    assert.equal(
      conversationWantsComputerControl(prompt, NOTES_TURN),
      false,
      prompt,
    );
  }
  assert.equal(conversationWantsComputerControl("try again", []), false);
});

test("Auto routing does not send a computer request to the quick lane", () => {
  const kind = (
    prompt: string,
    recent: readonly { content: string; role: "assistant" | "user" }[] = [],
  ) =>
    classifyTurnTaskKind({
      codingSessionActive: false,
      hasActiveCodeWorkspace: false,
      prompt,
      recentMessages: recent,
      requirements: {},
    });
  assert.equal(kind("open notes on this computer and type hello"), "general");
  assert.equal(kind("try again", NOTES_TURN), "general");
  assert.equal(kind("hello"), "quick");
});

test("Chat mode keeps computer tools even on the read-only inspect profile", () => {
  const catalog = [
    { effectClass: "read", name: "files.read" },
    { effectClass: "read", name: "computer.inspect_ui" },
    { effectClass: "write", name: "computer.open_app" },
    { effectClass: "write", name: "computer.type" },
    { effectClass: "write", name: "code.write" },
    { effectClass: "write", name: "code.run" },
  ];
  const prompt = "open notes on this computer and type hello";
  for (const chatMode of ["ask", "plan"] as const) {
    const decision = selectAdaptiveToolProfile({
      chatMode,
      codingSessionActive: true,
      prompt,
    });
    assert.equal(decision.profileId, "inspect");
    const names = filterToolsForProfile(catalog, decision, { prompt }).map(
      (tool) => tool.name,
    );
    assert.equal(names.includes("code.write"), false, chatMode);
    assert.equal(names.includes("code.run"), false, chatMode);
    assert.equal(names.includes("computer.open_app"), chatMode === "ask");
    assert.equal(names.includes("computer.type"), chatMode === "ask");
  }
});

test("screen and UI reviews route to a model that can see images", () => {
  for (const prompt of [
    "start a test copy of Teyrin and do a UX review of the first-run screen",
    "do a UI review of the settings page",
    "review the design of teyrin's screens",
    "what's on my screen?",
    "take a screenshot and critique the layout",
  ]) {
    assert.equal(wantsVisualReview(prompt), true, prompt);
    assert.equal(
      classifyTurnTaskKind({
        codingSessionActive: true,
        hasActiveCodeWorkspace: true,
        prompt,
        requirements: {},
      }),
      "vision",
      prompt,
    );
  }
  for (const prompt of [
    "review this pull request",
    "fix the failing test in the router",
    "design a database schema for invoices",
    "Build the Controls -> Audit UI under apps/desktop/src/workspaces/controls/audits/",
  ]) {
    assert.equal(wantsVisualReview(prompt), false, prompt);
  }
  assert.equal(wantsVisualReview("audit the UI of the settings page"), true);
});

test("active coding workspace routes coding tasks with report or save wording to coding instead of reasoning", () => {
  assert.equal(
    classifyTurnTaskKind({
      codingSessionActive: false,
      hasActiveCodeWorkspace: true,
      prompt:
        "Implement Task P3-01: build packages/interchange-xer with an Unsupported-Field / Data-Loss Report, user save export flow, unit tests, and Playwright E2E tests.",
      requirements: {},
    }),
    "coding",
  );
  // Outside a coding workspace, standalone document creation still routes to reasoning.
  assert.equal(
    classifyTurnTaskKind({
      codingSessionActive: false,
      hasActiveCodeWorkspace: false,
      prompt:
        "Write a Word report summarising our Q3 supplier risks and save it.",
      requirements: {},
    }),
    "reasoning",
  );
});

test("an installed app named in a request offers the tools", () => {
  const apps = ["Bear", "Reminders", "Things3", "Notes"];
  for (const prompt of [
    "Add milk to Reminders",
    "find the March invoice in Bear and copy the total",
    "use Things3 to plan my week",
  ]) {
    assert.equal(wantsComputerControl(prompt, apps), true, prompt);
  }
  for (const prompt of [
    "Bear in mind the deadline",
    "write a note about reminders",
    "add a Reminders table to the schema",
    "update the text in Notes.tsx",
    "what is a Bear market?",
  ]) {
    assert.equal(wantsComputerControl(prompt, apps), false, prompt);
  }
  assert.equal(wantsComputerControl("Add milk to Reminders", []), false);
});
