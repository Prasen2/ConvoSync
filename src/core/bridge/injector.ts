import { downloadAttachments, type AttachmentDownloadResult } from "./downloader";
import { formatResearchPackage } from "../engine/formatter";
import type { Attachment } from "../models";

export type BridgeTarget = "gemini" | "claude";

/** Result of attempting to put bridge content into an AI platform's composer. */
export interface InjectionResult extends AttachmentDownloadResult {
  success: boolean;
  method: "injected" | "clipboard";
  error?: string;
}

/** Data needed to create a local-file Research Package for a target AI platform. */
export interface ResearchPackageInput {
  conversationContent: string;
  sourcePlatform: string;
  conversationTitle: string;
  conversationId: string;
  attachments: Attachment[];
}

/** Returns whether a URL belongs to the requested bridge target. */
export function isTargetPageSupported(url: string, target: BridgeTarget): boolean {
  try {
    const parsed = new URL(url);
    return target === "gemini"
      ? parsed.hostname === "gemini.google.com" && parsed.pathname.startsWith("/app")
      : parsed.hostname === "claude.ai" || parsed.hostname.endsWith(".claude.ai");
  } catch {
    return false;
  }
}

/**
 * Inserts text into a supported target's visible composer, falling back to a local copy.
 * The injected function is intentionally self-contained because MV3 serializes it into the tab.
 */
export async function injectIntoTarget(tabId: number, researchPackage: ResearchPackageInput, target: BridgeTarget): Promise<InjectionResult> {
  if (!researchPackage.conversationContent.trim()) return { success: false, method: "clipboard", error: "There is no bridge content to send.", downloaded: [], failed: [] };
  const packageFolder = `~/Downloads/ConvoSync/${researchPackage.conversationId}`;
  const downloads = await downloadAttachments(researchPackage.attachments, researchPackage.conversationId);
  const content = formatResearchPackage(researchPackage.conversationContent, {
    sourcePlatform: researchPackage.sourcePlatform,
    conversationTitle: researchPackage.conversationTitle,
    targetPlatform: target,
    packageFolder,
    attachments: researchPackage.attachments,
    downloaded: downloads.downloaded,
    failed: downloads.failed
  });
  try {
    const [result] = await chrome.scripting.executeScript({
      target: { tabId },
      args: [content, target],
      func: (value: string, platform: BridgeTarget): boolean => {
        const selectors = platform === "gemini"
          ? ["[contenteditable='true'][role='textbox']", "[contenteditable='true']", "textarea[role='textbox']"]
          : ["textarea[data-testid='chat-input']", "textarea[placeholder]", "[contenteditable='true'][role='textbox']"];
        const element = selectors.map((selector) => document.querySelector<HTMLElement>(selector)).find(Boolean);
        if (!element) return false;
        element.focus();
        if (element instanceof HTMLTextAreaElement || element instanceof HTMLInputElement) {
          const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value")?.set;
          setter?.call(element, value);
        } else {
          element.textContent = value;
        }
        element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: value }));
        element.dispatchEvent(new Event("change", { bubbles: true }));
        return true;
      }
    });
    if (result?.result) return { success: true, method: "injected", ...downloads };
  } catch (error) {
    console.warn("[ConvoSync] Target injection failed", error);
  }

  try {
    const [copied] = await chrome.scripting.executeScript({
      target: { tabId },
      args: [content],
      func: async (value: string): Promise<boolean> => {
        try {
          await navigator.clipboard.writeText(value);
          return true;
        } catch {
          const textarea = document.createElement("textarea");
          textarea.value = value;
          textarea.style.position = "fixed";
          textarea.style.opacity = "0";
          document.body.append(textarea);
          textarea.select();
          const success = document.execCommand("copy");
          textarea.remove();
          return success;
        }
      }
    });
    if (copied?.result) return { success: true, method: "clipboard", ...downloads };
    return { success: false, method: "clipboard", error: "Could not find a target composer or copy the bridge content.", ...downloads };
  } catch (error) {
    return { success: false, method: "clipboard", error: error instanceof Error ? error.message : "Target injection and clipboard fallback failed.", ...downloads };
  }
}
