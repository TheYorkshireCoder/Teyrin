import type { BuildArtifactMetadataV1 } from "@teyrin/release-fabric";

/*
 * Independent artifact inspection.
 *
 * Filenames and profile metadata are not proof. Where the platform tooling is
 * available, Teyrin reads the artifact itself:
 *
 *  - Android APK/AAB: aapt2/apkanalyzer for package id, version code/name and
 *    native architecture, then apksigner for the signing certificate.
 *  - macOS DMG: hdiutil validates the image; signing remains unknown unless the
 *    owner's codesign tooling is used on a mounted app.
 *  - Everything else: explicitly unknown rather than guessed.
 *
 * When a tool is missing, the result says so. It never invents metadata.
 */

export interface ArtifactInspectionV1 {
  readonly available: boolean;
  readonly detail: string;
  readonly metadata?: BuildArtifactMetadataV1;
  readonly metadataVerified: boolean;
  readonly signingVerified: boolean;
}

export interface ArtifactInspectionInputV1 {
  readonly expectedApplicationId?: string;
  readonly expectedCertificateSha256?: string;
  readonly expectedVersionCode?: string;
  readonly expectedVersionName?: string;
  readonly fileName: string;
  readonly path: string;
  readonly platform: string;
  readonly strictExpectations?: boolean;
  run(command: string): Promise<{ exitCode: number; output: string }>;
}

export async function inspectArtifactWithHostTools(
  input: ArtifactInspectionInputV1,
): Promise<ArtifactInspectionV1> {
  const lower = input.fileName.toLowerCase();
  if (input.platform === "android" && /\.(apk|aab)$/u.test(lower)) {
    return inspectAndroid(input, lower.endsWith(".aab"));
  }
  if (input.platform === "ios" && lower.endsWith(".ipa")) {
    return inspectIosIpa(input);
  }
  if (input.platform === "macos" && lower.endsWith(".dmg")) {
    const result = await input.run(
      `hdiutil imageinfo ${shellQuote(input.path)} >/dev/null 2>&1 && echo valid`,
    );
    return {
      available: result.exitCode === 0,
      detail:
        result.exitCode === 0
          ? "hdiutil validated the DMG container. Code signing was not inspected."
          : "hdiutil could not validate the DMG.",
      metadataVerified: result.exitCode === 0,
      signingVerified: false,
    };
  }
  if (input.platform === "web") {
    return {
      available: true,
      detail: "A web deployment has no binary package metadata to inspect.",
      metadataVerified: true,
      signingVerified: true,
    };
  }
  return {
    available: false,
    detail:
      "No independent metadata inspector is available for this artifact type.",
    metadataVerified: false,
    signingVerified: false,
  };
}

