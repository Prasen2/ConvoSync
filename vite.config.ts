import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

interface ManifestBackground {
  service_worker?: string;
  scripts?: string[];
  type?: string;
}

interface FirefoxManifestShape {
  background?: ManifestBackground;
  browser_specific_settings?: {
    gecko: {
      id: string;
      strict_min_version: string;
      data_collection_permissions: {
        required: string[];
      };
    };
    gecko_android?: {
      strict_min_version: string;
    };
  };
  [key: string]: unknown;
}

/** Strips unused `react-dom` `innerHTML` fallback code paths (ConvoSync never uses `dangerouslySetInnerHTML`). */
function stripReactInnerHtmlPlugin(): Plugin {
  const prodInnerHtmlPattern =
    /if\("http:\/\/www\.w3\.org\/2000\/svg"!==(\w+)\.namespaceURI\|\|"innerHTML"in \1\)\1\.innerHTML=(\w+);else\{[^}]*?appendChild\(\2\.firstChild\)\}/g;

  return {
    name: "convosync-strip-react-innerhtml",
    apply: "build",
    transform(code, id) {
      if (!id.replace(/\\/g, "/").includes("node_modules/react-dom/")) return null;
      if (!code.includes("http://www.w3.org/2000/svg")) return null;
      const replaced = code.replace(
        prodInnerHtmlPattern,
        'throw new Error("dangerouslySetInnerHTML is disabled in ConvoSync.")'
      );
      if (replaced === code) return null;
      return { code: replaced, map: null };
    }
  };
}

/** Transforms the copied MV3 manifest in `dist-firefox/` for Firefox / AMO compatibility. */
function firefoxManifestPlugin(outDir: string): Plugin {
  return {
    name: "convosync-firefox-manifest",
    apply: "build",
    closeBundle() {
      const manifestPath = resolve(outDir, "manifest.json");
      const raw = readFileSync(manifestPath, "utf-8");
      const manifest = JSON.parse(raw) as FirefoxManifestShape;

      const serviceWorker = manifest.background?.service_worker ?? "background.js";
      manifest.background = {
        scripts: [serviceWorker]
      };

      manifest.browser_specific_settings = {
        gecko: {
          id: "convosync@Prasen2.github.io",
          strict_min_version: "140.0",
          data_collection_permissions: {
            required: ["none"]
          }
        },
        gecko_android: {
          strict_min_version: "142.0"
        }
      };

      writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf-8");
    }
  };
}

/** Builds the popup plus MV3 background entry point for Chromium (`dist/`) or Firefox (`dist-firefox/`). */
export default defineConfig(({ mode }) => {
  const isFirefox = mode === "firefox";
  const outDir = isFirefox ? "dist-firefox" : "dist";

  return {
    plugins: isFirefox
      ? [react(), stripReactInnerHtmlPlugin(), firefoxManifestPlugin(outDir)]
      : [react(), stripReactInnerHtmlPlugin()],
    build: {
      outDir,
      emptyOutDir: true,
      rollupOptions: {
        input: {
          popup: "popup.html"
        },
        output: {
          entryFileNames: "[name].js",
          chunkFileNames: "assets/[name]-[hash].js",
          assetFileNames: "assets/[name]-[hash][extname]"
        }
      }
    }
  };
});
