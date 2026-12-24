import assert from "node:assert/strict";
import test from "node:test";

import {
  createRegulatoryAnswers,
  imageDimensions,
  missingRegulatoryRequirements,
  validateScreenshotDimensions,
} from "./release-metadata-v1.js";

const BASE = {
  advertisingConfirmed: true,
  ageRating: "12+",
  contentRightsConfirmed: true,
  dataSafetyConfirmed: true,
  encryptionDeclaration: "not_encrypted" as const,
  exportComplianceConfirmed: true,
  privacyPolicyUrl: "https://example.com/privacy",
  projectId: "project_1",
};

test("regulatory answers list every missing owner confirmation", () => {
  assert.deepEqual([...missingRegulatoryRequirements(undefined)].sort(), [
    "advertising",
    "age_rating",
    "content_rights",
    "data_safety",
    "encryption",
    "export_compliance",
    "privacy_policy",
  ]);
  const answers = createRegulatoryAnswers({
    ...BASE,
    ageRating: undefined,
    privacyPolicyUrl: undefined,
    confirmedAt: "2026-12-07T10:00:00.000Z",
  });
  assert.deepEqual(missingRegulatoryRequirements(answers), [
    "privacy_policy",
    "age_rating",
  ]);
  assert.deepEqual(missingRegulatoryRequirements(createRegulatoryAnswers(BASE)), []);
});

test("a plaintext privacy URL is refused rather than accepted", () => {
  assert.throws(
    () =>
      createRegulatoryAnswers({
        ...BASE,
        privacyPolicyUrl: "http://example.com/privacy",
      }),
    /HTTPS/iu,
  );
});

test("PNG and screenshot dimension validation is deterministic", () => {
  const png = new Uint8Array(24);
  png.set([0x89, 0x50, 0x4e, 0x47], 0);
  const view = new DataView(png.buffer);
  view.setUint32(16, 1242);
  view.setUint32(20, 2688);
  assert.deepEqual(imageDimensions(png), { height: 2688, width: 1242 });
  assert.deepEqual(validateScreenshotDimensions("ios", 1242, 2688), {
    valid: true,
  });
  assert.equal(validateScreenshotDimensions("ios", 200, 200).valid, false);
  assert.equal(validateScreenshotDimensions("android", 1080, 4000).valid, false);
});
