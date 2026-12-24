import assert from "node:assert/strict";
import test from "node:test";

import { isDocumentWorkRequest } from "../src/main/work-intent.js";

// The detection the F01 classification repair relies on answers exactly as
// the retired document recipes did.

test("recognises Word deliverables by name", () => {
  assert.equal(
    isDocumentWorkRequest("Produce a CPP for Gapton Hall Retail Park", "work"),
    true,
  );
  assert.equal(
    isDocumentWorkRequest("Produce a CPP for Gapton Hall", "chat"),
    true,
  );
  assert.equal(
    isDocumentWorkRequest(
      "Create a Word document template to involve someone as Teyrin",
      "work",
    ),
    true,
  );
  assert.equal(
    isDocumentWorkRequest("No, I want a Word document I can download", "work"),
    true,
  );
  assert.equal(
    isDocumentWorkRequest("Write a project brief for the depot", undefined),
    true,
  );
});

test("recognises decks and spreadsheets", () => {
  assert.equal(
    isDocumentWorkRequest(
      "Create an Excel cost tracker for Gapton Hall; Site setup; Roofing; Handover",
      "work",
    ),
    true,
  );
  assert.equal(
    isDocumentWorkRequest(
      "Prepare a PowerPoint presentation for the board",
      "chat",
    ),
    true,
  );
});

test("ignores research, other requests and mutations", () => {
  assert.equal(isDocumentWorkRequest("Delete every document", "work"), false);
  assert.equal(isDocumentWorkRequest("Make a presentation", "research"), false);
  assert.equal(
    isDocumentWorkRequest("What is a construction phase plan?", "work"),
    false,
  );
  assert.equal(isDocumentWorkRequest("Write a short poem", undefined), false);
});
