import { defineConfig } from "vite";

/**
 * Builds the MAIN-world network & SPA history interception script as one standalone IIFE bundle.
 * Outputs `network-hook.js` into `dist/` (Chromium) or `dist-firefox/` (Firefox).
 */
export default defineConfig(({ mode }) => ({
  build: {
    outDir: mode === "firefox" ? "dist-firefox" : "dist",
    emptyOutDir: false,
    copyPublicDir: false,
    lib: {
      entry: "src/content/network-hook.ts",
      formats: ["iife"],
      name: "ConvoSyncNetworkHook"
    },
    rollupOptions: {
      output: {
        entryFileNames: "network-hook.js"
      }
    }
  }
}));
