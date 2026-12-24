import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  WEB_RESEARCH_V1_CONTRACT_VERSION,
  assertWebFetchArgumentsV1,
  assertWebFetchResultV1,
  assertWebSearchArgumentsV1,
  assertWebSearchOptionsV1,
  assertWebSearchResultV1,
} from "./web-research-v1.js";

const search = { query: "current public topic" } as const;

function hash(): string {
  return "a".repeat(64);
}

test("validates bounded query-only search and resultId-or-url fetch arguments", () => {
  assert.doesNotThrow(() => assertWebSearchArgumentsV1(search));
  assert.doesNotThrow(() =>
    assertWebFetchArgumentsV1({ resultId: "web_result_1" }),
  );
  assert.doesNotThrow(() =>
    assertWebFetchArgumentsV1({ url: "https://example.com/article" }),
  );
  assert.doesNotThrow(() =>
    assertWebFetchArgumentsV1({ pageUrl: "https://example.com/article" }),
  );
  assert.throws(() =>
    assertWebFetchArgumentsV1({
      pageUrl: "https://example.com/a",
      url: "https://example.com/b",
    }),
  );
  assert.throws(() => assertWebFetchArgumentsV1({}));
  assert.throws(() =>
    assertWebFetchArgumentsV1({ url: "http://example.com/article" }),
  );
  assert.throws(() =>
    assertWebFetchArgumentsV1({ url: "https://user:pass@example.com/article" }),
  );
  assert.throws(() =>
    assertWebSearchArgumentsV1({
      basisRefs: [{ end: 4, source: "user_prompt", start: 0 }],
      query: search.query,
    }),
  );
  assert.throws(() =>
    assertWebFetchArgumentsV1({
      resultId: "web_result_1",
      url: "https://example.com",
    }),
  );
});

test("rejects oversized queries and unsafe search options", () => {
  assert.throws(() => assertWebSearchArgumentsV1({ query: "x".repeat(1_001) }));
  assert.throws(() =>
    assertWebSearchArgumentsV1({
      domains: ["not a domain"],
      query: search.query,
    }),
  );
  assert.throws(() =>
    assertWebSearchOptionsV1({ domains: [], maxResults: 11 }),
  );
  assert.throws(() =>
    assertWebSearchArgumentsV1({
      query: search.query,
      extra: "x".repeat(4_096),
    }),
  );
});

test("validates versioned safe search and fetch result shapes", () => {
  assert.doesNotThrow(() =>
    assertWebSearchResultV1({
      contractVersion: WEB_RESEARCH_V1_CONTRACT_VERSION,
      resultId: "web_result_1",
      snippet: "A public result.",
      sourceId: "web_source_1",
      title: "Example",
      versionId: "web_version_1",
    }),
  );
  assert.doesNotThrow(() =>
    assertWebFetchResultV1({
      content: "Public content.",
      contentHash: hash(),
      contractVersion: WEB_RESEARCH_V1_CONTRACT_VERSION,
      contentType: "text/plain",
      extractionVersion: "readable-html-v1",
      kind: "fetched_public_source",
      rawContentHash: hash(),
      resultId: "web_result_1",
      sourceId: "web_source_1",
      title: "Example",
      truncated: false,
      versionId: "web_version_1",
    }),
  );
  assert.throws(() =>
    assertWebFetchResultV1({
      content: "Public content.",
      contentHash: hash(),
      contractVersion: WEB_RESEARCH_V1_CONTRACT_VERSION,
      kind: "fetched_public_source",
      resultId: "web_result_1",
      sourceId: "web_source_1",
      title: "Example",
      versionId: "web_version_1",
    }),
  );
});

test("published web schemas preserve strict query and opaque-result contracts", () => {
  const schema = JSON.parse(
    readFileSync(
      new URL("../schemas/web-research-v1.schema.json", import.meta.url),
      "utf8",
    ),
  ) as {
    readonly oneOf?: readonly {
      readonly additionalProperties?: boolean;
      readonly properties?: Readonly<Record<string, unknown>>;
      readonly required?: readonly string[];
    }[];
  };
  assert.equal(schema.oneOf?.length, 2);
  assert.equal(
    schema.oneOf?.every((branch) => branch.additionalProperties === false),
    true,
  );
  const searchBranch = schema.oneOf?.find((branch) =>
    Boolean(branch.properties?.query),
  );
  assert.deepEqual(searchBranch?.required, ["query"]);
  assert.equal(searchBranch?.properties?.basisRefs, undefined);
  const researchSchema = JSON.parse(
    readFileSync(
      new URL("../schemas/research-request.schema.json", import.meta.url),
      "utf8",
    ),
  ) as { readonly properties?: Readonly<Record<string, unknown>> };
  assert.ok(researchSchema.properties?.["domains"]);
  assert.ok(researchSchema.properties?.["recencyDays"]);
});
