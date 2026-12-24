import assert from "node:assert/strict";
import test from "node:test";

import type { ApprovedEndpointProfileV2 } from "@teyrin/contracts";

import { providerDestinationDigestV1 } from "./provider-destination-digest-v1.js";

const approvedProfile: ApprovedEndpointProfileV2 = {
  dataHandling: {
    acceptedClassifications: ["public", "internal", "confidential"],
    local: false,
    residencies: ["gb", "eu"],
    zeroRetention: true,
  },
  endpoint: "https://provider.example/v1/chat/completions",
  id: "provider_profile_1",
  kind: "approved_provider",
  permittedModels: ["model-b", "model-a"],
  trustPolicy: "approved",
};

test("provider destination digest is canonical and changes with trust-relevant fields", () => {
  const first = providerDestinationDigestV1({
    model: "model-a",
    profile: approvedProfile,
    providerId: "provider_1",
  });
  const reordered = providerDestinationDigestV1({
    model: "model-a",
    profile: {
      ...approvedProfile,
      dataHandling: {
        ...approvedProfile.dataHandling,
        acceptedClassifications: ["confidential", "internal", "public"],
        residencies: ["eu", "gb"],
      },
      permittedModels: ["model-a", "model-b"],
    },
    providerId: "provider_1",
  });
  const changed = providerDestinationDigestV1({
    model: "model-b",
    profile: approvedProfile,
    providerId: "provider_1",
  });
  assert.match(first, /^[a-f0-9]{64}$/u);
  assert.equal(reordered, first);
  assert.equal(
    providerDestinationDigestV1({
      model: "model-a",
      profile: {
        ...approvedProfile,
        permittedModels: [
          ...approvedProfile.permittedModels,
          "unrelated-model",
        ],
      },
      providerId: "provider_1",
    }),
    first,
  );
  assert.notEqual(changed, first);
});

test("generic destination digest requires the exact approved configuration", () => {
  const generic: ApprovedEndpointProfileV2 = {
    ...approvedProfile,
    id: "generic_profile_1",
    kind: "generic_openai_compatible",
    trustPolicy: "explicit_founder_opt_in",
  };
  assert.throws(
    () =>
      providerDestinationDigestV1({
        model: "model-a",
        profile: generic,
        providerId: "generic_provider",
      }),
    /configuration digest/u,
  );
  assert.notEqual(
    providerDestinationDigestV1({
      genericConfigurationDigest: "a".repeat(64),
      model: "model-a",
      profile: generic,
      providerId: "generic_provider",
    }),
    providerDestinationDigestV1({
      genericConfigurationDigest: "b".repeat(64),
      model: "model-a",
      profile: generic,
      providerId: "generic_provider",
    }),
  );
});
