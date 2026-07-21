import { defineConfig } from "vite";

/**
 * Builds the MV3 content script independently so it is emitted as one classic script.
 * Chrome content scripts cannot load Vite's ES-module chunks at runtime.
 */
export default defineConfig({
  build: {
    outDir: "dist",
    emptyOutDir: false,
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
});
