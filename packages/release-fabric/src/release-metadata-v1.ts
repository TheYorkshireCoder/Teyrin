import {
  assertBoolean,
  assertExactKeys,
  assertIdentifier,
  assertOneOf,
  assertText,
  assertTimestamp,
  requireRecord,
} from "./validation.js";

/*
 * Release preparation, store metadata and regulatory answers.
 *
 * Teyrin never invents privacy declarations, data-safety forms, age ratings,
 * export compliance, encryption, advertising or content-rights answers. It
 * records the owner's own confirmations, lists what is missing, validates
 * screenshot dimensions and refuses an external store submission while any
 * required answer is outstanding.
 */

export const RELEASE_METADATA_V1_CONTRACT_VERSION = "2026-12-07" as const;

export type RegulatoryEncryptionV1 =
  | "exempt"
  | "not_encrypted"
  | "uses_encryption";

export interface RegulatoryAnswersV1 {
  readonly advertisingConfirmed: boolean;
  readonly ageRating?: string;
  readonly confirmedAt?: string;
  readonly contentRightsConfirmed: boolean;
  readonly contractVersion: typeof RELEASE_METADATA_V1_CONTRACT_VERSION;
  readonly dataSafetyConfirmed: boolean;
  readonly encryptionDeclaration?: RegulatoryEncryptionV1;
  readonly exportComplianceConfirmed: boolean;
  readonly privacyPolicyUrl?: string;
  readonly projectId: string;
}

export interface ReleaseMetadataV1 {
  readonly contractVersion: typeof RELEASE_METADATA_V1_CONTRACT_VERSION;
  readonly fullDescription?: string;
  readonly keywords?: readonly string[];
  readonly locale: string;
  readonly privacyPolicyUrl?: string;
  readonly releaseNotes: string;
  readonly shortDescription?: string;
  readonly supportUrl?: string;
  readonly title: string;
}

export interface ScreenshotAssetV1 {
  readonly fileName: string;
  readonly height: number;
  readonly relativePath: string;
  readonly valid: boolean;
  readonly reason?: string;
  readonly width: number;
}

export interface ReleaseReadinessCheckV1 {
  readonly code: string;
  readonly detail: string;
  readonly status: "failed" | "passed" | "warning";
}

export interface ReleaseReadinessV1 {
  readonly checks: readonly ReleaseReadinessCheckV1[];
  readonly contractVersion: typeof RELEASE_METADATA_V1_CONTRACT_VERSION;
  readonly missingRegulatory: readonly string[];
  readonly ready: boolean;
}

export const REGULATORY_LABELS: Readonly<Record<string, string>> = {
  advertising: "Advertising / ads declaration",
  age_rating: "Age rating",
  content_rights: "Content rights declaration",
  data_safety: "Data safety form",
  encryption: "Encryption / export declaration",
  export_compliance: "Export compliance",
  privacy_policy: "Privacy policy URL",
};

export function createRegulatoryAnswers(
  input: Omit<
    RegulatoryAnswersV1,
    "contractVersion" | "confirmedAt"
  > & { readonly confirmedAt?: string },
): RegulatoryAnswersV1 {
  const answers: RegulatoryAnswersV1 = {
    ...input,
    contractVersion: RELEASE_METADATA_V1_CONTRACT_VERSION,
    ...(input.confirmedAt ? { confirmedAt: input.confirmedAt } : {}),
  };
  assertRegulatoryAnswersV1(answers);
  return answers;
}

export function assertRegulatoryAnswersV1(
  value: unknown,
): asserts value is RegulatoryAnswersV1 {
  const record = requireRecord(value, "Regulatory answers");
  assertExactKeys(
    record,
    [
      "advertisingConfirmed",
      "ageRating",
      "confirmedAt",
      "contentRightsConfirmed",
      "contractVersion",
      "dataSafetyConfirmed",
      "encryptionDeclaration",
      "exportComplianceConfirmed",
      "privacyPolicyUrl",
      "projectId",
    ],
    "Regulatory answers",
  );
  if (record["contractVersion"] !== RELEASE_METADATA_V1_CONTRACT_VERSION) {
    throw new TypeError("Unsupported regulatory-answers contract.");
  }
  assertIdentifier(record["projectId"], "Regulatory answers project id");
  for (const key of [
    "advertisingConfirmed",
    "contentRightsConfirmed",
    "dataSafetyConfirmed",
    "exportComplianceConfirmed",
  ] as const) {
    assertBoolean(record[key], `Regulatory ${key}`);
  }
  if (record["confirmedAt"] !== undefined) {
    assertTimestamp(record["confirmedAt"], "Regulatory confirmation time");
  }
  if (record["ageRating"] !== undefined) {
    assertText(record["ageRating"], "Age rating", 64);
  }
  if (record["privacyPolicyUrl"] !== undefined) {
    const url = assertText(record["privacyPolicyUrl"], "Privacy policy URL", 2_000);
    if (!/^https:\/\//u.test(url)) {
      throw new TypeError("The privacy policy URL must use HTTPS.");
    }
  }
  if (record["encryptionDeclaration"] !== undefined) {
    assertOneOf(
      record["encryptionDeclaration"],
      ["exempt", "not_encrypted", "uses_encryption"],
      "Encryption declaration",
    );
  }
}

