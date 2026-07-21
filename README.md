# ConvoSync

AI Conversation Bridge for Chrome — built for the OpenAI Build Week 2026 Developer Tools track.

[![Built with React 18](https://img.shields.io/badge/React-18-61DAFB?logo=react)](https://react.dev/)
[![TypeScript](https://img.shields.io/badge/TypeScript-Strict-3178C6?logo=typescript)](https://www.typescriptlang.org/)
[![Vite](https://img.shields.io/badge/Vite-5-646CFF?logo=vite)](https://vitejs.dev/)
[![Chrome MV3](https://img.shields.io/badge/Chrome-Manifest%20V3-4285F4?logo=googlechrome)](https://developer.chrome.com/docs/extensions/mv3/)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](#license)

ConvoSync turns fragmented AI conversations into portable, context-preserving artifacts. Instead of treating each model as an isolated silo, it extracts, structures, and reuses conversations across platforms so research, debugging, and long-form thinking can continue without losing momentum.

## The Problem

Modern AI workflows are fragmented.

- Research begins in ChatGPT, continues in Claude, and gets referenced later in Gemini or Copilot.
- Long conversations become hard to reuse when they are trapped inside a single interface.
- Important context — system instructions, tables, code blocks, attachments, and role-based turns — is often lost when moving between tools.

ConvoSync addresses that gap with a local-first bridge for AI conversation portability.

## The Solution

ConvoSync is a Chrome extension that:

- extracts conversations from multiple AI platforms directly from the rendered DOM,
- preserves structure and context rather than flattening everything into plain text,
- chunks long conversations at semantic boundaries,
- exports to Markdown, NotebookLM-style source documents, or bridge targets in other AI tools.

### Key features

- 🧠 Multi-platform extraction for ChatGPT, Claude, Gemini, Perplexity, and Copilot
- ✂️ Smart chunking with semantic boundary detection, overlap context, and code-block preservation
- 🧾 Context preservation for roles, tables, file attachments, code fences with language tags, and system instructions
- 🔄 Bridge injection into Gemini or Claude text areas via Chrome extension scripting
- 📓 NotebookLM export for structured source documents
- 📄 Markdown export with attachment appendices
- 📎 Attachment detection for PDFs, images, spreadsheets, and code files


## Installation

1. Install dependencies:

```bash
npm install
```

2. Build the extension:

```bash
npm run build
```

3. Load the extension in Chrome:
   - Open `chrome://extensions`
   - Enable Developer mode
   - Click "Load unpacked"
   - Select the generated `dist` directory

4. Open a supported AI conversation page and click the ConvoSync extension icon.

### Quick test without rebuilding

If you already built once, you can load the existing `dist` folder directly to test the current build without rerunning the full build step.

### Run locally in development

```bash
npm run dev
```

This watches for changes while you iterate on the popup, background worker, or content scripts.

## Usage

### 1. Extract a conversation

Open a supported conversation page, then use the extension popup to extract the current conversation. ConvoSync reads the rendered page and normalizes it into a structured representation.

### 2. Bridge to another tool

Use the bridge workflow to send the formatted conversation into a target text area on compatible platforms such as Gemini or Claude.

### 3. Export

Choose from:

- Markdown export
- NotebookLM-style structured export
- Attachment-aware exports for downstream review

## Architecture

ConvoSync uses a layered architecture that keeps the core logic platform-agnostic while allowing per-platform DOM extraction.

```text
Chrome Page (ChatGPT / Claude / Gemini / Copilot / Perplexity)
        │
        ▼
Content Script / DOM Extractor
        │
        ▼
Parser + Normalization Engine
        │
        ├── Smart Chunker
        ├── Context Preservation Engine
        └── Export / Bridge Layer
                    │
                    ├── Markdown Export
                    ├── NotebookLM Export
                    └── Injection into target text areas
```

### Key technical decisions

- Local-first execution: no server-side dependency is required for the core workflow.
- DOM-based extraction: the extension works from the rendered conversation UI instead of relying on fragile APIs.
- Semantic chunking: long conversations are split at context-aware boundaries instead of arbitrary token counts.
- Structured preservation: roles, code fences, tables, files, and instructions are retained as first-class content.

## Codex Story

Codex accelerated the implementation in several high-value areas:

- It wrote the multi-platform DOM parsers for ChatGPT, Claude, and Gemini, each of which renders conversation UIs differently under React hydration, lazy loading, and dynamic DOM updates.
- It designed the smart chunking algorithm, including semantic boundary detection, token-aware splitting, overlap context, and code block preservation.
- It built the bridge injection layer using Chrome Manifest V3 scripting, cross-tab messaging, and target text-area detection.
- It authored the context preservation engine for system instructions, role-aware structure, topic detection, and rich export formatting.

I architected the overall system, shaped the product flow, and iterated on the experience so the extension feels like a complete tool rather than a technical prototype.

## Supported Platforms

| Platform | Status | Notes |
| --- | --- | --- |
| ChatGPT | ✅ Supported | Conversation extraction and Markdown export |
| Claude | ✅ Supported | Rich structure preservation and bridge support |
| Gemini | ✅ Supported | Extraction plus bridge injection into text areas |
| Perplexity | ✅ Supported | Conversation capture and structured export |
| Copilot | ✅ Supported | Extraction support for the current experience |

## Tech Stack

- React 18
- TypeScript (strict mode)
- Vite
- Tailwind CSS
- Chrome Manifest V3
- Chrome extension APIs (`scripting`, `tabs`, `storage`, `downloads`)

## Screenshots
![alt text](ConvoSync.png)

## License

ConvoSync is released under the MIT License.
