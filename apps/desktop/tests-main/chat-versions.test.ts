import assert from "node:assert/strict";
import test from "node:test";

import {
  chatVersions,
  turnsBackForNext,
} from "../src/renderer/services/chat-versions.js";

interface Said {
  content: string;
  id: string;
  role: string;
  turnsBack?: number;
}

function chat() {
  const messages: Said[] = [];
  const ask = (content: string, replaces?: string, chosen?: never) => {
    const back = turnsBackForNext(messages, chosen, replaces);
    const id = `q${messages.length}`;
    messages.push({
      content,
      id,
      role: "user",
      ...(back ? { turnsBack: back } : {}),
    });
    messages.push({
      content: `Reply ${messages.length}`,
      id: `a${messages.length}`,
      role: "assistant",
    });
    return id;
  };
  return { ask, messages };
}
const shown = (messages: readonly Said[]) =>
  messages.filter(({ role }) => role === "user").map(({ content }) => content);

test("an ordinary chat has no versions and is not touched", () => {
  const { ask, messages } = chat();
  ask("One");
  ask("Two");
  const view = chatVersions(messages);
  assert.equal(view.messages, messages);
  assert.equal(view.versions.size, 0);
  assert.equal(turnsBackForNext(messages, undefined), undefined);
});

test("regenerating shows one question with a way back to the first reply", () => {
  const { ask, messages } = chat();
  ask("One");
  const two = ask("Two");
  const again = ask("Two", two);
  const view = chatVersions(messages);
  assert.deepEqual(shown(view.messages), ["One", "Two"]);
  assert.equal(view.messages.at(-1)!.id, "a5");
  const version = view.versions.get(again)!;
  assert.deepEqual(
    [version.index, version.count, version.sameQuestion, version.next],
    [2, 2, true, undefined],
  );

  const before = chatVersions(messages, version.previous);
  assert.equal(before.messages.at(-1)!.id, "a3");
  assert.equal(before.versions.get(two)!.index, 1);
  // Carrying on from the first reply follows it, not the newer one.
  assert.equal(turnsBackForNext(messages, version.previous), 2);
  // Once the chat has moved on, the newest messages are on show again.
  messages.push({ content: "Three", id: "q9", role: "user", turnsBack: 2 });
  assert.deepEqual(shown(chatVersions(messages, version.previous).messages), [
    "One",
    "Two",
    "Three",
  ]);
});

test("editing an earlier question keeps what came after the old one", () => {
  const { ask, messages } = chat();
  const one = ask("One");
  ask("Two");
  ask("Three");
  const edited = ask("One, but better", one);
  const third = ask("One, at its best", edited);
  const view = chatVersions(messages);
  assert.deepEqual(shown(view.messages), ["One, at its best"]);
  const version = view.versions.get(third)!;
  assert.deepEqual(
    [version.index, version.count, version.sameQuestion],
    [3, 3, false],
  );
  const middle = chatVersions(messages, version.previous);
  assert.deepEqual(shown(middle.messages), ["One, but better"]);
  const first = chatVersions(messages, middle.versions.get(edited)!.previous);
  assert.deepEqual(shown(first.messages), ["One", "Two", "Three"]);
});
