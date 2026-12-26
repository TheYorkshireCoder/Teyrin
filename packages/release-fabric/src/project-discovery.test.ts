import assert from "node:assert/strict";
import test from "node:test";

import {
  assertProjectToolchainV1,
  buildSetupGuidance,
  discoverProject,
} from "./project-discovery-v1.js";

const EXPO_PATHS = [
  "package.json",
  "pnpm-lock.yaml",
  "app.json",
  "eas.json",
  "android/app/build.gradle",
  "android/gradle.properties",
  "ios/Podfile",
  "ios/Tea.xcodeproj/project.pbxproj",
  ".github/workflows/release.yml",
];

const EXPO_CONTENTS = {
  "package.json": JSON.stringify({
    name: "fieldradar",
    version: "2.4.0",
    packageManager: "pnpm@11.16.0",
    dependencies: { expo: "~54.0.0", react: "19.0.0", "react-native": "0.81.0" },
    scripts: {
      build: "expo export",
      start: "expo start",
      test: "jest",
    },
  }),
  "app.json": JSON.stringify({
    expo: {
      name: "FieldRadar",
      slug: "fieldradar",
      version: "2.4.0",
      android: { package: "com.fieldradar.app" },
      ios: { bundleIdentifier: "com.fieldradar.app" },
    },
  }),
  "eas.json": JSON.stringify({ build: { production: {} }, submit: { production: {} } }),
  "android/app/build.gradle": `android {
  defaultConfig {
    applicationId "com.fieldradar.app"
    versionCode 42
    versionName "2.4.0"
  }
}
`,
  "android/gradle.properties": "MYAPP_RELEASE_STORE_FILE=fieldradar.jks\n",
};

test("discovers an Expo React Native project with both stores and signing", () => {
  const toolchain = discoverProject({ paths: EXPO_PATHS, contents: EXPO_CONTENTS });
  assertProjectToolchainV1(toolchain);
  assert.equal(toolchain.framework, "expo");
  assert.equal(toolchain.packageManager, "pnpm");
  assert.deepEqual([...toolchain.targetPlatforms].sort(), ["android", "ios"]);
  assert.equal(toolchain.storeIdentifiers.androidApplicationId, "com.fieldradar.app");
  assert.equal(toolchain.storeIdentifiers.iosBundleIdentifier, "com.fieldradar.app");
  assert.equal(toolchain.storeIdentifiers.expoSlug, "fieldradar");
  assert.equal(toolchain.versioningStrategy, "expo-app-config");
  assert.ok(toolchain.releaseAutomation.includes("eas"));
  assert.ok(toolchain.releaseAutomation.includes("github_actions"));
  assert.ok(
    toolchain.deploymentPipelines.some(
      (pipeline) => pipeline.reference === ".github/workflows/release.yml",
    ),
  );
  assert.ok(toolchain.signingConfigurations.some((signing) => signing.kind === "android-keystore"));
  assert.ok(toolchain.testScripts.some((script) => script.name === "test"));
  assert.ok(toolchain.requiredTools.some((tool) => tool.id === "xcodebuild"));
  assert.ok(toolchain.requiredTools.some((tool) => tool.id === "eas-cli"));
});

test("discovers an Electron desktop application", () => {
  const toolchain = discoverProject({
    paths: ["package.json", "electron-builder.yml", "src/main.ts"],
    contents: {
      "package.json": JSON.stringify({
        name: "teyrin",
        version: "1.2.3",
        dependencies: { electron: "43.0.0", react: "19.0.0" },
        devDependencies: { "electron-builder": "26.0.0" },
        scripts: { build: "pnpm build:main", "dist:mac": "electron-builder --mac" },
      }),
    },
  });
  assert.equal(toolchain.framework, "electron");
  assert.equal(toolchain.packageManager, "npm");
  assert.ok(toolchain.targetPlatforms.includes("macos"));
  assert.ok(toolchain.buildScripts.some((script) => script.name === "build"));
  assert.ok(toolchain.requiredTools.some((tool) => tool.id === "electron-builder"));
});

test("discovers a native Android Gradle project", () => {
  const toolchain = discoverProject({
    paths: [
      "settings.gradle",
      "gradlew",
      "android/app/build.gradle",
      "app/src/main/AndroidManifest.xml",
    ],
    contents: {
      "android/app/build.gradle": `android {
  defaultConfig { applicationId "com.clear.gap" }
  buildTypes { release { minifyEnabled true } }
}
`,
    },
  });
  assert.equal(toolchain.framework, "android-native");
  assert.equal(toolchain.packageManager, "gradle");
  assert.deepEqual(toolchain.targetPlatforms, ["android"]);
  assert.ok(toolchain.buildScripts.some((script) => script.command.includes("assembleRelease")));
});

