import type { Conversation, Message } from "../models";
import type { Chunk } from "./chunker";
import { sanitizeGenUiMarkup, type SanitizeMarkupOptions } from "./formatter";

/** A compact, portable record of information required to continue a conversation safely. */
export interface ContextSnapshot {
  systemInstructions: string[];
  conversationSummary: string;
  keyTopics: string[];
  fileReferences: string[];
  totalMessages: number;
  sourcePlatform: string;
}

export type BridgeTarget = "claude" | "generic";

const STOP_WORDS = new Set([
  "the", "and", "for", "are", "but", "not", "you", "all", "any", "can", "had", "her", "was", "one",
  "our", "out", "has", "have", "been", "from", "they", "will", "would", "there", "their", "what",
  "about", "which", "when", "make", "like", "time", "just", "know", "take", "into", "year", "your",
  "some", "could", "them", "than", "then", "now", "look", "only", "come", "over", "think", "also",
  "back", "after", "use", "how", "work", "first", "well", "way", "even", "new", "want", "because",
  "these", "give", "most", "with", "this", "that", "hey", "explain", "more", "such", "much", "many",
  "very", "here", "where", "why", "who", "whom", "whose", "been", "being", "does", "did", "doing",
  "done", "should", "shall", "might", "must", "need", "needs", "used", "using", "each", "other",
  "another", "same", "different", "both", "few", "more", "own", "through", "during", "before",
  "between", "under", "again", "further", "once", "here", "there", "please", "thanks", "thank",
  "hello", "sure", "okay", "yes", "yeah", "right", "tell", "show", "help", "let", "lets", "got",
  "get", "gets", "getting", "make", "makes", "made", "see", "seen", "say", "said", "says", "she",
  "him", "his", "hers", "its", "ours", "theirs", "yours", "myself", "yourself", "themselves",
  "while", "still", "since", "until", "without", "within", "against", "around", "along", "across",
  "above", "below", "really", "actually", "basically", "simply", "often", "always", "never",
  "sometimes", "maybe", "perhaps", "though", "although", "however", "therefore", "thus", "yet",
  "too", "very", "quite", "rather", "almost", "enough", "already", "ever", "every", "everything",
  "anything", "nothing", "something", "someone", "anyone", "everyone", "none", "either", "neither",
  "part", "parts", "thing", "things", "example", "examples", "attachment",
  // Stripped GenUI tags/attributes & image placeholders
  "asyncimage", "asyncimagegroup", "onclick", "genui", "box", "grid", "grid-item", "row",
  "button", "query", "icon", "image", "images", "title", "text"
]);

/**
 * Preserves the high-value context from an extracted conversation using local heuristics.
 */
