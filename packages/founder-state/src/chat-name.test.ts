import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { chatName } from "./chat-name.js";

describe("chatName", () => {
  it("names a chat started with a skill by what it is about", () => {
    assert.equal(
      chatName("/meeting-actions Sam to ring the council"),
      "Sam to ring the council",
    );
    assert.equal(chatName("/morning-brief"), "Morning brief");
    assert.match(chatName("/etc/hosts keeps changing"), /^\/etc\/hosts/u);
  });

  it("says what the chat is about", () => {
    assert.equal(
      chatName("Hi Teyrin, please can you fix the login page?"),
      "Fix the login page?",
    );
    assert.equal(
      chatName("## Tidy the README\n\nIt has grown far too long lately."),
      "Tidy the README",
    );
    assert.equal(
      chatName("Compare https://www.example.com/a/b?c=d with ours"),
      "Compare example.com with ours",
    );
    assert.equal(
      chatName("Update the invoice. Then email it to me."),
      "Update the invoice",
    );
  });

  it("leaves names that start small as they are", () => {
    assert.equal(chatName("iPhone or Android?"), "iPhone or Android?");
    assert.equal(chatName("plan my week"), "Plan my week");
  });

  it("keeps the marks inside file names and sums", () => {
    assert.equal(
      chatName("Run test_price.py and fix it"),
      "Run test_price.py and fix it",
    );
    assert.equal(
      chatName("Work out 7*6 for me now"),
      "Work out 7*6 for me now",
    );
    assert.equal(
      chatName("Make `code_a` **bold** and _soft_, then stop"),
      "Make code_a bold and soft, then stop",
    );
  });

  it("ends long names at a word", () => {
    const name = chatName(
      "Investigate why the nightly import keeps failing whenever the supplier file has blank rows",
    );
    assert.ok(name.length <= 60);
    assert.equal(
      name,
      "Investigate why the nightly import keeps failing whenever…",
    );
  });

  it("tells similar chats apart", () => {
    const first = chatName("Implement stage P6-01: booking form validation");
    assert.equal(first, "Implement stage P6-01: booking form validation");
    assert.equal(
      chatName("Implement stage P6-02: payment reminders by email", [first]),
      "P6-02: payment reminders by email",
    );
    // Too little would be left to say anything.
    assert.equal(
      chatName("Fix the login page", ["Fix the login form"]),
      "Fix the login page",
    );
  });

  it("never names a chat after the tail of a repeated request", () => {
    const asked =
      "Make the search in src/search.mjs fast as TASK.md describes without changing its results.";
    const first = chatName(asked);
    const second = chatName(asked, [first]);
    assert.equal(second, first);
    assert.equal(chatName(asked, [second, first]), first);
    assert.equal(
      chatName(
        "Users reported the bugs in ISSUE.md in this warehouse library",
        ["Users reported the bugs in ISSUE.md"],
      ),
      "Users reported the bugs in ISSUE.md in this warehouse…",
    );
  });

  it("always has a name", () => {
    assert.equal(chatName(undefined), "Untitled chat");
    assert.equal(chatName("   "), "Untitled chat");
    assert.match(chatName("```js\nconsole.log(1)\n```"), /console\.log/);
    assert.equal(chatName("please"), "Please");
  });
});
