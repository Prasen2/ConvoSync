import type { Conversation, ParsedConversation } from "../models";
import { harvestChatGptTurnImages, isChatGptPage, parseChatGptConversation, parseChatGptNetworkPayload, parseChatGptSsePayload } from "./chatgpt";
import { isClaudePage, parseClaudeConversation, parseClaudeNetworkPayload, parseClaudeSsePayload, waitForClaudeConversation } from "./claude";

export type SupportedPlatform = "chatgpt" | "claude";
export type { ParsedConversation };

/** Detects the supported platform represented by a page URL. */
export function detectPlatform(url: string): SupportedPlatform | null {
  try {
    const parsed = new URL(url);
    if (parsed.hostname === "chatgpt.com" || parsed.hostname === "chat.openai.com") return "chatgpt";
    if (parsed.hostname === "claude.ai" || parsed.hostname.endsWith(".claude.ai") || parsed.hostname === "anthropic.com" || parsed.hostname.endsWith(".anthropic.com")) return "claude";
    return null;
  } catch {
    return null;
  }
}

/** Extracts the active conversation ID from a platform's SPA pathname. */
export function extractConversationIdFromUrl(platform: SupportedPlatform, pathname: string): string | null {
  if (platform === "chatgpt") {
    const match = pathname.match(/\/(?:c|share)\/([a-zA-Z0-9-]+)/);
    return match?.[1] ?? null;
  }
  const match = pathname.match(/\/(?:chat|share)\/([a-zA-Z0-9-]+)/);
  return match?.[1] ?? null;
}

/**
 * Tier 3: Waits for dynamic DOM content as needed, then extracts a conversation using DOM fallbacks.
 */
export async function extractConversation(platform: string, documentRoot: Document = document): Promise<Conversation> {
  const detected = detectPlatform(platform) ?? (platform as SupportedPlatform);
  try {
    switch (detected) {
      case "chatgpt":
        if (!isChatGptPage(documentRoot.location)) throw new Error("Open a ChatGPT conversation before extracting.");
        return parseChatGptConversation(documentRoot);
      case "claude":
        if (!isClaudePage(documentRoot.location)) throw new Error("Open a Claude conversation before extracting.");
        await waitForClaudeConversation(documentRoot);
        return parseClaudeConversation(documentRoot);
      default:
        throw new Error("ConvoSync supports ChatGPT and Claude on their conversation pages.");
    }
  } catch (error) {
    console.warn("[ConvoSync] Platform extraction failed", { platform: detected, error });
    throw error instanceof Error ? error : new Error("ConvoSync could not extract this conversation. Please reload the page and try again.");
  }
}

export {
  harvestChatGptTurnImages,
  parseChatGptNetworkPayload,
  parseChatGptSsePayload,
  parseClaudeNetworkPayload,
  parseClaudeSsePayload
};
