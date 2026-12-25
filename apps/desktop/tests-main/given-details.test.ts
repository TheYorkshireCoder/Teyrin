import assert from "node:assert/strict";
import test from "node:test";

import type { CanonicalMessage } from "@teyrin/contracts";

import {
  formDetails,
  inventedDetails,
  pricedDetails,
} from "../src/main/given-details.js";

const said = (text: string): CanonicalMessage => ({
  content: [{ text, type: "text" }],
  id: "message_1",
  role: "user",
  sourceTrust: "user",
});
const result = (
  name: string,
  content: string,
  status: "error" | "success" = "success",
): CanonicalMessage => ({
  content: [
    {
      content,
      name,
      status,
      toolCallId: "call_1",
      truncated: false,
      type: "tool_result",
    },
  ],
  id: "message_2",
  role: "tool",
  sourceTrust: "external",
});
const invoice = {
  from: {
    lines: ["1 High Street", "+44 1904 555 0123", "Office@Smith-Roofing.co.uk"],
    name: "Smith Roofing",
    taxNumber: "GB 123 4567 89",
  },
  notes: ["Due 2027-01-31. Work ran 04/01/2027 to 08/01/2027."],
  payTo: ["Sort code 12-34-56", "Account 87654321"],
  to: { lines: ["Leeds"], name: "Mrs Lee" },
};

test("bank, tax and contact details nobody gave are caught", () => {
  const details = pricedDetails(invoice);
  const { invented } = inventedDetails(details, [
    said("Invoice Mrs Lee in Leeds for the roof."),
  ]);
  assert.deepEqual(invented, [
    "12-34-56",
    "87654321",
    "GB 123 4567 89",
    "+44 1904 555 0123",
    "Office@Smith-Roofing.co.uk",
  ]);
});

test("details the person or a file gave are kept, however they are written", () => {
  const details = pricedDetails(invoice);
  const { invented } = inventedDetails(details, [
    said("We're office@smith-roofing.co.uk, 01904 5550123, VAT GB123456789."),
    result("files.read", "Pay to: 123456 / 8765 4321"),
  ]);
  assert.deepEqual(invented, []);
  assert.deepEqual(
    inventedDetails(
      pricedDetails({ payTo: ["IBAN: AE07 0331 2345 6789 0123 456"] }),
      [said("الحساب AE٠٧٠٣٣١٢٣٤٥٦٧٨٩٠١٢٣٤٥٦")],
    ).invented,
    [],
  );
});

test("what the model wrote itself proves nothing", () => {
  const details = pricedDetails({ payTo: ["Account 87654321"] });
  for (const message of [
    result("documents.priced", "Account 87654321"),
    result("files.read", "Account 87654321", "error"),
    { ...said("Account 87654321"), role: "assistant" as const },
  ])
    assert.equal(inventedDetails(details, [message]).invented.length, 1);
});

test("answers on a form are checked the same way", () => {
  const details = formDetails([
    {
      fields: [
        { name: "phone", value: "+254 20 123 4567" },
        { name: "start", value: "2027-03-01" },
        { name: "staff", value: "12" },
      ],
      op: "fill_fields",
    },
    { find: "E-mail", op: "place_text", text: "hello@baraka.example" },
  ]);
  assert.deepEqual(details, ["+254 20 123 4567", "hello@baraka.example"]);
  assert.equal(
    inventedDetails(details, [said("We have 12 staff")]).invented.length,
    2,
  );
});
