import type { CodeBlock, Conversation, Message } from "../models";

/** Options controlling the size and continuity of exported conversation segments. */
export interface ChunkOptions {
  maxTokens?: number;
  overlapMessages?: number;
  preserveCodeBlocks?: boolean;
}

/** A portable, message-aligned conversation segment. */
export interface Chunk {
  id: string;
  index: number;
  totalChunks: number;
  messages: Message[];
  summary: string;
  tokenEstimate: number;
  isContinuation: boolean;
}

const DEFAULT_OPTIONS: Required<ChunkOptions> = {
  maxTokens: 4_000,
  overlapMessages: 2,
  preserveCodeBlocks: true
};

/**
 * Splits a conversation into token-aware, message-aligned chunks.
 *
 * Normal messages are never split. An unusually large message is only fragmented
 * at paragraph or fenced-code-block boundaries; an individual code block remains whole.
 *
 * @example
 * smartChunk({ messages: [userMessage, assistantMessage] } as Conversation, { maxTokens: 4_000 })
 * // => one chunk when the combined estimated token count is within 4,000.
 */
export function smartChunk(conversation: Conversation, options: ChunkOptions = {}): Chunk[] {
  const settings: Required<ChunkOptions> = { ...DEFAULT_OPTIONS, ...options };
  validateOptions(settings);
  if (conversation.messages.length === 0) return [];

  const sourceMessages = conversation.messages.flatMap((message) => splitOversizedMessage(message, settings));
  const chunks: Chunk[] = [];
  let current: Message[] = [];
  let currentTokens = 0;

  for (const message of sourceMessages) {
    const messageTokens = estimateMessageTokens(message);
    if (current.length > 0 && currentTokens + messageTokens > settings.maxTokens) {
      chunks.push(createChunk(conversation.id, chunks.length, current, currentTokens, chunks.length > 0));
      const overlap = contextualCopies(current.slice(-settings.overlapMessages));
      current = overlap;
      currentTokens = overlap.reduce((total, item) => total + estimateMessageTokens(item), 0);
    }

    current.push(message);
    currentTokens += messageTokens;
  }

  if (current.length > 0) chunks.push(createChunk(conversation.id, chunks.length, current, currentTokens, chunks.length > 0));
  const totalChunks = chunks.length;
  return chunks.map((chunk) => ({ ...chunk, totalChunks, summary: generateChunkSummary({ ...chunk, totalChunks }) }));
}

/**
 * Produces a short deterministic overview of a chunk without contacting an AI service.
 *
 * @example
 * generateChunkSummary(chunk) // => "Covers the user's request and the assistant's response about API design."
 */
export function generateChunkSummary(chunk: Chunk): string {
  if (chunk.messages.length === 0) return "This segment contains no messages.";
  const primary = chunk.messages.filter((message) => !message.metadata.isContext);
  const messages = primary.length > 0 ? primary : chunk.messages;
  const roles = new Set(messages.map((message) => message.role));
  const topics = extractKeywords(messages.map((message) => message.content), 3);
  const subject = topics.length > 0 ? ` about ${topics.join(", ")}` : "";
  if (roles.has("user") && roles.has("assistant")) return `Covers the user's request and the assistant's response${subject}.`;
  if (roles.has("user")) return `Contains user-provided context${subject}.`;
  if (roles.has("assistant")) return `Contains assistant analysis and guidance${subject}.`;
  return `Contains conversation context${subject}.`;
}

/** Estimates tokens using character count, weighting code at 1.5× normal prose. */
export function estimateMessageTokens(message: Message): number {
  const codeCharacters = message.codeBlocks.reduce((total, block) => total + block.code.length, 0);
  const proseCharacters = Math.max(0, message.content.length - codeCharacters);
  return Math.max(1, Math.ceil((proseCharacters + codeCharacters * 1.5) / 4));
}

