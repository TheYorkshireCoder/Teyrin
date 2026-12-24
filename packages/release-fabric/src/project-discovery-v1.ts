import { createHash } from "node:crypto";

import {
  BUILD_PLATFORMS_V1,
  type BuildPlatformV1,
} from "./shared.js";
import {
  assertExactKeys,
  assertIdentifier,
  assertStringArray,
  assertText,
  requireRecord,
} from "./validation.js";

export type { BuildPlatformV1 } from "./shared.js";

/*
 * Intelligent project discovery.
 *
 * Given a bounded snapshot of a project's file listing plus the contents of the
 * configuration files Teyrin already knows how to read, this module works out
 * the technology stack, package manager, build and test scripts, target
 * platforms, versioning strategy, signing configuration, existing release
 * automation and store identifiers. It never runs a command, never touches the
 * network and never reads a secret: signing material is only recorded as a
 * reference so the owner can point Teyrin at the project's existing setup.
 *
 * Detection is deliberately conservative: a wrong stack would produce a wrong
 * build command, so an unknown framework is reported as "unknown" rather than
 * guessed.
 */

export const PROJECT_TOOLCHAIN_V1_CONTRACT_VERSION = "2026-12-06" as const;

export type ProjectFrameworkV1 =
  | "android-native"
  | "electron"
  | "expo"
  | "flutter"
  | "ios-native"
  | "node"
  | "react-native"
  | "web"
  | "unknown";

export type PackageManagerV1 =
  | "bun"
  | "cocoapods"
  | "gradle"
  | "none"
  | "npm"
  | "pnpm"
  | "swiftpm"
  | "yarn";

export type VersioningStrategyV1 =
  | "expo-app-config"
  | "gradle"
  | "semver-npm"
  | "xcode-project"
  | "unknown";

export type SigningKindV1 =
  | "android-keystore"
  | "apple-developer-id"
  | "ios-provisioning"
  | "none"
  | "windows-certificate";

export interface SigningConfigurationV1 {
  readonly kind: SigningKindV1;
  /** A project-relative path or settings key, never a secret value. */
  readonly reference: string;
  readonly description: string;
}

export interface ProjectBuildScriptV1 {
  readonly command: string;
  readonly name: string;
  readonly source: "gradle" | "package.json" | "profile" | "workflow";
}

export interface DeploymentPipelineV1 {
  readonly provider: "eas" | "fastlane" | "github_actions" | "other";
  readonly reference: string;
}

export interface StoreIdentifiersV1 {
  readonly androidApplicationId?: string;
  readonly expoSlug?: string;
  readonly iosBundleIdentifier?: string;
  readonly macosBundleIdentifier?: string;
  readonly windowsAppId?: string;
}

export interface RequiredToolV1 {
  readonly id: string;
  readonly reason: string;
}

export interface BuildEnvironmentGuidanceV1 {
  readonly action: string;
  readonly code:
    | "install_tool"
    | "remote_build"
    | "set_credential"
    | "use_macos"
    | "configure_signing";
  readonly detail: string;
  readonly severity: "blocking" | "warning";
}

export interface ProjectApplicationV1 {
  readonly buildCommands: readonly string[];
  readonly framework: ProjectFrameworkV1;
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly platforms: readonly BuildPlatformV1[];
  readonly testCommands: readonly string[];
}

export interface ProjectToolchainV1 {
  readonly applications?: readonly ProjectApplicationV1[];
  readonly buildScripts: readonly ProjectBuildScriptV1[];
  readonly configurationFiles: readonly string[];
  readonly contractVersion: typeof PROJECT_TOOLCHAIN_V1_CONTRACT_VERSION;
  readonly deploymentPipelines: readonly DeploymentPipelineV1[];
  readonly framework: ProjectFrameworkV1;
  readonly lockfile?: string;
  readonly packageManager: PackageManagerV1;
  readonly projectName: string;
  readonly releaseAutomation: readonly string[];
  readonly requiredTools: readonly RequiredToolV1[];
  readonly signingConfigurations: readonly SigningConfigurationV1[];
  readonly storeIdentifiers: StoreIdentifiersV1;
  readonly targetPlatforms: readonly BuildPlatformV1[];
  readonly testScripts: readonly ProjectBuildScriptV1[];
  readonly versioningStrategy: VersioningStrategyV1;
  readonly warnings: readonly string[];
}

export interface NestedProjectPackageV1 {
  /** Relative path of the nested package.json, e.g. "apps/desktop/package.json". */
  readonly path: string;
  readonly contents: string;
}

