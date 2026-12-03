# ConvoSync

**Local-first AI conversation and asset bridge for Firefox, Chrome, and Edge (Manifest V3).**

ConvoSync extracts full conversations—including verbatim code blocks, system instructions, generated/uploaded images, and documents—from **ChatGPT** and **Claude**, stages binary assets locally in IndexedDB, exports formatted **PDFs** (with embedded images) and **Markdown**, and injects structured context plus real file attachments directly into another AI workspace with zero external servers.

---

## Key Features

- **3-Tier Self-Healing Extraction**
  - **Tier 1 (`MAIN`-World Network Interception):** Non-destructively clones `fetch` and `XMLHttpRequest` payloads (`mapping` tree traversal & delta-encoded SSE on ChatGPT, `chat_conversations` / SSE streams on Claude) and tracks SPA route changes via `history.pushState` / `replaceState` / `popstate`.
  - **Tier 2 (Cold-Start API Recovery):** Automatically hydrates already-open ChatGPT or Claude tabs on demand using cookie/session auth without requiring a page reload.
  - **Tier 3 (Multi-Schema DOM Fallback):** Falls back to resilient DOM extraction supporting both modern and legacy ChatGPT/Claude turn containers.
- **Image, Canvas & SVG Pipeline**
  - Captures rendered `<img>` elements (including GenUI `<AsyncImage>` / `<AsyncImageGroup>` cards), `<canvas>` drawings, and inline `<svg>` diagrams.
  - Uses Tier A in-page canvas extraction first (zero extra network calls) and falls back to Tier B domain-aware background fetches (`credentials: "include"` only on first-party AI CDNs; `credentials: "omit"` on public CDNs, with private/local network hosts blocked).
  - Rasterizes `.svg` and `.webp` images to `image/png` so every target LLM accepts them natively.
- **Per-Tab Persistence, Selective Image Control & Context Menu Capture**
  - Persists extracted conversations, options (**Include Images** toggle), and captured images per `tabId` in `chrome.storage.session` (automatically cleaned up on tab close or via **Clear / Reset**).
  - Right-click any image on ChatGPT or Claude and select **Add image to ConvoSync** (`contextMenus`) to capture and stage just that image without overwriting existing extracted text.
  - Preview all captured images in the popup grid and uncheck or remove individual images before exporting or bridging.
- **Local IndexedDB Binary Staging (`ConvoSyncAssetsDB`)**
  - Stores raw `Blob`s in extension-origin `IndexedDB` (never `chrome.storage.local` Base64) with automatic **24-hour TTL cleanup**.
- **PDF Export & Programmatic Bridge Injection**
  - **Download PDF:** Generates a self-contained, multi-page PDF locally (with headings, shaded code blocks, embedded JPEG-encoded images, and page footers) and downloads it cleanly via the persistent background script.
  - **Bridge to ChatGPT / Claude:** Reconstructs `File` objects and injects them via `<input type="file">` (`DataTransfer`) or `ClipboardEvent("paste")` fallback, using a `MutationObserver` synchronization guard before inserting prompt text.

---

## Supported Platforms

| Platform | Extraction | Assets & Images | Bridge Injection |
| --- | --- | --- | --- |
| **ChatGPT** (`chatgpt.com`, `chat.openai.com`) | Network JSON/SSE + Cold-Start + DOM | GenUI `<img>`, DALL-E, `<canvas>`, `<svg>`, files | File input + paste fallback + prompt |
| **Claude** (`claude.ai`) | Network JSON/SSE + Cold-Start + DOM | Images, `<canvas>`, `<svg>`, attachments, artifacts | File input + paste fallback + prompt |

---

## Architecture

![ConvoSync Architecture Flow](./Flow-diagram.svg)

---

## Permissions & Privacy Breakdown

ConvoSync runs **100% locally in your browser** with zero telemetry, analytics, or external backend servers.

| Permission / Host | Why It Is Needed |
| --- | --- |
| `activeTab` | Reads the currently active AI conversation tab when you click Extract. |
| `tabs` | Locates your open target AI tab (ChatGPT or Claude) for cross-tab bridge injection, syncs SPA route changes, and cleans up persisted tab state on tab close. |
| `scripting` | Injects reconstructed `File` attachments and formatted prompt text into the target AI composer. |
| `storage` & `unlimitedStorage` | Persists per-tab extraction state locally in `chrome.storage.session` / `chrome.storage.local` and permits binary asset staging in extension-origin `IndexedDB` (`ConvoSyncAssetsDB`). |
| `contextMenus` | Adds the **"Add image to ConvoSync"** right-click menu item on supported AI conversation pages. |
| `clipboardWrite` | Copies Markdown or serves as fallback when a target composer selector is unavailable. |
| `downloads` | Saves exported `.pdf` files locally via the background script. |
| First-party `host_permissions` (`chatgpt.com`, `claude.ai`, and their CDNs) | Enables network/DOM extraction and authenticated `credentials: "include"` fetches for signed first-party images and attachments. On Firefox MV3, requested explicitly via user gesture. |
| `optional_host_permissions` (`https://*/*`) | Optional permission requested only if you approve capturing third-party web images embedded in AI responses (e.g., Wikimedia, NASA, Bing) that lack CORS headers. Basic conversation extraction still works if declined. |

See [PRIVACY.md](PRIVACY.md) for the full privacy policy and [BUILD.md](BUILD.md) for reproducible Firefox AMO build instructions.

---

## Installation & Development

### Prerequisites
- **Node.js:** `^20.19.0` or `>=22.12.0` (tested on `v22.22.3`)
- **npm:** `>=10.0.0` (tested on `10.9.8`)

### Build from Source

```bash
npm ci
npm run build:all
```

- **Firefox (`dist-firefox/`):**
  1. Open `about:debugging#/runtime/this-firefox` in Firefox (`140.0+`).
  2. Click **Load Temporary Add-on…** and select `dist-firefox/manifest.json`.
- **Chrome / Edge (`dist/`):**
  1. Open `chrome://extensions` (or `edge://extensions`) and enable **Developer mode**.
  2. Click **Load unpacked** and select `dist/`.

### Usage
1. Open a ChatGPT or Claude conversation tab and click the **ConvoSync** toolbar icon.
2. Choose whether to **Include Images** and click **Extract conversation** (approve Firefox host permissions when prompted).
3. Review extracted messages, preview/filter captured images, or right-click any image on the page and choose **Add image to ConvoSync**.
4. Click **Bridge to ChatGPT / Claude** (with another supported AI tab open) to inject files and context, click **Copy Markdown**, or click **Download PDF** to save a portable PDF.