function createChunk(conversationId: string, index: number, messages: Message[], tokenEstimate: number, isContinuation: boolean): Chunk {
  return {
    id: `${conversationId}-chunk-${index + 1}`,
    index,
    totalChunks: 0,
    messages,
    summary: "",
    tokenEstimate,
    isContinuation
  };
}

function contextualCopies(messages: Message[]): Message[] {
  return messages.map((message) => ({
    ...message,
    id: `${message.id}-context`,
    content: `[context]\n${message.content}`,
    codeBlocks: [...message.codeBlocks],
    attachments: [...message.attachments],
    metadata: { ...message.metadata, isContext: true }
  }));
}

function splitOversizedMessage(message: Message, settings: Required<ChunkOptions>): Message[] {
  if (estimateMessageTokens(message) <= settings.maxTokens) {
    return [settings.preserveCodeBlocks ? message : { ...message, codeBlocks: [] }];
  }
  const units = contentUnits(message.content);
  if (units.length < 2) return [message]; // A single huge code block is intentionally kept intact.

  const fragments: Message[] = [];
  let content = "";
  let index = 0;
  const flush = (): void => {
    const trimmed = content.trim();
    if (!trimmed) return;
    const codeBlocks = settings.preserveCodeBlocks ? message.codeBlocks.filter((block) => trimmed.includes(block.code)) : [];
    fragments.push({
      ...message,
      id: `${message.id}-part-${index + 1}`,
      content: trimmed,
      codeBlocks,
      attachments: index === 0 ? [...message.attachments] : [],
      metadata: { ...message.metadata, chunkFragment: true, fragmentIndex: index + 1 }
    });
    content = "";
    index += 1;
  };

  for (const unit of units) {
    const candidate = content ? `${content}\n\n${unit}` : unit;
    const candidateMessage: Message = {
      ...message,
      content: candidate,
      codeBlocks: settings.preserveCodeBlocks ? message.codeBlocks.filter((block) => candidate.includes(block.code)) : []
    };
    if (content && estimateMessageTokens(candidateMessage) > settings.maxTokens) flush();
    content = content ? `${content}\n\n${unit}` : unit;
  }
  flush();
  return fragments.length > 0 ? fragments : [message];
}

function contentUnits(content: string): string[] {
  // Fenced blocks are indivisible units; prose falls back to lines only when paragraphs are too large.
  const units: string[] = [];
  const expression = /```[\s\S]*?```/g;
  let cursor = 0;
  for (const match of content.matchAll(expression)) {
    units.push(...splitProse(content.slice(cursor, match.index)));
    units.push(match[0]);
    cursor = (match.index ?? 0) + match[0].length;
  }
  units.push(...splitProse(content.slice(cursor)));
  return units.filter((unit) => unit.trim().length > 0);
}

function splitProse(prose: string): string[] {
  return prose.split(/\n{2,}/).flatMap((paragraph) => paragraph.length > 8_000 ? paragraph.split("\n") : [paragraph]).map((part) => part.trim()).filter(Boolean);
}

function extractKeywords(values: string[], maximum: number): string[] {
  const stopWords = new Set(["about", "after", "again", "also", "been", "being", "could", "from", "have", "into", "just", "more", "that", "than", "their", "there", "these", "they", "this", "what", "when", "with", "would", "your"]);
  const counts = new Map<string, number>();
  values.join(" ").toLowerCase().match(/[a-z][a-z0-9-]{2,}/g)?.forEach((word) => {
    if (!stopWords.has(word)) counts.set(word, (counts.get(word) ?? 0) + 1);
  });
  return [...counts.entries()].sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0])).slice(0, maximum).map(([word]) => word);
}

function validateOptions(options: Required<ChunkOptions>): void {
  if (!Number.isFinite(options.maxTokens) || options.maxTokens < 1) throw new Error("maxTokens must be a positive number.");
  if (!Number.isInteger(options.overlapMessages) || options.overlapMessages < 0) throw new Error("overlapMessages must be a non-negative integer.");
}