export interface ProjectDiscoveryInputV1 {
  /** Relative forward-slash paths, for example "android/app/build.gradle". */
  readonly paths: readonly string[];
  /** Contents of configuration files, keyed by relative path. */
  readonly contents?: Readonly<Record<string, string>>;
  /** Host platform, used only for build-environment guidance. */
  readonly hostPlatform?: "darwin" | "linux" | "win32";
  /**
   * Workspace applications inside a monorepo (for example Teyrin's own
   * `apps/desktop`). Their dependencies decide the shipped application's stack
   * and platforms even when the repository root is only a workspace shell.
   */
  readonly nestedPackages?: readonly NestedProjectPackageV1[];
}

const MAX_FILES = 50_000;
const MAX_CONFIG_BYTES = 512 * 1024;

interface PackageJsonShape {
  readonly build?: unknown;
  readonly dependencies?: Record<string, unknown>;
  readonly devDependencies?: Record<string, unknown>;
  readonly name?: unknown;
  readonly packageManager?: unknown;
  readonly scripts?: Record<string, unknown>;
  readonly version?: unknown;
}

/**
 * The complete discovery entry point. `contents` is what the desktop main
 * process already read (bounded, host-folder relative); discovery itself is
 * pure so it can be tested with fixtures and run from a sandbox.
 */
