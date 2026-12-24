import { defineConfig } from "vite";
import type { Plugin } from "vite";
import react from "@vitejs/plugin-react";

/**
 * The dev server injects an inline React-refresh script, which the strict
 * production CSP (no inline scripts) would block. Strip the CSP meta tag in
 * dev only; production builds keep it untouched.
 */
function relaxCspForDevServer(): Plugin {
  return {
    name: "teyrin-relax-csp-dev-only",
    apply: "serve",
    transformIndexHtml(html) {
      return html.replace(
        /<meta\s+http-equiv="Content-Security-Policy"[\s\S]*?\/>/,
        "",
      );
    },
  };
}

export default defineConfig({
  base: "./",
  plugins: [react(), relaxCspForDevServer()],
  build: {
    emptyOutDir: true,
    outDir: "dist",
    modulePreload: { polyfill: false },
  },
});
