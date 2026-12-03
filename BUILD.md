# ConvoSync — Build & AMO Source Verification Guide

This document provides exact, reproducible build instructions for **Mozilla Add-ons (AMO)** reviewers and contributors verifying both the **Firefox (`dist-firefox/`)** and **Chromium (`dist/`)** bundles.

## Environment Requirements

- **Node.js:** `^20.19.0` or `>=22.12.0` (required by Vite `8.1.5`; verified on **Node `v22.22.3`**)
- **npm:** `>=10.0.0` (verified on **npm `10.9.8`**)
- **Zero-Secrets Guarantee:** ConvoSync requires no `.env` files, API keys, OAuth client secrets, or external build-time fetches. All runtime dependencies (`react`, `react-dom`) are installed strictly from `package-lock.json` and bundled locally.

## 1. Clean Dependency Installation

Always install using `npm ci` so exact dependency versions from `package-lock.json` are used:

```bash
npm ci
```

## 2. Build the Firefox Extension (`dist-firefox/`)

Run a clean Firefox build:

```bash
rm -rf dist-firefox
npm run build:firefox
```

This executes the following deterministic steps in order:
1. `tsc --noEmit` — strict TypeScript typecheck across `src/`, `vite*.config.ts`, and `node-builtins.d.ts`
2. `vite build --mode firefox` — compiles `popup.html`, `popup.js`, and CSS into `dist-firefox/`, copies `public/manifest.json`, and runs `firefoxManifestPlugin` in `vite.config.ts` to produce `dist-firefox/manifest.json`:
   - Replaces `"background.service_worker"` with `"background.scripts": ["background.js"]`
   - Injects `"browser_specific_settings.gecko"` (`strict_min_version: "140.0"`, `data_collection_permissions: { required: ["none"] }`) and `"browser_specific_settings.gecko_android"` (`strict_min_version: "142.0"`)
   - Applies `stripReactInnerHtmlPlugin` to `react-dom` so unused `dangerouslySetInnerHTML` `innerHTML` fallback paths are disabled at build time
3. `vite build --config vite.background.config.ts --mode firefox` — emits self-contained IIFE `dist-firefox/background.js`
4. `vite build --config vite.content.config.ts --mode firefox` — emits classic IIFE `dist-firefox/content.js`
5. `vite build --config vite.network-hook.config.ts --mode firefox` — emits `MAIN`-world IIFE `dist-firefox/network-hook.js`

## 3. Build the Chromium Extension (`dist/`) or Both Targets

```bash
rm -rf dist
npm run build
```

Or build both targets sequentially:

```bash
npm run build:all
```

## 4. Verify Deterministic Output & CSP Compliance

Verify all expected files are present in `dist-firefox/` and contain no dynamic/remote code loading:

```bash
ls -la dist-firefox/
cat dist-firefox/manifest.json
```

Expected artifacts in `dist-firefox/`:
- `manifest.json`
- `popup.html`
- `popup.js`
- `assets/popup-*.css`
- `background.js`
- `content.js`
- `network-hook.js`

## 5. Package Clean Source Archive for AMO Upload

To generate a source-only archive excluding `node_modules/`, `dist/`, `dist-firefox/`, and `.git/`:

```bash
npm run package:amo-source
```

## 6. Note on `addons-linter` Warnings in `popup.js`

ConvoSync's own source code (`src/`) uses **zero** `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `eval`, or `dangerouslySetInnerHTML` calls. Any `Unsafe assignment to innerHTML` warnings reported by `addons-linter` on `dist-firefox/popup.js` originate exclusively inside the unmodified upstream `react-dom@18.3.1` production bundle (`setInnerHTML` and legacy `<svg>` / `<script>` DOM helpers).
