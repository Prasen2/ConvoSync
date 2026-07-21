import type { Conversation } from "../models";
import { isChatGptPage, parseChatGptConversation } from "./chatgpt";
import { isClaudePage, parseClaudeConversation, waitForClaudeConversation } from "./claude";
import { isGeminiPage, parseGeminiConversation, waitForGeminiConversation } from "./gemini";

export type SupportedPlatform = "chatgpt" | "claude" | "gemini";

/** Detects the supported platform represented by a page URL. */
export function detectPlatform(url: string): SupportedPlatform | null {
  try {
    const parsed = new URL(url);
    if (parsed.hostname === "chatgpt.com" || parsed.hostname === "chat.openai.com") return "chatgpt";
    if (parsed.hostname === "claude.ai" || parsed.hostname.endsWith(".claude.ai") || parsed.hostname === "anthropic.com" || parsed.hostname.endsWith(".anthropic.com")) return "claude";
    if (parsed.hostname === "gemini.google.com" && parsed.pathname.startsWith("/app")) return "gemini";
    return null;
  } catch {
    return null;
  }
}

/**
 * Waits for dynamic content as needed, then extracts a conversation for the supplied
 * platform name or URL. Errors are normalized for display in the extension popup.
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
      case "gemini":
        if (!isGeminiPage(documentRoot.location)) throw new Error("Open a Gemini conversation before extracting.");
        await waitForGeminiConversation(documentRoot);
        return parseGeminiConversation(documentRoot);
      default:
        throw new Error("ConvoSync supports ChatGPT, Claude, and Gemini on their conversation pages.");
    }
  } catch (error) {
    console.warn("[ConvoSync] Platform extraction failed", { platform: detected, error });
    throw error instanceof Error ? error : new Error("ConvoSync could not extract this conversation. Please reload the page and try again.");
  }
}
