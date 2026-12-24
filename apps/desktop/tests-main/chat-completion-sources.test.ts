import assert from "node:assert/strict";
import test from "node:test";

import type { SourceCitation } from "@teyrin/contracts";

import { canonicalChatCompletionSources } from "../src/main/founder-runtime.js";

function citation(index: number): SourceCitation {
  const checksum = index.toString(16).padStart(64, "0");
  return {
    checksum,
    citationClass: "search",
    classification: "public",
    locator: `https://example.com/source/${index}`,
    permissionStatus: "active",
    sourceId: `web_source_${index}`,
    title: `Source ${index}`,
    versionId: `web_version_${index}`,
  };
}

test("normalises bounded public receipt sources with matching parent pointers", () => {
  const first = citation(1);
  const result = canonicalChatCompletionSources([
    first,
    first,
    ...Array.from({ length: 70 }, (_, index) => citation(index + 2)),
  ]);
  assert.equal(result.sourceLocators.length, 64);
  assert.equal(result.publicEvidenceSources.length, 64);
  assert.equal(result.sourcePointers.length, 64);
  assert.deepEqual(result.publicEvidenceSources[0], {
    citationClass: "search",
    locator: {
      checksum: first.checksum,
      displayLocator: first.locator,
      kind: "public_web",
      sourceId: first.sourceId,
      versionId: first.versionId,
    },
    permissionStatus: "active",
    title: first.title,
  });
  assert.deepEqual(result.sourcePointers[0], {
    checksum: first.checksum,
    locator: first.locator,
    sourceId: first.sourceId,
    versionId: first.versionId,
  });
});

test("does not create public receipt proof from private or inactive citations", () => {
  const privateCitation = {
    ...citation(1),
    citationClass: "private" as const,
  };
  const inactiveCitation = {
    ...citation(2),
    permissionStatus: "revoked" as const,
  };
  const result = canonicalChatCompletionSources([
    privateCitation,
    inactiveCitation,
  ]);
  assert.equal(result.publicEvidenceSources.length, 0);
  assert.equal(result.sourceLocators[0]?.kind, "workspace");
  assert.equal(result.sourceLocators[1]?.kind, "public_web");
});
