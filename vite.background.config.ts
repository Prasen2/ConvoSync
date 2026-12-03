import { defineConfig } from "vite";

/**
 * Builds the MV3 background script as a single self-contained bundle with zero external chunk imports.
 * Works identically as Chrome's `"service_worker"` and Firefox's `"background.scripts"`.
 */
export default defineConfig(({ mode }) => ({
  build: {
    outDir: mode === "firefox" ? "dist-firefox" : "dist",
    emptyOutDir: false,
    copyPublicDir: false,
    lib: {
      entry: "src/background/service-worker.ts",
      formats: ["iife"],
      name: "ConvoSyncBackground"
    },
    rollupOptions: {
      output: {
        entryFileNames: "background.js"
      }
    }
  }
}));
