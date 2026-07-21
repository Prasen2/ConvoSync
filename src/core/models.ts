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
