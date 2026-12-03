import type { Conversation } from "../models";
import { sanitizeGenUiMarkup, type SanitizeMarkupOptions } from "../engine/formatter";

/** Serializes a normalized conversation to readable, portable Markdown. */
export function conversationToMarkdown(
  conversation: Conversation,
  options: SanitizeMarkupOptions = {}
): string {
  const heading = `# ${conversation.title || "Untitled conversation"}`;
  const source = `> Source: ${conversation.platform} · ${conversation.sourceUrl}`;
  const turns = conversation.messages.map((message) => {
    const role = message.role === "assistant" ? "Assistant" : message.role === "user" ? "User" : capitalize(message.role);
    const body = sanitizeGenUiMarkup(message.content, options).trim();
    return `## ${role}\n\n${body}`;
  });
  return [heading, source, ...turns].join("\n\n").trim() + "\n";
}

function capitalize(value: string): string {
  return value ? `${value[0].toUpperCase()}${value.slice(1)}` : "Unknown";
}
