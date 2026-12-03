import { defineConfig } from "vite";

/**
 * Builds the MV3 content script independently as one classic IIFE script.
 * Outputs to `dist/` for Chromium or `dist-firefox/` when `--mode firefox` is passed.
 */
export default defineConfig(({ mode }) => ({
  build: {
    outDir: mode === "firefox" ? "dist-firefox" : "dist",
    emptyOutDir: false,
    copyPublicDir: false,
    lib: {
      entry: "src/content/index.ts",
      formats: ["iife"],
      name: "ConvoSyncContent"
    },
    rollupOptions: {
      output: {
        entryFileNames: "content.js"
      }
    }
  }
}));
