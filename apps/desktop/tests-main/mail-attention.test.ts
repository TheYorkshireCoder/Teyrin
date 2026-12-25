import assert from "node:assert/strict";
import test from "node:test";

import {
  mailAttention,
  savedMailAttention,
} from "../src/main/mail-attention.js";

const mail = (from: string, subject: string, snippet = "") =>
  mailAttention({ from, snippet, subject });

test("mail from people gets a reply, including from a small firm's shared address", () => {
  assert.equal(mail("Sam Lee <sam@gmail.com>", "Can we move Friday?"), "reply");
  assert.equal(
    mail("Mill Lane Joinery <info@milllanejoinery.co.uk>", "Your quote"),
    "reply",
  );
  assert.equal(
    mail("Priya <priya@acme.com>", "Re: Invoice paid twice"),
    "reply",
  );
});

test("receipts, newsletters, codes and other bulk mail are left alone", () => {
  for (const [from, subject, snippet] of [
    ["Shop <receipts@shop.com>", "Your receipt", ""],
    ["Shop <hello@shop.com>", "Your order has been dispatched", ""],
    ["Weekly <editor@paper.com>", "Five things", "View online · Unsubscribe"],
    ["App <no-reply@app.com>", "Your verification code is 123456", ""],
    ["Brand <team@news.brand.com>", "New this week", ""],
  ] as const) {
    assert.equal(mail(from, subject, snippet), "skip", subject);
  }
});

test("an automatic message is raised only when something has gone wrong", () => {
  assert.equal(
    mail("Billing <no-reply@host.com>", "Payment failed for your plan"),
    "check",
  );
  assert.equal(mail("Billing <no-reply@host.com>", "Payment received"), "skip");
});

test("items saved by an earlier version are judged by their sender", () => {
  const saved = (from: string, title: string) =>
    savedMailAttention({
      draftedAction: {
        prompt: `Help me review and draft a reply to this Gmail message:\n\nFrom: ${from}\nSubject: ${title}\nPreview: hello`,
      },
      summary: "hello",
      title,
    });
  assert.equal(saved("Shop <no-reply@shop.com>", "Your receipt"), "skip");
  assert.equal(saved("Sam <sam@gmail.com>", "Lunch?"), "reply");
  assert.equal(savedMailAttention({ summary: "", title: "x" }), "reply");
});