export function discoverProject(
  input: ProjectDiscoveryInputV1,
): ProjectToolchainV1 {
  if (input.paths.length > MAX_FILES) {
    throw new TypeError("Project discovery is limited to 50,000 paths.");
  }
  const paths = input.paths.map((path) =>
    path.replace(/\\/gu, "/").replace(/^\.\//u, ""),
  );
  const contents = input.contents ?? {};
  const warnings: string[] = [];
  const has = (path: string) => paths.includes(path);
  const hasPrefix = (prefix: string) =>
    paths.some((path) => path.startsWith(prefix));
  const hasSuffix = (suffix: string) =>
    paths.some((path) => path.endsWith(suffix));

  const packageJson = readJson<PackageJsonShape>(contents, "package.json", warnings);
  const appJson =
    readJson<Record<string, unknown>>(contents, "app.json", warnings) ??
    readJson<Record<string, unknown>>(contents, "app.config.json", warnings);
  const easJson = readJson<Record<string, unknown>>(contents, "eas.json", warnings);
  const dependencies = {
    ...(isStringRecord(packageJson?.devDependencies)
      ? packageJson!.devDependencies!
      : {}),
    ...(isStringRecord(packageJson?.dependencies)
      ? packageJson!.dependencies!
      : {}),
  };
  const scripts = isStringRecord(packageJson?.scripts)
    ? packageJson!.scripts!
    : {};

  const lockfile = has("pnpm-lock.yaml")
    ? "pnpm-lock.yaml"
    : has("yarn.lock")
      ? "yarn.lock"
      : has("bun.lockb") || has("bun.lock")
        ? "bun.lock"
        : has("package-lock.json")
          ? "package-lock.json"
          : undefined;

  const declaring = String(packageJson?.packageManager ?? "");
  const packageManager: PackageManagerV1 =
    declaring.startsWith("pnpm@") || lockfile === "pnpm-lock.yaml"
      ? "pnpm"
      : declaring.startsWith("yarn@") || lockfile === "yarn.lock"
        ? "yarn"
        : declaring.startsWith("bun@") || lockfile === "bun.lock"
          ? "bun"
          : has("package.json") || lockfile === "package-lock.json"
            ? "npm"
            : has("android/build.gradle") ||
                has("android/build.gradle.kts") ||
                has("settings.gradle") ||
                has("settings.gradle.kts") ||
                has("gradlew")
              ? "gradle"
              : has("ios/Podfile")
                ? "cocoapods"
                : hasPrefix("ios/") && hasSuffix(".xcodeproj/project.pbxproj")
                  ? "swiftpm"
                  : "none";

  const targetPlatforms = new Set<BuildPlatformV1>();
  const addPlatform = (platform: BuildPlatformV1) =>
    targetPlatforms.add(platform);

  const expoConfigured =
    "expo" in dependencies ||
    isRecord(appJson?.["expo"]) ||
    appJson?.["expo"] !== undefined ||
    has("app.config.js") ||
    has("app.config.ts");
  const reactNativeConfigured = "react-native" in dependencies;
  const flutterConfigured =
    has("pubspec.yaml") || hasSuffix("Runner.xcodeproj/project.pbxproj");
  const electronConfigured =
    "electron" in dependencies ||
    "electron-builder" in dependencies ||
    has("electron-builder.yml") ||
    has("electron-builder.json") ||
    has("electron-builder.yaml");
  const iosNative =
    !flutterConfigured && (hasPrefix("ios/") && hasSuffix(".xcodeproj/project.pbxproj"));
  const androidNative =
    has("android/app/build.gradle") ||
    has("android/app/build.gradle.kts") ||
    has("AndroidManifest.xml");

  let framework: ProjectFrameworkV1 = "unknown";
  if (flutterConfigured) framework = "flutter";
  else if (expoConfigured) framework = "expo";
  else if (reactNativeConfigured) framework = "react-native";
  else if (electronConfigured) framework = "electron";
  else if (androidNative && !iosNative) framework = "android-native";
  else if (iosNative && !androidNative) framework = "ios-native";
  else if (androidNative && iosNative) framework = "react-native";
  else if (has("package.json")) {
    framework =
      "next" in dependencies ||
      "vite" in dependencies ||
      "react" in dependencies ||
      "svelte" in dependencies ||
      "vue" in dependencies
        ? "web"
        : "node";
  }

  const expo = isRecord(appJson?.["expo"]) ? appJson!["expo"]! : appJson;
  const expoAndroid = isRecord(expo?.["android"])
    ? (expo["android"] as Record<string, unknown>)
    : undefined;
  const expoIos = isRecord(expo?.["ios"])
    ? (expo["ios"] as Record<string, unknown>)
    : undefined;

  if (framework === "expo" || framework === "react-native") {
    addPlatform("android");
    addPlatform("ios");
    if (hasPrefix("macos/") || expo?.["macos"] !== undefined) addPlatform("macos");
    if (hasPrefix("windows/") || expo?.["windows"] !== undefined)
      addPlatform("windows");
  }
  if (framework === "android-native") addPlatform("android");
  if (framework === "ios-native") addPlatform("ios");
  if (framework === "flutter") {
    addPlatform("android");
    addPlatform("ios");
    if (hasPrefix("macos/")) addPlatform("macos");
    if (hasPrefix("windows/")) addPlatform("windows");
    if (hasPrefix("linux/")) addPlatform("linux");
    if (hasPrefix("web/")) addPlatform("web");
  }
  if (framework === "electron") {
    if (hasPrefix("build/mac") || has("electron-builder.yml") || has("electron-builder.json") || has("electron-builder.yaml")) {
      addPlatform("macos");
      addPlatform("windows");
      addPlatform("linux");
    }
  }
  if (framework === "web" || framework === "node") {
    if (has("index.html") || framework === "web") addPlatform("web");
    if (electronConfigured) {
      addPlatform("macos");
      addPlatform("windows");
      addPlatform("linux");
    }
  }

  const buildScripts: ProjectBuildScriptV1[] = [];
  const testScripts: ProjectBuildScriptV1[] = [];
  const npmRunner =
    packageManager === "pnpm"
      ? "pnpm"
      : packageManager === "yarn"
        ? "yarn"
        : packageManager === "bun"
          ? "bun run"
          : "npm run";
  const scriptEntries = Object.entries(scripts).filter(
    (entry): entry is [string, string] => typeof entry[1] === "string",
  );
  for (const [name] of scriptEntries) {
    const isTest = /(?:^|:)(?:test|tests|e2e)(?::|$)/iu.test(name);
    const isBuild = /(?:^|:)(?:build|bundle|dist|package|release)(?::|$)/iu.test(
      name,
    );
    if (isTest) {
      testScripts.push({ command: `${npmRunner} ${name}`, name, source: "package.json" });
    } else if (isBuild) {
      buildScripts.push({ command: `${npmRunner} ${name}`, name, source: "package.json" });
    }
  }
  const gradleFile =
    contents["android/app/build.gradle"] ?? contents["android/app/build.gradle.kts"];
  if (gradleFile || has("android/app/build.gradle") || has("android/app/build.gradle.kts")) {
    buildScripts.push({
      command: "./gradlew :app:assembleRelease",
      name: "android:apk",
      source: "gradle",
    });
    buildScripts.push({
      command: "./gradlew :app:bundleRelease",
      name: "android:aab",
      source: "gradle",
    });
    if (testScripts.length === 0) {
      testScripts.push({
        command: "./gradlew test",
        name: "android:test",
        source: "gradle",
      });
    }
  }

  const configurationFiles = [
    "package.json",
    "app.json",
    "app.config.js",
    "app.config.ts",
    "eas.json",
    "pubspec.yaml",
    "electron-builder.yml",
    "android/app/build.gradle",
    "android/app/build.gradle.kts",
    "android/gradle.properties",
    "ios/Podfile",
    "fastlane/Fastfile",
  ].filter((path) => has(path));

  const deploymentPipelines: DeploymentPipelineV1[] = [];
  for (const path of paths) {
    if (/^\.github\/workflows\/[^/]+\.ya?ml$/u.test(path)) {
      deploymentPipelines.push({ provider: "github_actions", reference: path });
    }
  }
  const releaseAutomation: string[] = [];
  if (easJson) releaseAutomation.push("eas");
  if (has("fastlane/Fastfile") || has("android/fastlane/Fastfile") || has("ios/fastlane/Fastfile")) {
    releaseAutomation.push("fastlane");
  }
  if (deploymentPipelines.length > 0) releaseAutomation.push("github_actions");

  const signingConfigurations: SigningConfigurationV1[] = [];
  const gradleProperties = contents["android/gradle.properties"];
  if (gradleProperties && /store_?file\s*=/iu.test(gradleProperties)) {
    const storeFile = /store_?file\s*=\s*([^\r\n]+)/iu.exec(gradleProperties)?.[1];
    signingConfigurations.push({
      kind: "android-keystore",
      reference: storeFile?.trim() || "android/gradle.properties#storeFile",
      description:
        "Android release keystore referenced by the project's Gradle properties.",
    });
  } else if (paths.some((path) => path.endsWith(".jks") || path.endsWith(".keystore"))) {
    const keystore = paths.find(
      (path) => path.endsWith(".jks") || path.endsWith(".keystore"),
    )!;
    signingConfigurations.push({
      kind: "android-keystore",
      reference: keystore,
      description: "Android keystore found in the project.",
    });
  }
  if (
    paths.some((path) => path.endsWith(".mobileprovision")) ||
    contents["ios/ExportOptions.plist"] !== undefined
  ) {
    signingConfigurations.push({
      kind: "ios-provisioning",
      reference: "ios/ExportOptions.plist",
      description: "iOS provisioning and export options used by the project.",
    });
  }
  const electronBuild = isRecord(packageJson?.build)
    ? (packageJson!.build as Record<string, unknown>)
    : undefined;
  if (
    electronConfigured &&
    (electronBuild?.["mac"] !== undefined ||
      /mac|darwin/iu.test(String(packageJson?.build ?? "")))
  ) {
    signingConfigurations.push({
      kind: "apple-developer-id",
      reference: "package.json#build.mac",
      description: "macOS Developer ID signing configured for electron-builder.",
    });
  }
  if (packagesWindowsCertificate(contents, paths)) {
    signingConfigurations.push({
      kind: "windows-certificate",
      reference: "electron-builder",
      description: "Windows code-signing certificate reference.",
    });
  }
  if (signingConfigurations.length === 0) {
    signingConfigurations.push({
      kind: "none",
      reference: "unconfigured",
      description: "No signing configuration was detected for this project.",
    });
  }

  const androidApplicationId =
    regexValue(gradleFile, /applicationId\s*=?\s*["']([A-Za-z0-9_.]+)["']/u) ??
    (typeof expoAndroid?.["package"] === "string"
      ? expoAndroid["package"]
      : undefined);
  const iosBundleIdentifier =
    (typeof expoIos?.["bundleIdentifier"] === "string"
      ? expoIos["bundleIdentifier"]
      : undefined) ??
    regexValue(
      contents["ios/ExportOptions.plist"],
      /<key>bundleIdentifier<\/key>\s*<string>([A-Za-z0-9.-]+)<\/string>/u,
    ) ??
    regexValue(
      contents["ios/Runner/Info.plist"] ?? contents["ios/App/Info.plist"],
      /<key>CFBundleIdentifier<\/key>\s*<string>([A-Za-z0-9.${}-]+)<\/string>/u,
    );

  let versioningStrategy: VersioningStrategyV1 = "unknown";
  if (framework === "expo" && (expo?.["version"] !== undefined || appJson)) {
    versioningStrategy = "expo-app-config";
  } else if (packageJson?.version !== undefined) {
    versioningStrategy = "semver-npm";
  } else if (gradleFile) {
    versioningStrategy = "gradle";
  } else if (iosNative) {
    versioningStrategy = "xcode-project";
  }

  for (const nested of input.nestedPackages ?? []) {
    applyNestedPackage(nested, {
      addPlatform,
      setFramework: (candidate) => {
        framework = moreSpecificFramework(framework, candidate);
      },
      releaseAutomation,
    });
  }

  const applications: ProjectApplicationV1[] = [];
  for (const nested of input.nestedPackages ?? []) {
    const application = nestedApplication(nested, packageManager);
    if (application) applications.push(application);
  }

  const requiredTools = requiredToolsFor(framework, targetPlatforms);
  const projectName =
    typeof packageJson?.name === "string" && packageJson.name.trim()
      ? packageJson.name.trim()
      : typeof expo?.["name"] === "string" && expo["name"].trim()
        ? expo["name"].trim()
        : "Untitled project";

  if (framework === "unknown") {
    warnings.push(
      "The project's stack could not be identified from its configuration files. Record its build commands in a release profile.",
    );
  }
  if (targetPlatforms.size === 0) {
    warnings.push(
      "No target platform was detected. Choose the platforms this project ships in its release profile.",
    );
  }
  if (buildScripts.length === 0) {
    warnings.push(
      "No build command was detected. Record the project's own build command in its release profile.",
    );
  }
  if (packageJson === undefined && has("package.json")) {
    warnings.push("package.json could not be read as valid JSON.");
  }

  return {
    ...(applications.length > 0
      ? { applications: applications.sort((left, right) => (left.path < right.path ? -1 : 1)) }
      : {}),
    buildScripts,
    configurationFiles,
    contractVersion: PROJECT_TOOLCHAIN_V1_CONTRACT_VERSION,
    deploymentPipelines,
    framework,
    ...(lockfile ? { lockfile } : {}),
    packageManager,
    projectName,
    releaseAutomation: [...new Set(releaseAutomation)],
    requiredTools,
    signingConfigurations,
    storeIdentifiers: {
      ...(androidApplicationId ? { androidApplicationId } : {}),
      ...(typeof expo?.["slug"] === "string" ? { expoSlug: expo["slug"] } : {}),
      ...(iosBundleIdentifier ? { iosBundleIdentifier } : {}),
    },
    targetPlatforms: [...targetPlatforms],
    testScripts,
    versioningStrategy,
    warnings,
  };
}

/**
 * Human guidance for the build environment: what is missing and how to fix it.
 * This never installs anything; it only explains the choice.
 */
export function buildSetupGuidance(
  toolchain: ProjectToolchainV1,
  input: {
    readonly hostPlatform: "darwin" | "linux" | "win32";
    readonly platforms: readonly BuildPlatformV1[];
  },
): readonly BuildEnvironmentGuidanceV1[] {
  const guidance: BuildEnvironmentGuidanceV1[] = [];
  const hasEas = toolchain.releaseAutomation.includes("eas");
  for (const platform of input.platforms) {
    if (platform === "ios" && input.hostPlatform !== "darwin") {
      guidance.push({
        action: hasEas
          ? "Build iOS in the cloud with EAS Build."
          : "Use a macOS machine, or configure EAS Build, for iOS builds.",
        code: hasEas ? "remote_build" : "use_macos",
        detail:
          "Apple's iOS toolchain (xcodebuild) only runs on macOS. Teyrin will not pretend a Windows or Linux host can sign an iOS build.",
        severity: hasEas ? "warning" : "blocking",
      });
    }
    if (platform === "macos" && input.hostPlatform !== "darwin") {
      guidance.push({
        action: "Use a macOS machine for macOS builds.",
        code: "use_macos",
        detail: "macOS application packaging needs the Apple toolchain.",
        severity: "blocking",
      });
    }
  }
  if (
    toolchain.framework === "android-native" &&
    input.hostPlatform === "darwin" &&
    !toolchain.configurationFiles.includes("android/app/build.gradle")
  ) {
    guidance.push({
      action: "Install the Android SDK and Gradle wrapper.",
      code: "install_tool",
      detail: "Android builds need the Android SDK plus the project's Gradle wrapper.",
      severity: "warning",
    });
  }
  if (
    toolchain.signingConfigurations.length === 1 &&
    toolchain.signingConfigurations[0]?.kind === "none"
  ) {
    guidance.push({
      action:
        "Add the project's signing configuration in its release profile before a store release.",
      code: "configure_signing",
      detail:
        "Teyrin can build and verify an unsigned artifact, but app stores reject unsigned release builds.",
      severity: "warning",
    });
  }
  for (const tool of toolchain.requiredTools) {
    guidance.push({
      action: `Make sure ${tool.id} is installed where the build runs.`,
      code: "install_tool",
      detail: tool.reason,
      severity: "warning",
    });
  }
  return guidance;
}

export function assertProjectToolchainV1(
  value: unknown,
): asserts value is ProjectToolchainV1 {
  const record = requireRecord(value, "Project toolchain");
  assertExactKeys(
    record,
    [
      "applications",
      "buildScripts",
      "configurationFiles",
      "contractVersion",
      "deploymentPipelines",
      "framework",
      "lockfile",
      "packageManager",
      "projectName",
      "releaseAutomation",
      "requiredTools",
      "signingConfigurations",
      "storeIdentifiers",
      "targetPlatforms",
      "testScripts",
      "versioningStrategy",
      "warnings",
    ],
    "Project toolchain",
  );
  if (record["contractVersion"] !== PROJECT_TOOLCHAIN_V1_CONTRACT_VERSION) {
    throw new TypeError("Unsupported project-toolchain contract.");
  }
  assertText(record["projectName"], "Project name", 200);
  if (record["applications"] !== undefined) {
    if (!Array.isArray(record["applications"])) {
      throw new TypeError("Project applications are invalid.");
    }
    for (const application of record["applications"]) {
      const item = requireRecord(application, "Project application");
      assertExactKeys(
        item,
        [
          "buildCommands",
          "framework",
          "id",
          "name",
          "path",
          "platforms",
          "testCommands",
        ],
        "Project application",
      );
      assertIdentifier(item["id"], "Project application id");
      assertText(item["name"], "Project application name", 200);
      assertText(item["path"], "Project application path", 500);
      assertStringArray(item["buildCommands"], "Application build commands", 20, 2_000);
      assertStringArray(item["testCommands"], "Application test commands", 20, 2_000);
      if (!Array.isArray(item["platforms"])) {
        throw new TypeError("Application platforms are invalid.");
      }
    }
  }
  assertStringArray(record["configurationFiles"], "Configuration files", 200);
  assertStringArray(record["releaseAutomation"], "Release automation", 20);
  assertStringArray(record["warnings"], "Project warnings", 100, 1_000);
  if (!Array.isArray(record["buildScripts"]) || !Array.isArray(record["testScripts"])) {
    throw new TypeError("Project build and test scripts are required.");
  }
  for (const script of [...record["buildScripts"], ...record["testScripts"]]) {
    const item = requireRecord(script, "Project script");
    assertExactKeys(item, ["command", "name", "source"], "Project script");
    assertText(item["name"], "Project script name", 200);
    assertText(item["command"], "Project script command", 2_000);
  }
  if (!Array.isArray(record["targetPlatforms"])) {
    throw new TypeError("Project target platforms are required.");
  }
  for (const platform of record["targetPlatforms"]) {
    if (!BUILD_PLATFORMS_V1.includes(platform as BuildPlatformV1)) {
      throw new TypeError("Project target platform is unsupported.");
    }
  }
  if (!Array.isArray(record["signingConfigurations"])) {
    throw new TypeError("Project signing configurations are required.");
  }
  for (const signing of record["signingConfigurations"]) {
    const item = requireRecord(signing, "Signing configuration");
    assertExactKeys(item, ["description", "kind", "reference"], "Signing configuration");
    assertText(item["reference"], "Signing reference", 500);
    assertText(item["description"], "Signing description", 500);
  }
  if (!Array.isArray(record["requiredTools"])) {
    throw new TypeError("Required project tools are required.");
  }
  for (const tool of record["requiredTools"]) {
    const item = requireRecord(tool, "Required tool");
    assertExactKeys(item, ["id", "reason"], "Required tool");
    assertIdentifier(item["id"], "Required tool id");
    assertText(item["reason"], "Required tool reason", 500);
  }
  const identifiers = requireRecord(record["storeIdentifiers"], "Store identifiers");
  assertExactKeys(
    identifiers,
    [
      "androidApplicationId",
      "expoSlug",
      "iosBundleIdentifier",
      "macosBundleIdentifier",
      "windowsAppId",
    ],
    "Store identifiers",
  );
  for (const value of Object.values(identifiers)) {
    if (value !== undefined) assertText(value, "Store identifier", 255);
  }
}

const FRAMEWORK_PRECEDENCE: Readonly<Record<ProjectFrameworkV1, number>> = {
  "android-native": 6,
  electron: 5,
  expo: 7,
  flutter: 6,
  "ios-native": 6,
  node: 1,
  "react-native": 6,
  unknown: 0,
  web: 2,
};

/** A shipped desktop/mobile app outranks an auxiliary web app in a monorepo. */
function moreSpecificFramework(
  current: ProjectFrameworkV1,
  candidate: ProjectFrameworkV1,
): ProjectFrameworkV1 {
  return FRAMEWORK_PRECEDENCE[candidate] > FRAMEWORK_PRECEDENCE[current]
    ? candidate
    : current;
}

function nestedApplication(
  nested: NestedProjectPackageV1,
  packageManager: PackageManagerV1,
): ProjectApplicationV1 | undefined {
  if (Buffer.byteLength(nested.contents, "utf8") > MAX_CONFIG_BYTES) return undefined;
  let parsed: PackageJsonShape;
  try {
    parsed = parseJsonText(nested.contents) as PackageJsonShape;
  } catch {
    return undefined;
  }
  const dependencies = {
    ...(isStringRecord(parsed.devDependencies) ? parsed.devDependencies : {}),
    ...(isStringRecord(parsed.dependencies) ? parsed.dependencies : {}),
  };
  const scripts = isStringRecord(parsed.scripts) ? parsed.scripts : {};
  const platformSet = new Set<BuildPlatformV1>();
  let framework: ProjectFrameworkV1 = "node";
  if ("expo" in dependencies) {
    framework = "expo";
    platformSet.add("android");
    platformSet.add("ios");
  } else if ("react-native" in dependencies) {
    framework = "react-native";
    platformSet.add("android");
    platformSet.add("ios");
  } else if ("electron" in dependencies || "electron-builder" in dependencies) {
    framework = "electron";
    platformSet.add("macos");
    platformSet.add("windows");
    platformSet.add("linux");
  } else if (
    "next" in dependencies ||
    "vite" in dependencies ||
    "react" in dependencies ||
    "svelte" in dependencies ||
    "vue" in dependencies
  ) {
    framework = "web";
    platformSet.add("web");
  }
  if (platformSet.size === 0) platformSet.add("web");
  const directory = nested.path.replace(/\/package\.json$/u, "");
  const runner =
    packageManager === "pnpm"
      ? "pnpm"
      : packageManager === "yarn"
        ? "yarn"
        : packageManager === "bun"
          ? "bun run"
          : "npm run";
  const commandFor = (name: string) =>
    packageManager === "pnpm"
      ? `pnpm --filter ${shellQuote(typeof parsed.name === "string" ? parsed.name : directory)} run ${shellQuote(name)}`
      : `cd ${shellQuote(directory)} && ${runner} ${shellQuote(name)}`;
  const buildCommands: string[] = [];
  const testCommands: string[] = [];
  for (const name of Object.keys(scripts)) {
    if (/(?:^|:)(?:test|tests|e2e)(?::|$)/iu.test(name)) {
      testCommands.push(commandFor(name));
    } else if (/(?:^|:)(?:build|bundle|dist|package|release)(?::|$)/iu.test(name)) {
      buildCommands.push(commandFor(name));
    }
  }
  return {
    buildCommands,
    framework,
    id: `app_${createHash("sha256").update(nested.path).digest("hex").slice(0, 20)}`,
    name:
      typeof parsed.name === "string" && parsed.name.trim()
        ? parsed.name.trim()
        : directory.split("/").pop() ?? directory,
    path: directory,
    platforms: [...platformSet],
    testCommands,
  };
}

function shellQuote(value: string): string {
  return /^[A-Za-z0-9@._/-]+$/u.test(value)
    ? value
    : `'${value.replace(/'/gu, `'\\''`)}'`;
}

function applyNestedPackage(
  nested: NestedProjectPackageV1,
  state: {
    readonly addPlatform: (platform: BuildPlatformV1) => void;
    readonly setFramework: (framework: ProjectFrameworkV1) => void;
    readonly releaseAutomation: string[];
  },
): void {
  if (Buffer.byteLength(nested.contents, "utf8") > MAX_CONFIG_BYTES) return;
  let parsed: PackageJsonShape;
  try {
    parsed = parseJsonText(nested.contents) as PackageJsonShape;
  } catch {
    return;
  }
  const dependencies = {
    ...(isStringRecord(parsed.devDependencies) ? parsed.devDependencies : {}),
    ...(isStringRecord(parsed.dependencies) ? parsed.dependencies : {}),
  };
  if ("expo" in dependencies) {
    state.setFramework("expo");
    state.addPlatform("android");
    state.addPlatform("ios");
  } else if ("react-native" in dependencies) {
    state.setFramework("react-native");
    state.addPlatform("android");
    state.addPlatform("ios");
  } else if ("electron" in dependencies || "electron-builder" in dependencies) {
    state.setFramework("electron");
    state.addPlatform("macos");
    state.addPlatform("windows");
    state.addPlatform("linux");
  } else if (!("flutter" in dependencies)) {
    const isWeb =
      "next" in dependencies ||
      "vite" in dependencies ||
      "react" in dependencies ||
      "svelte" in dependencies ||
      "vue" in dependencies;
    if (isWeb) {
      state.setFramework("web");
      state.addPlatform("web");
    }
  }
  if (nested.path.includes("/android/") || nested.path.startsWith("android/")) {
    state.addPlatform("android");
  }
  if (nested.path.includes("/ios/") || nested.path.startsWith("ios/")) {
    state.addPlatform("ios");
  }
  if ("expo" in dependencies && !state.releaseAutomation.includes("eas")) {
    state.releaseAutomation.push("eas");
  }
}

function requiredToolsFor(
  framework: ProjectFrameworkV1,
  platforms: ReadonlySet<BuildPlatformV1>,
): readonly RequiredToolV1[] {
  const tools = new Map<string, string>();
  if (framework !== "unknown" && framework !== "android-native" && framework !== "ios-native") {
    tools.set("node", "This project's build scripts are JavaScript/TypeScript.");
  }
  if (platforms.has("android")) {
    tools.set("java", "Android Gradle builds need a JDK.");
    tools.set("android-sdk", "Android builds need the Android SDK and build tools.");
    tools.set("gradle", "The project builds with its Gradle wrapper.");
  }
  if (platforms.has("ios") || platforms.has("macos")) {
    tools.set("xcodebuild", "iOS and macOS builds use Apple's Xcode toolchain.");
  }
  if (framework === "expo") {
    tools.set("eas-cli", "Expo projects build with EAS Build.");
  }
  if (framework === "electron") {
    tools.set("electron-builder", "Electron installers are packaged by electron-builder.");
  }
  if (framework === "flutter") {
    tools.set("flutter", "Flutter builds use the Flutter SDK.");
  }
  return [...tools].map(([id, reason]) => ({ id, reason }));
}

function packagesWindowsCertificate(
  contents: Readonly<Record<string, string>>,
  paths: readonly string[],
): boolean {
  const electronBuilder =
    contents["electron-builder.yml"] ??
    contents["electron-builder.json"] ??
    contents["electron-builder.yaml"];
  if (electronBuilder && /certificate|signingHashAlgorithms/iu.test(electronBuilder)) {
    return true;
  }
  return paths.some((path) => /\.(?:pfx|p12)$/iu.test(path));
}

function readJson<T>(
  contents: Readonly<Record<string, string>>,
  path: string,
  warnings: string[],
): T | undefined {
  const text = contents[path];
  if (text === undefined) return undefined;
  if (Buffer.byteLength(text, "utf8") > MAX_CONFIG_BYTES) {
    warnings.push(`${path} is larger than 512 KB and was not read.`);
    return undefined;
  }
  try {
    return parseJsonText(text) as T;
  } catch {
    warnings.push(`${path} could not be read as valid JSON.`);
    return undefined;
  }
}

/**
 * Tolerant JSON reader: valid JSON is parsed directly (so globs such as
 * `scripts/*.test.mjs` are never treated as comments); only invalid JSON goes
 * through the JSONC comment stripper.
 */
function parseJsonText(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return JSON.parse(stripJsonComments(text)) as unknown;
  }
}

function stripJsonComments(text: string): string {
  return text
    .replace(/^\uFEFF/u, "")
    .replace(/\/\*[\s\S]*?\*\//gu, "")
    .replace(/(^|[^:])\/\/.*$/gmu, "$1");
}

function regexValue(
  text: string | undefined,
  pattern: RegExp,
): string | undefined {
  const match = text ? pattern.exec(text) : null;
  const value = match?.[1]?.trim();
  return value && value.length <= 255 ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringRecord(
  value: unknown,
): value is Record<string, string> {
  return (
    isRecord(value) &&
    Object.values(value).every((entry) => typeof entry === "string")
  );
}
