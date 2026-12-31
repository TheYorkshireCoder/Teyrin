import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

/**
 * The page an invite opens, built into the website as teyrin.app/share/. Its
 * content security policy is in site/_headers.
 */
export default defineConfig({
  base: "/share/",
  build: {
    emptyOutDir: true,
    modulePreload: { polyfill: false },
    outDir: "../../../site/share",
  },
  plugins: [react()],
  resolve: { dedupe: ["react", "react-dom"] },
  root: "share",
});
