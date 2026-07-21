import type { Conversation } from "../core/models";
import { injectIntoTarget, isTargetPageSupported } from "../core/bridge/injector";
import type { BridgeInjectionResponse, ExtensionRequest, ExtensionResponse, RuntimeMessage, RuntimeResponse } from "../core/messages";

const LAST_CONVERSATION_KEY = "lastConversation";
const LAST_DETECTED_PLATFORM_KEY = "lastDetectedPlatform";

/** Coordinates popup requests and keeps the latest extraction in local extension storage. */
chrome.runtime.onMessage.addListener((request: RuntimeMessage, sender, sendResponse: (response: RuntimeResponse) => void) => {
  if (request.type === "CONVOSYNC_PLATFORM_DETECTED") {
    // Store only page/platform metadata; conversation text is never sent to the service worker here.
    void chrome.storage.local.set({
      [LAST_DETECTED_PLATFORM_KEY]: { platform: request.platform, url: request.url, tabId: sender.tab?.id, detectedAt: new Date().toISOString() }
    });
    console.debug("[ConvoSync] Supported platform detected", { platform: request.platform, tabId: sender.tab?.id });
    return false;
  }
  if (request.type === "CONVOSYNC_GET_LAST_CONVERSATION") {
    void chrome.storage.local.get(LAST_CONVERSATION_KEY).then((stored) => {
      const conversation = stored[LAST_CONVERSATION_KEY] as Conversation | undefined;
      sendResponse(conversation ? { ok: true, conversation } : { ok: false, error: "No saved conversation yet." });
    });
    return true;
  }

  if (request.type === "CONVOSYNC_BRIDGE_INJECT") {
    void findTargetTab(request.target)
      .then((tab) => {
        if (tab?.id === undefined) {
          const response: BridgeInjectionResponse = { success: false, method: "clipboard", targetFound: false, downloaded: [], failed: [], error: `Open ${request.target === "gemini" ? "Gemini" : "Claude"} in another tab first.` };
          sendResponse(response);
          return;
        }
        return injectIntoTarget(tab.id, {
          conversationContent: request.content,
          sourcePlatform: request.sourcePlatform,
          conversationTitle: request.conversationTitle,
          conversationId: request.conversationId,
          attachments: request.attachments
        }, request.target).then((result) => sendResponse({ ...result, targetFound: true }));
      })
      .catch((error: unknown) => sendResponse({ success: false, method: "clipboard", targetFound: false, downloaded: [], failed: [], error: error instanceof Error ? error.message : "Unable to locate the target tab." }));
    return true;
  }

  if (request.type !== "CONVOSYNC_EXTRACT_ACTIVE_CONVERSATION") return false;
  void chrome.tabs.query({ active: true, lastFocusedWindow: true })
    .then((tabs) => {
      const tabId = tabs[0]?.id;
      if (!tabId) throw new Error("No active browser tab found.");
      return chrome.tabs.sendMessage<ExtensionRequest, ExtensionResponse>(tabId, request);
    })
    .then(async (response) => {
      if (response.ok) await chrome.storage.local.set({ [LAST_CONVERSATION_KEY]: response.conversation });
      sendResponse(response);
    })
    .catch(() => sendResponse({ ok: false, error: "ConvoSync is unavailable on this page. Open a loaded ChatGPT conversation and try again." }));
  return true;
});

async function findTargetTab(target: "gemini" | "claude"): Promise<chrome.tabs.Tab | undefined> {
  const tabs = await chrome.tabs.query({});
  return tabs.find((tab) => tab.url !== undefined && isTargetPageSupported(tab.url, target));
}
