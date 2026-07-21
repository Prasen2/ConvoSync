import type { Conversation, Message } from "../models";
import type { Chunk } from "./chunker";

/** A compact, portable record of information required to continue a conversation safely. */
export interface ContextSnapshot {
  systemInstructions: string[];
  conversationSummary: string;
  keyTopics: string[];
  fileReferences: string[];
  totalMessages: number;
  sourcePlatform: string;
}

export type BridgeTarget = "gemini" | "claude" | "generic";

/**
 * Preserves the high-value context from an extracted conversation using local heuristics.
 *
 * @example
 * preserveContext(conversation).systemInstructions // => all system-message contents, in order
 */
export function preserveContext(conversation: Conversation): ContextSnapshot {
  const systemInstructions = conversation.messages.filter((message) => message.role === "system").map((message) => message.content.trim()).filter(Boolean);
  const fileReferences = [...new Set(conversation.messages.flatMap((message) => message.attachments.map((attachment) => attachment.filename)).filter(Boolean))];
  const keyTopics = extractTopics(conversation.messages);
  return {
    systemInstructions,
    conversationSummary: summarizeConversation(conversation, keyTopics),
    keyTopics,
    fileReferences,
    totalMessages: conversation.messages.length,
    sourcePlatform: conversation.platform
  };
}

/**
 * Produces a target-appropriate continuation prompt for a single conversation chunk.
 * The chunk's summary and context-marked overlap make every segment independently useful.
 *
 * @example
 * generateBridgePrompt(snapshot, chunk, "gemini") // => "# Conversation continuation\n..."
 */
export function generateBridgePrompt(snapshot: ContextSnapshot, chunk: Chunk, targetPlatform: BridgeTarget): string {
  const topics = snapshot.keyTopics.length > 0 ? snapshot.keyTopics.join(", ") : "the current discussion";
  const segment = `segment ${chunk.index + 1} of ${chunk.totalChunks || 1}`;
  const continuation = chunk.isContinuation ? ` This segment continues from where we left off with: ${chunk.summary}` : "";
  const opening = `I'm continuing a conversation from ${snapshot.sourcePlatform}. Here's what we've covered so far: ${snapshot.conversationSummary} The following is ${segment} from our discussion about ${topics}.${continuation}`;
  const transcript = formatMessages(chunk.messages);
  const instructions = snapshot.systemInstructions.length > 0 ? snapshot.systemInstructions.join("\n\n") : "None recorded.";

  if (targetPlatform === "claude") {
    return `<context>\n<summary>${escapeXml(opening)}</summary>\n<system_instructions>${escapeXml(instructions)}</system_instructions>\n<conversation>\n${escapeXml(transcript)}\n</conversation>\n</context>`;
  }
  if (targetPlatform === "gemini") {
    return `# Conversation continuation\n\n## Context\n${opening}\n\n## System instructions\n${instructions}\n\n## Conversation segment\n${transcript}`;
  }
  return `${opening}\n\nSystem instructions:\n${instructions}\n\nConversation:\n${transcript}`;
}

function summarizeConversation(conversation: Conversation, topics: string[]): string {
  if (conversation.messages.length === 0) return "This conversation is empty.";
  const userCount = conversation.messages.filter((message) => message.role === "user").length;
  const assistantCount = conversation.messages.filter((message) => message.role === "assistant").length;
  const topicSentence = topics.length > 0 ? `The discussion centers on ${topics.slice(0, 4).join(", ")}.` : "The discussion has no clear recurring topic yet.";
  const firstMeaningful = conversation.messages.find((message) => message.content.trim().length > 0)?.content.trim() ?? "";
  const opening = firstMeaningful ? `It begins with: “${truncate(firstMeaningful, 180)}”.` : "It begins without readable message content.";
  return `${topicSentence} It contains ${userCount} user and ${assistantCount} assistant messages. ${opening}`;
}

function extractTopics(messages: Message[]): string[] {
  const stopWords = new Set(["about", "after", "again", "also", "been", "being", "could", "from", "have", "into", "just", "more", "that", "than", "their", "there", "these", "they", "this", "what", "when", "with", "would", "your"]);
  const counts = new Map<string, number>();
  messages.map((message) => message.content).join(" ").toLowerCase().match(/[a-z][a-z0-9-]{2,}/g)?.forEach((word) => {
    if (!stopWords.has(word)) counts.set(word, (counts.get(word) ?? 0) + 1);
  });
  return [...counts.entries()].sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0])).slice(0, 6).map(([word]) => word);
}

function formatMessages(messages: Message[]): string {
  return messages.map((message) => `### ${message.role.toUpperCase()}\n${message.content.trim()}`).join("\n\n");
}

function escapeXml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function truncate(value: string, maximum: number): string {
  return value.length > maximum ? `${value.slice(0, maximum - 1).trimEnd()}…` : value;
}
