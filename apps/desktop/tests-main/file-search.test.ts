import assert from "node:assert/strict";
import test from "node:test";

import * as contextEngine from "@teyrin/context-engine";
import { WorkspaceFileSearch } from "../src/main/file-search.js";

function makeChunk(
  fileId: string,
  idx: number,
  text: string,
  unitLabel = `Page ${idx}`,
) {
  return {
    id: `${fileId}_c${idx}`,
    part: 0,
    text,
    unitIndex: idx,
    unitKind: "page" as const,
    unitLabel,
  };
}

test("WorkspaceFileSearch enforces per-file cap, absolute floor, and explicit missingFileIds", () => {
  const search = new WorkspaceFileSearch(contextEngine);

  search.index(
    {
      checksum: "sha_a",
      classification: "internal",
      displayName: "Harlow.pdf",
      fileId: "file_harlow",
      revision: 1,
    },
    [
      makeChunk(
        "file_harlow",
        1,
        "roofing guttering lead flashing quote £4200",
      ),
      makeChunk("file_harlow", 2, "roofing skip hire allowance £350"),
      makeChunk("file_harlow", 3, "roofing membrane underlay quote £900"),
      makeChunk("file_harlow", 4, "roofing scaffold hire quote £1200"),
    ],
  );
  search.index(
    {
      checksum: "sha_b",
      classification: "internal",
      displayName: "Northgate.pdf",
      fileId: "file_northgate",
      revision: 1,
    },
    [
      makeChunk(
        "file_northgate",
        1,
        "roofing total price excluding VAT £16900",
      ),
    ],
  );
  search.index(
    {
      checksum: "sha_c",
      classification: "internal",
      displayName: "Minutes.pdf",
      fileId: "file_minutes",
      revision: 1,
    },
    [
      makeChunk(
        "file_minutes",
        1,
        "catering coffee biscuits agenda room booking",
      ),
    ],
  );

  // Per-file diversity cap prevents Harlow from crowding out Northgate,
  // and missingFileIds explicitly lists file_minutes (zero evidence).
  const covered = search.searchWithCoverage("roofing quote", {
    fileIds: new Set(["file_harlow", "file_northgate", "file_minutes"]),
    limit: 6,
    maxChunksPerFile: 2,
  });
  const harlowHits = covered.hits.filter(
    (h) => h.file.fileId === "file_harlow",
  );
  const northgateHits = covered.hits.filter(
    (h) => h.file.fileId === "file_northgate",
  );
  assert.ok(harlowHits.length <= 2, "Harlow must be capped at 2 chunks");
  assert.equal(northgateHits.length, 1, "Northgate must still be represented");
  assert.deepEqual(covered.missingFileIds, ["file_minutes"]);

  // Irrelevant query drops everything instead of returning normalized fake 1.0 hits.
  const irrelevant = search.searchWithCoverage("astronomy telescope nebula", {
    fileIds: new Set(["file_harlow", "file_northgate"]),
    limit: 4,
    queryVector: {
      model: "local-embed",
      vector: new Float32Array([1, 0]),
    },
  });
  assert.equal(irrelevant.hits.length, 0);
  assert.deepEqual([...irrelevant.missingFileIds].sort(), [
    "file_harlow",
    "file_northgate",
  ]);

  // Low cosine similarity (< 0.2) is filtered out by the absolute floor.
  search.setVectors(
    "local-embed",
    ["file_minutes_c1"],
    [new Float32Array([0.1, 0.995])],
  );
  const weakVec = search.searchWithCoverage("zzzzunknownterm", {
    fileIds: new Set(["file_minutes"]),
    minCosineSimilarity: 0.2,
    queryVector: {
      model: "local-embed",
      vector: new Float32Array([1, 0]),
    },
  });
  assert.equal(weakVec.hits.length, 0);
  assert.deepEqual(weakVec.missingFileIds, ["file_minutes"]);
});