/** What still needs the owner's own answer, in plain English. */
export function missingRegulatoryRequirements(
  answers: RegulatoryAnswersV1 | undefined,
): readonly string[] {
  if (!answers) return Object.keys(REGULATORY_LABELS);
  const missing: string[] = [];
  if (!answers.privacyPolicyUrl) missing.push("privacy_policy");
  if (!answers.dataSafetyConfirmed) missing.push("data_safety");
  if (!answers.ageRating) missing.push("age_rating");
  if (!answers.exportComplianceConfirmed) missing.push("export_compliance");
  if (!answers.encryptionDeclaration) missing.push("encryption");
  if (!answers.advertisingConfirmed) missing.push("advertising");
  if (!answers.contentRightsConfirmed) missing.push("content_rights");
  return missing;
}

/** Validates screenshot pixels for the destination's usual store rules. */
export function validateScreenshotDimensions(
  platform: "android" | "ios" | "other",
  width: number,
  height: number,
): { readonly reason?: string; readonly valid: boolean } {
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width < 320 ||
    height < 320 ||
    width > 4_096 ||
    height > 4_096
  ) {
    return {
      reason: "Screenshots must be between 320 and 4096 pixels on each side.",
      valid: false,
    };
  }
  const portrait = height >= width;
  const ratio = portrait ? height / width : width / height;
  if (ratio > 2.4) {
    return {
      reason:
        "The aspect ratio is taller/wider than the stores accept (maximum 2.4:1).",
      valid: false,
    };
  }
  if (platform === "ios" && (width < 640 || height < 640)) {
    return { reason: "iOS screenshots need at least 640 px per side.", valid: false };
  }
  return { valid: true };
}

/** Reads PNG/JPEG pixel dimensions without an image library. */
export function imageDimensions(
  bytes: Uint8Array,
): { readonly height: number; readonly width: number } | undefined {
  if (
    bytes.length >= 24 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return { height: view.getUint32(20), width: view.getUint32(16) };
  }
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < bytes.length) {
      if (bytes[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      const marker = bytes[offset + 1]!;
      if (marker === 0xd8 || marker === 0xd9) {
        offset += 2;
        continue;
      }
      const length = (bytes[offset + 2]! << 8) + bytes[offset + 3]!;
      if (
        (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) &&
        offset + 9 < bytes.length
      ) {
        const height = (bytes[offset + 5]! << 8) + bytes[offset + 6]!;
        const width = (bytes[offset + 7]! << 8) + bytes[offset + 8]!;
        return { height, width };
      }
      if (length < 2) return undefined;
      offset += 2 + length;
    }
  }
  return undefined;
}

export function assertReleaseMetadataV1(
  value: unknown,
): asserts value is ReleaseMetadataV1 {
  const record = requireRecord(value, "Release metadata");
  assertExactKeys(
    record,
    [
      "contractVersion",
      "fullDescription",
      "keywords",
      "locale",
      "privacyPolicyUrl",
      "releaseNotes",
      "shortDescription",
      "supportUrl",
      "title",
    ],
    "Release metadata",
  );
  if (record["contractVersion"] !== RELEASE_METADATA_V1_CONTRACT_VERSION) {
    throw new TypeError("Unsupported release-metadata contract.");
  }
  assertText(record["locale"], "Metadata locale", 32);
  assertText(record["title"], "Metadata title", 120);
  assertText(record["releaseNotes"], "Release notes", 8_000);
  for (const key of ["shortDescription", "fullDescription", "supportUrl", "privacyPolicyUrl"] as const) {
    if (record[key] !== undefined) assertText(record[key], `Metadata ${key}`, 8_000);
  }
  if (record["keywords"] !== undefined) {
    if (!Array.isArray(record["keywords"]) || record["keywords"].length > 100) {
      throw new TypeError("Metadata keywords are invalid.");
    }
    for (const keyword of record["keywords"]) {
      assertText(keyword, "Metadata keyword", 100);
    }
  }
}
