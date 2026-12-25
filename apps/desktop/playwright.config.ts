import { defineConfig, devices } from "@playwright/test";

// Another project's development server may be using the usual port.
export const UI_TEST_PORT = Number(process.env["TEYRIN_UI_TEST_PORT"] ?? 4173);

export default defineConfig({
  testDir: "./tests",
  globalSetup: "./tests/static-server.ts",
  timeout: 30_000,
  // Each test has its own page and mocked bridge, so they do not share state.
  workers: process.env["CI"] ? 1 : 4,
  use: {
    baseURL: `http://127.0.0.1:${UI_TEST_PORT}`,
    ...devices["Desktop Chrome"],
    ...(process.env["PLAYWRIGHT_CHROME_PATH"]
      ? {
          launchOptions: {
            executablePath: process.env["PLAYWRIGHT_CHROME_PATH"],
          },
        }
      : {}),
    // Dates are checked as they read here, wherever the tests run.
    locale: "en-GB",
    viewport: { width: 1280, height: 800 },
  },
});
