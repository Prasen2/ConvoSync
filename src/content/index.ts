import type { ExtensionRequest, ExtensionResponse } from "../core/messages";
import { detectPlatform, extractConversation } from "../core/parsers";

const detectedPlatform = detectPlatform(window.location.href);

if (detectedPlatform) {
  console.debug("[ConvoSync] Content script loaded", { platform: detectedPlatform, url: window.location.href });
  // This signal lets the service worker know a supported page is ready without collecting page content.
  void chrome.runtime.sendMessage({
    type: "CONVOSYNC_PLATFORM_DETECTED",
    platform: detectedPlatform,
    url: window.location.href
  }).catch((error: unknown) => console.debug("[ConvoSync] Unable to notify background of platform", error));
} else {
  console.debug("[ConvoSync] No supported platform detected", { url: window.location.href });
}

/** Receives read-only extraction requests from the popup via the service worker. */
chrome.runtime.onMessage.addListener((request: ExtensionRequest, _sender, sendResponse: (response: ExtensionResponse) => void) => {
  if (request.type !== "CONVOSYNC_EXTRACT_ACTIVE_CONVERSATION") return false;

  if (!detectedPlatform) {
    sendResponse({ ok: false, error: "ConvoSync does not support this page yet." });
    return false;
  }

  void extractConversation(detectedPlatform)
    .then((conversation) => sendResponse({ ok: true, conversation }))
    .catch((error: unknown) => {
      console.warn("[ConvoSync] Conversation extraction failed", error);
      sendResponse({ ok: false, error: error instanceof Error ? error.message : "Unable to extract this conversation." });
    });
  return true;
});