async function inspectAndroid(
  input: ArtifactInspectionInputV1,
  isBundle: boolean,
): Promise<ArtifactInspectionV1> {
  const tool =
    'AAPT="$(command -v aapt2 2>/dev/null || true)"; ' +
    'if [ -z "$AAPT" ]; then AAPT="$(ls /opt/homebrew/share/android-commandlinetools/build-tools/*/aapt2 2>/dev/null | tail -1)"; fi; ' +
    'if [ -z "$AAPT" ]; then AAPT="$(ls "$HOME/Library/Android/sdk/build-tools/"*/aapt2 2>/dev/null | tail -1)"; fi; ' +
    'if [ -z "$AAPT" ]; then echo "AAPT_MISSING"; exit 3; fi; ';
  const entry = isBundle ? "base/manifest/AndroidManifest.xml" : "";
  const dump = isBundle
    ? `${tool}"$AAPT" dump xmltree ${shellQuote(input.path)} --file ${entry} 2>&1`
    : `${tool}"$AAPT" dump badging ${shellQuote(input.path)} 2>&1`;
  const metadataResult = await input.run(dump);
  if (metadataResult.exitCode !== 0) {
    return {
      available: false,
      detail: `Android metadata inspection was unavailable: ${metadataResult.output.slice(0, 200)}`,
      metadataVerified: false,
      signingVerified: false,
    };
  }
  const metadata = isBundle
    ? parseBundleManifest(metadataResult.output)
    : parseBadging(metadataResult.output);
  if (!metadata.applicationId) {
    return {
      available: false,
      detail:
        "The Android manifest was read but the application id could not be established.",
      metadataVerified: false,
      signingVerified: false,
    };
  }
  let signingCertificateSha256: string | undefined;
  let signatureVerified = false;
  if (!isBundle) {
    const signer =
      'SIGNER="$(command -v apksigner 2>/dev/null || true)"; ' +
      'if [ -z "$SIGNER" ]; then SIGNER="$(ls /opt/homebrew/share/android-commandlinetools/build-tools/*/apksigner 2>/dev/null | tail -1)"; fi; ' +
      'if [ -z "$SIGNER" ]; then SIGNER="$(ls "$HOME/Library/Android/sdk/build-tools/"*/apksigner 2>/dev/null | tail -1)"; fi; ' +
      `if [ -z "$SIGNER" ]; then echo "SIGNER_MISSING"; exit 3; fi; "$SIGNER" verify --print-certs ${shellQuote(input.path)} 2>&1`;
    const signResult = await input.run(signer);
    if (signResult.exitCode === 0) {
      const match = /certificate SHA-256 digest:\s*([a-fA-F0-9]{64})/u.exec(
        signResult.output,
      );
      if (match?.[1]) {
        signingCertificateSha256 = match[1].toLowerCase();
        signatureVerified = true;
      }
    }
  } else {
    // Verify .aab upload-key signature via jarsigner; never assume an AAB is signed.
    const jarVerify = `if ! command -v jarsigner >/dev/null 2>&1; then echo "JARSIGNER_MISSING"; exit 3; fi; jarsigner -verify -verbose -certs ${shellQuote(input.path)} 2>&1`;
    const signResult = await input.run(jarVerify);
    if (
      signResult.exitCode === 0 &&
      /jar verified/iu.test(signResult.output) &&
      !/jar is unsigned/iu.test(signResult.output)
    ) {
      signatureVerified = true;
      const certMatch =
        /SHA-?256:\s*([0-9a-fA-F]{2}(?::[0-9a-fA-F]{2}){31})/u.exec(
          signResult.output,
        );
      if (certMatch?.[1]) {
        signingCertificateSha256 = certMatch[1]
          .replace(/:/gu, "")
          .toLowerCase();
      }
    }
  }
  const withSigning: BuildArtifactMetadataV1 = {
    ...metadata,
    ...(signingCertificateSha256 ? { signingCertificateSha256 } : {}),
  };
  const missingStrictExpectation =
    input.strictExpectations === true &&
    (!input.expectedApplicationId || !input.expectedVersionName);
  const appIdMatches =
    !missingStrictExpectation &&
    (!input.expectedApplicationId ||
      input.expectedApplicationId === metadata.applicationId);
  const versionMatches =
    !missingStrictExpectation &&
    (!input.expectedVersionName ||
      input.expectedVersionName === metadata.versionName);
  const versionCodeMatches =
    !input.expectedVersionCode ||
    !metadata.versionCode ||
    input.expectedVersionCode === metadata.versionCode;
  const certMatches =
    !input.expectedCertificateSha256 ||
    (signingCertificateSha256 !== undefined &&
      signingCertificateSha256.toLowerCase() ===
        input.expectedCertificateSha256.toLowerCase());
  const metadataVerified = appIdMatches && versionMatches && versionCodeMatches;
  const signingVerified = signatureVerified && certMatches;
  return {
    available: true,
    detail: metadataVerified
      ? `Android artifact identifies as ${metadata.applicationId} ${metadata.versionName ?? ""} (${metadata.versionCode ?? "?"})${signingCertificateSha256 ? `, signing certificate ${signingCertificateSha256.slice(0, 16)}…` : signingVerified ? ", signature verified" : ", unsigned or signature unverified"}.`
      : `Android artifact metadata does not match the expected application/version (found ${metadata.applicationId} ${metadata.versionName ?? "?"} code ${metadata.versionCode ?? "?"}).`,
    metadata: withSigning,
    metadataVerified,
    signingVerified,
  };
}

