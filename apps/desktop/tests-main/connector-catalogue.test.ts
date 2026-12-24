import assert from "node:assert/strict";
import test from "node:test";

import {
  assertConnectorDefinitionMatchesManifestV1,
  assertConnectorDefinitionV1,
  type ConnectionCapabilityManifestV1,
} from "@teyrin/contracts";

import {
  CONNECTOR_CATALOGUE_V1,
  connectorDefinitionFor,
} from "../src/main/connector-catalogue.js";

test("every catalogue entry is a valid, truthful presentation record", () => {
  assert.ok(CONNECTOR_CATALOGUE_V1.length >= 6);
  for (const definition of CONNECTOR_CATALOGUE_V1) {
    assertConnectorDefinitionV1(definition);
    // A store entry that only lists what it can read, without the matching
    // refusals, would understate the boundary to the person granting it.
    assert.ok(
      definition.cannotDo.length >= 3,
      `${definition.displayName} must disclose its refusals`,
    );
  }
  const providers = CONNECTOR_CATALOGUE_V1.map((item) => item.provider);
  assert.equal(new Set(providers).size, providers.length);
});

test("presentation cannot claim a capability its manifest does not grant", () => {
  const definition = connectorDefinitionFor("github");
  assert.ok(definition);
  const manifest = {
    allowedMethods: ["github.repository.snapshot"],
    contractVersion: "2026-08-14",
    dataClasses: ["repository_content"],
    deniedCapabilities: ["github.push", "github.merge"],
    id: "manifest_github_read_v1",
    limits: { maxItemsPerRequest: 1, maxResponseBytes: 1, timeoutMs: 1 },
    manifestHash: "hash",
    provider: "github",
    resourceKinds: ["github_repository"],
    reviewedAt: "2026-08-14T00:00:00.000Z",
  } as unknown as ConnectionCapabilityManifestV1;

  assert.doesNotThrow(() =>
    assertConnectorDefinitionMatchesManifestV1(definition, manifest),
  );

  // Describing a different manifest, or a provider the manifest does not
  // cover, is a build failure rather than a quietly widened permission.
  assert.throws(() =>
    assertConnectorDefinitionMatchesManifestV1(definition, {
      ...manifest,
      id: "manifest_something_else_v1",
    }),
  );
  assert.throws(() =>
    assertConnectorDefinitionMatchesManifestV1(definition, {
      ...manifest,
      provider: "supabase",
    } as unknown as ConnectionCapabilityManifestV1),
  );
  assert.throws(() =>
    assertConnectorDefinitionMatchesManifestV1(
      { ...definition, cannotDo: ["Only one refusal"] },
      {
        ...manifest,
        deniedCapabilities: ["a", "b", "c", "d"],
      } as unknown as ConnectionCapabilityManifestV1,
    ),
  );
});

test("availability tracks whether an adapter actually exists", () => {
  // The invariant rather than a snapshot of today's providers: an offered
  // connector names the compiled manifest that backs it, and one without a
  // manifest must not offer a button that cannot work.
  for (const definition of CONNECTOR_CATALOGUE_V1) {
    assert.equal(
      definition.available,
      definition.manifestId !== undefined,
      `${definition.displayName} availability disagrees with its manifest`,
    );
  }
});

test("a malformed definition is rejected", () => {
  const base = connectorDefinitionFor("cloudflare");
  assert.ok(base);
  assert.throws(() => assertConnectorDefinitionV1({ ...base, canRead: [] }));
  assert.throws(() =>
    assertConnectorDefinitionV1({ ...base, category: "invented" }),
  );
  assert.throws(() =>
    assertConnectorDefinitionV1({ ...base, displayName: " padded " }),
  );
  assert.throws(() =>
    assertConnectorDefinitionV1({ ...base, contractVersion: "1999-01-01" }),
  );
});

test("no provider requires another provider's denials", () => {
  // A stray edit once put Notion's denials into Sentry's required list, so
  // every manifest failed to register and clicking any connector errored with
  // a message about a different provider entirely.
  for (const definition of CONNECTOR_CATALOGUE_V1) {
    const foreign = definition.cannotDo.filter((entry) =>
      /^(cloudflare|github|google|microsoft|notion|sentry|supabase)\./u.test(
        entry,
      ),
    );
    assert.deepEqual(
      foreign,
      [],
      `${definition.displayName} lists a namespaced capability in user-facing copy`,
    );
  }
});

test("every connector with an adapter is offered, and only those", () => {
  const available = CONNECTOR_CATALOGUE_V1.filter((item) => item.available).map(
    (item) => item.provider,
  );
  // Sentry and Notion have adapters now, so advertising them as unavailable
  // would understate what Teyrin can do.
  assert.deepEqual([...available].sort(), [
    "cloudflare",
    "github",
    "google",
    "microsoft",
    "notion",
    "sentry",
    "supabase",
  ]);
});
