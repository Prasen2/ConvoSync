import type { Attachment, Conversation } from "./models";

export type ExtensionRequest =
  | { type: "CONVOSYNC_EXTRACT_ACTIVE_CONVERSATION" }
  | { type: "CONVOSYNC_GET_LAST_CONVERSATION" }
  | {
    type: "CONVOSYNC_BRIDGE_INJECT";
    target: "gemini" | "claude";
    content: string;
    sourcePlatform: string;
    conversationTitle: string;
    conversationId: string;
    attachments: Attachment[];
  };

/** A best-effort page-presence signal sent when a supported content script loads. */
export interface PlatformDetectedNotification {
  type: "CONVOSYNC_PLATFORM_DETECTED";
  platform: "chatgpt" | "claude" | "gemini";
  url: string;
}

export type RuntimeMessage = ExtensionRequest | PlatformDetectedNotification;

export type ExtensionResponse =
  | { ok: true; conversation: Conversation }
  | { ok: false; error: string };

/** Response returned after the service worker locates and bridges into a target tab. */
export interface BridgeInjectionResponse {
  success: boolean;
  method: "injected" | "clipboard";
  error?: string;
  targetFound: boolean;
  downloaded: string[];
  failed: string[];
}

export type RuntimeResponse = ExtensionResponse | BridgeInjectionResponse;