async function inspectIosIpa(
  input: ArtifactInspectionInputV1,
): Promise<ArtifactInspectionV1> {
  const plistCmd =
    `PLIST="$(unzip -Z1 ${shellQuote(input.path)} 2>/dev/null | grep -E '^Payload/[^/]+\\.app/Info\\.plist$' | head -1)"; ` +
    `if [ -z "$PLIST" ]; then echo "IPA_PLIST_MISSING"; exit 3; fi; ` +
    `unzip -p ${shellQuote(input.path)} "$PLIST" | plutil -convert json -o - - 2>&1`;
  const result = await input.run(plistCmd);
  if (result.exitCode !== 0) {
    return {
      available: false,
      detail: "iOS IPA metadata inspection tools were unavailable.",
      metadataVerified: false,
      signingVerified: false,
    };
  }
  try {
    const parsed = JSON.parse(result.output) as Record<string, unknown>;
    const applicationId =
      typeof parsed["CFBundleIdentifier"] === "string"
        ? parsed["CFBundleIdentifier"]
        : undefined;
    const versionName =
      typeof parsed["CFBundleShortVersionString"] === "string"
        ? parsed["CFBundleShortVersionString"]
        : undefined;
    const versionCode =
      typeof parsed["CFBundleVersion"] === "string"
        ? parsed["CFBundleVersion"]
        : undefined;
    if (!applicationId) {
      return {
        available: false,
        detail: "iOS IPA Info.plist did not contain CFBundleIdentifier.",
        metadataVerified: false,
        signingVerified: false,
      };
    }
    const appIdMatches =
      !input.expectedApplicationId ||
      input.expectedApplicationId === applicationId;
    const versionMatches =
      !input.expectedVersionName || input.expectedVersionName === versionName;
    const buildMatches =
      !input.expectedVersionCode ||
      !versionCode ||
      input.expectedVersionCode === versionCode;
    const metadataVerified = appIdMatches && versionMatches && buildMatches;
    return {
      available: true,
      detail: metadataVerified
        ? `iOS IPA identifies as ${applicationId} ${versionName ?? ""} (${versionCode ?? "?"}). Code signing was not independently verified.`
        : `iOS IPA metadata does not match the expected bundle/version (found ${applicationId} ${versionName ?? "?"} build ${versionCode ?? "?"}).`,
      metadata: {
        applicationId,
        ...(versionCode ? { versionCode } : {}),
        ...(versionName ? { versionName } : {}),
      },
      metadataVerified,
      signingVerified: false,
    };
  } catch {
    return {
      available: false,
      detail: "iOS IPA Info.plist could not be parsed.",
      metadataVerified: false,
      signingVerified: false,
    };
  }
}

function parseBadging(output: string): BuildArtifactMetadataV1 {
  const packageMatch =
    /package:\s*name='([^']+)'\s+versionCode='([^']+)'\s+versionName='([^']*)'/u.exec(
      output,
    );
  const native = /native-code:\s*'([^']+)'/u.exec(output);
  return {
    ...(packageMatch?.[1] ? { applicationId: packageMatch[1] } : {}),
    ...(packageMatch?.[2] ? { versionCode: packageMatch[2] } : {}),
    ...(packageMatch?.[3] ? { versionName: packageMatch[3] } : {}),
    ...(native?.[1] ? { architecture: native[1] } : {}),
  };
}

function parseBundleManifest(output: string): BuildArtifactMetadataV1 {
  const packageMatch = /package="([^"]+)"/u.exec(output);
  const versionCode =
    /versionCode(?:\(0x[0-9a-f]+\))?=\(?type=0x[0-9a-f]+\)?0x([0-9a-f]+)/iu.exec(
      output,
    );
  const versionName = /versionName(?:\(0x[0-9a-f]+\))?="([^"]*)"/u.exec(output);
  const code = versionCode?.[1];
  return {
    ...(packageMatch?.[1] ? { applicationId: packageMatch[1] } : {}),
    ...(code ? { versionCode: String(parseInt(code, 16)) } : {}),
    ...(versionName?.[1] ? { versionName: versionName[1] } : {}),
  };
}

function shellQuote(value: string): string {
  if (!/^[A-Za-z0-9_./:@+-]*$/u.test(value)) {
    return `'${value.replace(/'/gu, `'\\''`)}'`;
  }
  return value;
}
