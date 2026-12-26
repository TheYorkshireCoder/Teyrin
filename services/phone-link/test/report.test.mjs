import assert from "node:assert/strict";
import { test } from "node:test";

import { readReport, reportEmail } from "../dist/report.js";
import { startLink } from "./helpers.mjs";

const report = {
  appVersion: "1.5.0",
  note: "This was abusive.",
  platform: "android",
  reason: "hateful",
  reply: "The reply itself",
};

test("a report says only what the person sent", () => {
  const { subject, text } = reportEmail(readReport(JSON.stringify(report)));
  assert.equal(subject, "Teyrin reply reported: Hateful or abusive");
  assert.match(text, /This was abusive\./u);
  assert.match(text, /The reply itself/u);
  const bare = { appVersion: "1", platform: "ios", reason: "other" };
  assert.match(
    reportEmail(readReport(JSON.stringify(bare))).text,
    /chose not to include it/u,
  );
  const windows = { ...report, platform: "windows" };
  assert.match(
    reportEmail(readReport(JSON.stringify(windows))).text,
    /^App: Windows 1\.5\.0$/mu,
  );
});

test("anything that isn't a report is refused", () => {
  for (const wrong of [
    "not json",
    "null",
    JSON.stringify({ ...report, reason: "constructor" }),
    JSON.stringify({ ...report, platform: "web" }),
    JSON.stringify({ ...report, platform: "toString" }),
    JSON.stringify({ ...report, appVersion: "1\r\nBcc: a@example.com" }),
    JSON.stringify({ ...report, note: "a".repeat(1_001) }),
    JSON.stringify({ ...report, reply: "a".repeat(6_001) }),
    JSON.stringify({ ...report, reply: 5 }),
  ]) {
    assert.equal(readReport(wrong), undefined);
  }
});

test("the service sends a report on, and limits how many", async () => {
  const link = await startLink();
  try {
    const send = (init) =>
      fetch(`http://${link.host}/v1/reports`, {
        body: JSON.stringify(report),
        method: "POST",
        ...init,
      });
    assert.equal((await send()).status, 200);
    assert.equal((await send({ body: undefined, method: "GET" })).status, 405);
    assert.equal(
      (await send({ headers: { Origin: "https://evil.example" } })).status,
      403,
    );
    assert.equal((await send({ body: "{}" })).status, 400);
    assert.equal((await send({ body: "a".repeat(40_000) })).status, 413);
    const more = [];
    for (let index = 0; index < 6; index += 1) more.push((await send()).status);
    assert.ok(more.includes(429));
  } finally {
    await link.stop();
  }
});