test("reports an unknown stack honestly instead of guessing", () => {
  const toolchain = discoverProject({ paths: ["README.md", "notes.txt"] });
  assert.equal(toolchain.framework, "unknown");
  assert.equal(toolchain.packageManager, "none");
  assert.deepEqual(toolchain.targetPlatforms, []);
  assert.ok(toolchain.warnings.length > 0);
  assert.equal(toolchain.signingConfigurations[0]?.kind, "none");
});

test("bad JSON is warned about, not invented", () => {
  const toolchain = discoverProject({
    paths: ["package.json"],
    contents: { "package.json": "{ this is not json" },
  });
  assert.ok(toolchain.warnings.some((warning) => warning.includes("package.json")));
});

test("iOS guidance tells a Linux host the truth about xcodebuild", () => {
  const toolchain = discoverProject({ paths: ["package.json"], contents: { "package.json": "{}" } });
  const guidance = buildSetupGuidance(toolchain, {
    hostPlatform: "linux",
    platforms: ["ios"],
  });
  assert.equal(guidance[0]?.code, "use_macos");
  assert.equal(guidance[0]?.severity, "blocking");
});

test("iOS guidance prefers EAS when the project already uses it", () => {
  const toolchain = discoverProject({
    paths: ["package.json", "eas.json"],
    contents: { "package.json": "{}", "eas.json": "{}" },
  });
  const guidance = buildSetupGuidance(toolchain, {
    hostPlatform: "win32",
    platforms: ["ios"],
  });
  assert.equal(guidance[0]?.code, "remote_build");
});

test("detects a shipped desktop app inside a monorepo workspace", () => {
  const desktopPackage = JSON.stringify({
    name: "@teyrin/desktop",
    version: "1.2.3",
    dependencies: { electron: "43.0.0", react: "19.0.0" },
    devDependencies: { "electron-builder": "26.0.0" },
    scripts: { build: "tsc -p tsconfig.json" },
  });
  const toolchain = discoverProject({
    contents: {
      "apps/desktop/package.json": desktopPackage,
      "package.json": JSON.stringify({ name: "teyrin", private: true }),
      "pnpm-workspace.yaml": "packages:\n  - apps/*\n",
    },
    nestedPackages: [
      {
        contents: JSON.stringify({
          dependencies: { react: "19.0.0", vite: "8.0.0" },
          name: "@teyrin/collab-web",
        }),
        path: "apps/collab-web/package.json",
      },
      { contents: desktopPackage, path: "apps/desktop/package.json" },
    ],
    paths: [
      "package.json",
      "pnpm-workspace.yaml",
      "apps/collab-web/package.json",
      "apps/desktop/package.json",
      "apps/desktop/tsconfig.json",
    ],
  });
  assert.equal(toolchain.framework, "electron");
  assert.ok(toolchain.targetPlatforms.includes("macos"));
  assert.ok(toolchain.targetPlatforms.includes("windows"));
  assert.ok(toolchain.requiredTools.some((tool) => tool.id === "electron-builder"));
});

test("script globs containing /* are not treated as JSON comments", () => {
  const desktopPackage = JSON.stringify({
    name: "@teyrin/desktop",
    dependencies: { electron: "43.0.0" },
    scripts: { "test:tooling": "node --test scripts/*.test.mjs" },
  });
  const toolchain = discoverProject({
    contents: { "apps/desktop/package.json": desktopPackage },
    nestedPackages: [{ contents: desktopPackage, path: "apps/desktop/package.json" }],
    paths: ["package.json", "apps/desktop/package.json"],
  });
  assert.equal(toolchain.framework, "electron");
  assert.ok(toolchain.targetPlatforms.includes("macos"));
});

test("lists independently releasable applications in a monorepo", () => {
  const desktop = JSON.stringify({
    dependencies: { electron: "43.0.0" },
    name: "@teyrin/desktop",
    scripts: { build: "tsc -p tsconfig.json", test: "node --test" },
  });
  const web = JSON.stringify({
    dependencies: { react: "19.0.0", vite: "8.0.0" },
    name: "@teyrin/collab-web",
    scripts: { build: "vite build" },
  });
  const toolchain = discoverProject({
    contents: {
      "apps/collab-web/package.json": web,
      "apps/desktop/package.json": desktop,
      "package.json": JSON.stringify({ name: "teyrin", private: true }),
    },
    nestedPackages: [
      { contents: web, path: "apps/collab-web/package.json" },
      { contents: desktop, path: "apps/desktop/package.json" },
    ],
    paths: ["package.json", "apps/collab-web/package.json", "apps/desktop/package.json"],
  });
  assert.equal(toolchain.applications?.length, 2);
  const desktopApp = toolchain.applications?.find(
    (application) => application.path === "apps/desktop",
  );
  assert.equal(desktopApp?.framework, "electron");
  assert.ok(desktopApp?.platforms.includes("macos"));
  assert.ok(
    desktopApp?.buildCommands.some((command) => command.includes("build")),
  );
});
