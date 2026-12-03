import type { AssetTransferMode } from "./storage/asset-db";

/** Supported origins from which ConvoSync can read a conversation. */
export type Platform = "chatgpt" | "claude" | "gemini" | "perplexity" | "copilot" | "unknown";

/** Canonical roles used internally, independent of a platform's UI labels. */
export type MessageRole = "system" | "user" | "assistant" | "tool" | "unknown";

export interface CodeBlock {
  language?: string;
  code: string;
}

export type AttachmentType = "spreadsheet" | "pdf" | "image" | "code" | "document" | "other";
export type AttachmentSource = "direct-link" | "component-extracted" | "inferred";
export type AttachmentConfidence = "high" | "medium" | "low";
export type AttachmentCaptureKind = "img" | "canvas" | "svg" | "document" | "link";

/** A visible file, download, artifact, or image referenced by a conversation turn. */
export interface Attachment {
  type: AttachmentType;
  filename: string;
  url: string;
  /** How confidently ConvoSync recovered a usable download location. */
  source: AttachmentSource;
  confidence: AttachmentConfidence;
  /** Human-readable explanation of how this attachment was detected. */
  reason: string;
  description?: string;
  mimeType?: string;
  /** Transient local DOM capture key used during content-script extraction before IndexedDB staging. */
  captureId?: string;
  /** How this attachment was discovered in the source DOM. */
  captureKind?: AttachmentCaptureKind;
  /** Message turn index where this attachment appeared. */
  turnIndex?: number;
  /** ID of the staged asset in ConvoSyncAssetsDB once captured and normalized. */
  assetId?: string;
  /** How the staged asset will be injected into the target LLM. */
  transferMode?: AssetTransferMode;
  /** Byte size of the staged Blob or serialized XML payload. */
  sizeBytes?: number;
  /** Non-fatal capture warning (e.g., expired signed CDN URL). */
  captureError?: string;
}

/** A single normalized turn of an AI conversation. */
export interface Message {
  id: string;
  role: MessageRole;
  content: string;
  codeBlocks: CodeBlock[];
  attachments: Attachment[];
  createdAt?: string;
  metadata: Record<string, string | number | boolean | null>;
}

/** A loss-minimizing representation of a parsed conversation. */
export interface Conversation {
  id: string;
  title: string;
  sourceUrl: string;
  platform: Platform;
  extractedAt: string;
  messages: Message[];
  metadata: Record<string, string | number | boolean | null>;
}

/** Alias used by the 3-tier extraction pipeline. */
export type ParsedConversation = Conversation;

export interface Chunk {
  id: string;
  conversationId: string;
  index: number;
  content: string;
  estimatedTokens: number;
  messageIds: string[];
  continuesPrevious: boolean;
  continuesNext: boolean;
}