export function preserveContext(
  conversation: Conversation,
  options: SanitizeMarkupOptions = {}
): ContextSnapshot {
  const excludedUrls = new Set((options.excludedImageUrls ?? []).filter(Boolean));
  const excludedFilenames = new Set((options.excludedImageFilenames ?? []).map((name) => name.toLowerCase()).filter(Boolean));
  const includeImages = options.includeImages ?? true;

  const systemInstructions = conversation.messages
    .filter((message) => message.role === "system")
    .map((message) => sanitizeGenUiMarkup(message.content, options).trim())
    .filter(Boolean);
  const fileReferences = [
    ...new Set(
      conversation.messages
        .flatMap((message) =>
          message.attachments
            .filter((att) => {
              const isImage =
                att.type === "image" ||
                att.captureKind === "img" ||
                att.captureKind === "canvas" ||
                att.captureKind === "svg" ||
                Boolean(att.mimeType?.toLowerCase().startsWith("image/"));
              if (!includeImages && isImage) return false;
              if (att.url && excludedUrls.has(att.url)) return false;
              if (excludedFilenames.has(att.filename.toLowerCase())) return false;
              return true;
            })
            .map((attachment) => attachment.filename)
        )
        .filter(Boolean)
    )
  ];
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
 * Single-chunk transfers preserve full verbatim turns without injecting a heuristic summary block.
 */
export function generateBridgePrompt(
  snapshot: ContextSnapshot,
  chunk: Chunk,
  targetPlatform: BridgeTarget,
  options: SanitizeMarkupOptions = {}
): string {
  const transcript = formatMessages(chunk.messages, options);
  const instructions = snapshot.systemInstructions.length > 0 ? snapshot.systemInstructions.join("\n\n") : "None recorded.";
  const needsContinuationFraming = (chunk.totalChunks || 1) > 1 || chunk.isContinuation;

  if (!needsContinuationFraming) {
    const hasInstructions = snapshot.systemInstructions.length > 0;
    if (targetPlatform === "claude") {
      const sysSection = hasInstructions
        ? `<system_instructions>${escapeXml(instructions)}</system_instructions>\n`
        : "";
      return `<context>\n${sysSection}<conversation>\n${escapeXml(transcript)}\n</conversation>\n</context>`;
    }
    return hasInstructions ? `System instructions:\n${instructions}\n\n${transcript}` : transcript;
  }

  const topics = snapshot.keyTopics.length > 0 ? snapshot.keyTopics.join(", ") : "the current discussion";
  const segment = `segment ${chunk.index + 1} of ${chunk.totalChunks || 1}`;
  const continuation = chunk.isContinuation ? ` This segment continues from where we left off with: ${chunk.summary}` : "";
  const opening = `I'm continuing a conversation from ${snapshot.sourcePlatform}. Here's what we've covered so far: ${snapshot.conversationSummary} The following is ${segment} from our discussion about ${topics}.${continuation}`;

  if (targetPlatform === "claude") {
    return `<context>\n<summary>${escapeXml(opening)}</summary>\n<system_instructions>${escapeXml(instructions)}</system_instructions>\n<conversation>\n${escapeXml(transcript)}\n</conversation>\n</context>`;
  }
  return `${opening}\n\nSystem instructions:\n${instructions}\n\nConversation:\n${transcript}`;
}

/** Extracts top non-stop-word topic keywords from prose outside fenced/inline code and GenUI tags. */
export function extractTopKeywords(values: string[], maximum: number = 6): string[] {
  const counts = new Map<string, number>();

  for (const raw of values) {
    const proseOnly = sanitizeGenUiMarkup(raw)
      .replace(/```[\s\S]*?```/g, " ")
      .replace(/`[^`\n]+`/g, " ")
      .replace(/https?:\/\/\S+/gi, " ")
      .toLowerCase();

    const tokens = proseOnly.match(/[a-z][a-z0-9-]{2,}/g);
    if (!tokens) continue;

    for (const token of tokens) {
      const cleaned = token.replace(/^-+|-+$/g, "");
      if (cleaned.length < 3 || /^\d+$/.test(cleaned) || STOP_WORDS.has(cleaned)) continue;
      counts.set(cleaned, (counts.get(cleaned) ?? 0) + 1);
    }
  }

  return [...counts.entries()]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .slice(0, maximum)
    .map(([word]) => word);
}

function summarizeConversation(conversation: Conversation, topics: string[]): string {
  if (conversation.messages.length === 0) return "This conversation is empty.";
  const userCount = conversation.messages.filter((message) => message.role === "user").length;
  const assistantCount = conversation.messages.filter((message) => message.role === "assistant").length;
  const topicSentence = topics.length > 0
    ? `The discussion centers on ${topics.slice(0, 4).join(", ")}.`
    : "The discussion has no clear recurring topic yet.";
  const firstMeaningful = sanitizeGenUiMarkup(
    conversation.messages.find((message) => message.content.trim().length > 0)?.content ?? ""
  ).trim();
  const opening = firstMeaningful
    ? `It begins with: “${truncate(firstMeaningful, 180)}”.`
    : "It begins without readable message content.";
  return `${topicSentence} It contains ${userCount} user and ${assistantCount} assistant messages. ${opening}`;
}

function extractTopics(messages: Message[]): string[] {
  return extractTopKeywords(messages.map((message) => message.content), 6);
}

function formatMessages(messages: Message[], options: SanitizeMarkupOptions = {}): string {
  return messages
    .map((message) => {
      const clean = sanitizeGenUiMarkup(message.content, options).trim();
      return `### ${message.role.toUpperCase()}\n${clean || "[Attachment]"}`;
    })
    .join("\n\n");
}

function escapeXml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function truncate(value: string, maximum: number): string {
  return value.length > maximum ? `${value.slice(0, maximum - 1).trimEnd()}…` : value;
}
