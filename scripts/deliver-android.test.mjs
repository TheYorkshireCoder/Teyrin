import assert from "node:assert/strict";
import test from "node:test";

import {
  bumpGradleVersion,
  hasRequiredTeyrinIcons,
  parseAapt2Badging,
  parseApksignerCertSha256,
  parseGradleVersion,
  verifyApkUpgradeContract,
} from "./deliver-android.mjs";

const SAMPLE_GRADLE = `
android {
  defaultConfig {
    applicationId = "com.teyrin.companion"
    versionCode = 5
    versionName = "1.2.1"
  }
}
`;

const SAMPLE_BADGING = `
package: name='com.teyrin.companion' versionCode='6' versionName='1.2.2' platformBuildVersionName='16'
application-label:'Teyrin'
application: label='Teyrin' icon='res/mipmap-anydpi/ic_launcher.xml'
`;

const SAMPLE_CERT_SHA256 =
  "7ce873ffdaf2b6a99a30bb6319a7df560d1eecd0b7ea3f1afb182a5ad503c247";

const SAMPLE_APKSIGNER = `
Verifies
Verified using v2 scheme (APK Signature Scheme v2): true
Number of signers: 1
Signer #1 certificate DN: C=US, O=Android, CN=Android Debug
Signer #1 certificate SHA-256 digest: ${SAMPLE_CERT_SHA256}
`;

const SAMPLE_RESOURCES = `
    resource 0x7f080070 drawable/ic_launcher_background
    resource 0x7f080071 drawable/ic_launcher_foreground
    resource 0x7f08007b drawable/ic_teyrin_monochrome
    resource 0x7f0d0000 mipmap/ic_launcher
`;

test("parseGradleVersion and bumpGradleVersion increment past pinned version", () => {
  const parsed = parseGradleVersion(SAMPLE_GRADLE);
  assert.deepEqual(parsed, { versionCode: 5, versionName: "1.2.1" });

  const bumped = bumpGradleVersion(SAMPLE_GRADLE, 5);
  assert.equal(bumped.versionCode, 6);
  assert.equal(bumped.versionName, "1.2.2");
  assert.match(bumped.nextText, /versionCode = 6/u);
  assert.match(bumped.nextText, /versionName = "1\.2\.2"/u);

  const catchUp = bumpGradleVersion(SAMPLE_GRADLE, 9);
  assert.equal(catchUp.versionCode, 10);
  assert.equal(catchUp.versionName, "1.2.2");
});

test("parseAapt2Badging, parseApksignerCertSha256, and hasRequiredTeyrinIcons parse cleanly", () => {
  assert.deepEqual(parseAapt2Badging(SAMPLE_BADGING), {
    applicationId: "com.teyrin.companion",
    label: "Teyrin",
    versionCode: 6,
    versionName: "1.2.2",
  });
  assert.equal(parseApksignerCertSha256(SAMPLE_APKSIGNER), SAMPLE_CERT_SHA256);
  assert.deepEqual(hasRequiredTeyrinIcons(SAMPLE_RESOURCES), {
    missing: [],
    ok: true,
  });
});

test("verifyApkUpgradeContract accepts valid upgrade and fails closed on regressions", () => {
  const basePin = {
    expectedCertSha256: SAMPLE_CERT_SHA256,
    lastDeliveredVersionCode: 5,
  };
  const validBadging = parseAapt2Badging(SAMPLE_BADGING);

  const ok = verifyApkUpgradeContract({
    badging: validBadging,
    certSha256: SAMPLE_CERT_SHA256,
    pin: basePin,
    resourcesOutput: SAMPLE_RESOURCES,
  });
  assert.equal(ok.versionCode, 6);
  assert.equal(ok.applicationId, "com.teyrin.companion");

  assert.throws(
    () =>
      verifyApkUpgradeContract({
        badging: {
          ...validBadging,
          applicationId: "com.teyrin.companion.preview",
        },
        certSha256: SAMPLE_CERT_SHA256,
        pin: basePin,
        resourcesOutput: SAMPLE_RESOURCES,
      }),
    /preview/iu,
  );

  assert.throws(
    () =>
      verifyApkUpgradeContract({
        badging: validBadging,
        certSha256: "0".repeat(64),
        pin: basePin,
        resourcesOutput: SAMPLE_RESOURCES,
      }),
    /mismatched key/iu,
  );

  assert.throws(
    () =>
      verifyApkUpgradeContract({
        badging: { ...validBadging, versionCode: 5 },
        certSha256: SAMPLE_CERT_SHA256,
        pin: basePin,
        resourcesOutput: SAMPLE_RESOURCES,
      }),
    /not higher than last delivered/iu,
  );

  assert.throws(
    () =>
      verifyApkUpgradeContract({
        badging: validBadging,
        certSha256: SAMPLE_CERT_SHA256,
        pin: basePin,
        resourcesOutput:
          "mipmap/ic_launcher\ndrawable/ic_launcher_foreground\n",
      }),
    /missing Teyrin launcher icon/iu,
  );
});
