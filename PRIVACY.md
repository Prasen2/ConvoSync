# ConvoSync Privacy Policy

**Effective Date:** November 27, 2026

ConvoSync is a local-first browser extension designed to help you export and transfer your own AI conversations and attachments between AI workspaces without relying on any external backend server.

## 1. Data We Do Not Collect

ConvoSync does **not** operate any backend server, telemetry endpoint, analytics tracker, or crash reporter. We do **not** collect, transmit, sell, or share:
- Your conversation prompts, responses, code blocks, or attachments
- Your AI platform authentication cookies or session tokens
- Your browsing history, IP address, or personal identifiers

All processing—including network payload parsing, `<canvas>`/`<svg>` PNG rasterization, prompt formatting, PDF generation, and token chunking—happens locally inside your browser.

## 2. Where Data Is Stored Locally

- **`IndexedDB` (`ConvoSyncAssetsDB`):** Extracted images and documents are staged temporarily inside the extension's private `IndexedDB` origin. Records are automatically purged after **24 hours** (`ASSET_TTL_MS`), or immediately when you click **Clear / Reset** or close the tab.
- **`chrome.storage.session` / `chrome.storage.local`:** Stores per-tab extracted conversation state, image selection toggles, and active tab platform/route metadata locally on your device so the popup restores your work when reopened. Tab state is automatically deleted when the tab closes (`tabs.onRemoved`). You can clear extension data at any time via **Clear / Reset** or by clearing browser extension storage.

## 3. Network Requests Made by the Extension

ConvoSync only initiates network requests directly from your browser to load assets belonging to the conversation or image you explicitly choose to extract:
- **First-party AI endpoints & CDNs** (`chatgpt.com`, `chat.openai.com`, `oaiusercontent.com`, `claude.ai`, `claudeusercontent.com`, `anthropic.com`): Requested using your existing browser session (`credentials: "include"`) solely to hydrate an already-open conversation or fetch signed images/attachments within that conversation.
- **External public image CDNs** (only when an AI response embeds third-party images and in-page `<canvas>` capture is blocked by CORS): Requested over HTTPS (`credentials: "omit"`, no cookies sent, private/local network hosts blocked) using the optional `"https://*/*"` host permission if you explicitly approve it.

No data is ever sent to any ConvoSync-operated or third-party analytics domain.

## 4. Permissions Summary

ConvoSync requests only the browser permissions required to read active AI conversations, capture single images via the right-click context menu (`contextMenus`), stage attachments locally, export PDFs, and inject context into your chosen target AI tab. See the [README](README.md#permissions--privacy-breakdown) for a permission-by-permission breakdown.

## 5. Contact

For privacy questions or security reports, please open an issue in the ConvoSync GitHub repository.
