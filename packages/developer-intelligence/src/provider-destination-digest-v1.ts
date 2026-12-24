import { createHash } from "node:crypto";

import {
  assertApprovedEndpointProfileV2,
  type ApprovedEndpointProfileV2,
} from "@teyrin/contracts";
import { stableJson } from "@teyrin/local-state";

export interface ProviderDestinationBindingV1 {
  /** Required for a generic endpoint because its user-approved setup is mutable. */
  readonly genericConfigurationDigest?: string;
  readonly model: string;
  readonly profile: ApprovedEndpointProfileV2;
  readonly providerId: string;
}

const IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const MODEL_SLUG_PATTERN =
  /^(?:[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}|~[A-Za-z0-9][A-Za-z0-9._:/-]{0,158})$/u;
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;

/**
 * Hashes every trust-relevant part of a provider destination. A consent bound
 * to this digest cannot silently follow a changed endpoint, selected model,
 * retention assertion, residency claim, or generic endpoint configuration.
 */
export function providerDestinationDigestV1(
  binding: ProviderDestinationBindingV1,
): string {
  assertApprovedEndpointProfileV2(binding.profile);
  if (!IDENTIFIER_PATTERN.test(binding.providerId)) {
    throw new TypeError("Provider destination providerId is invalid.");
  }
  if (
    !MODEL_SLUG_PATTERN.test(binding.model) ||
    binding.model.includes("..") ||
    binding.model.includes("//")
  ) {
    throw new TypeError("Provider destination model is invalid.");
  }
  if (!binding.profile.permittedModels.includes(binding.model)) {
    throw new TypeError(
      "Provider destination model is not permitted by the endpoint profile.",
    );
  }
  if (binding.profile.kind === "generic_openai_compatible") {
    if (
      binding.genericConfigurationDigest === undefined ||
      !SHA256_PATTERN.test(binding.genericConfigurationDigest)
    ) {
      throw new TypeError(
        "Generic provider destinations require the exact approved configuration digest.",
      );
    }
  } else if (binding.genericConfigurationDigest !== undefined) {
    throw new TypeError(
      "Approved provider destinations cannot carry a generic configuration digest.",
    );
  }

  const endpoint = new URL(binding.profile.endpoint).toString();
  const canonical = {
    contractVersion: "provider-destination-digest/2026-08-22" as const,
    dataHandling: {
      acceptedClassifications: [
        ...binding.profile.dataHandling.acceptedClassifications,
      ].sort(),
      local: binding.profile.dataHandling.local,
      residencies: [...binding.profile.dataHandling.residencies].sort(),
      zeroRetention: binding.profile.dataHandling.zeroRetention,
    },
    endpoint,
    genericConfigurationDigest: binding.genericConfigurationDigest ?? null,
    kind: binding.profile.kind,
    model: binding.model,
    profileId: binding.profile.id,
    providerId: binding.providerId,
    trustPolicy: binding.profile.trustPolicy,
  };
  return createHash("sha256").update(stableJson(canonical)).digest("hex");
}
