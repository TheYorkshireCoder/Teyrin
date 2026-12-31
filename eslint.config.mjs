import eslint from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "**/dist/**",
      "**/node_modules/**",
      "**/test-dist/**",
      ".teyrin-worktrees/**",
      "apps/android/**",
      "apps/desktop/release*/**",
      "artifacts/**",
      "release-artifacts/**",
      "node_modules.*/**",
      "scripts/**",
      "site/share/**",
      "tmp/**",
    ],
  },
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["**/scripts/**/*.mjs"],
    languageOptions: {
      globals: {
        console: "readonly",
        process: "readonly",
      },
    },
  },
  {
    files: ["services/phone-link/test/*.mjs"],
    languageOptions: {
      globals: {
        Buffer: "readonly",
        TextEncoder: "readonly",
        URL: "readonly",
        WebSocket: "readonly",
        fetch: "readonly",
      },
    },
  },
  {
    files: ["services/places/test/*.mjs"],
    languageOptions: {
      globals: {
        Buffer: "readonly",
        Request: "readonly",
        Response: "readonly",
        TextDecoder: "readonly",
        TextEncoder: "readonly",
        URL: "readonly",
        URLSearchParams: "readonly",
        fetch: "readonly",
        setTimeout: "readonly",
      },
    },
  },
  {
    // Electron starts these directly, as CommonJS.
    files: ["**/tests-packaged/*.cjs"],
    languageOptions: { globals: { __dirname: "readonly" } },
    rules: { "@typescript-eslint/no-require-imports": "off" },
  },
  {
    files: ["**/*.{ts,tsx}"],
    languageOptions: {
      globals: {
        process: "readonly",
      },
    },
    rules: {
      "@typescript-eslint/consistent-type-imports": [
        "error",
        { prefer: "type-imports" },
      ],
    },
  },
);
