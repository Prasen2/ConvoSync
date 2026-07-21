import type { Conversation } from "../models";

/** Serializes a normalized conversation to readable, portable Markdown. */
export function conversationToMarkdown(conversation: Conversation): string {
  const heading = `# ${conversation.title || "Untitled conversation"}`;
  const source = `> Source: ${conversation.platform} · ${conversation.sourceUrl}`;
  const turns = conversation.messages.map((message) => {
    const role = message.role === "assistant" ? "Assistant" : message.role === "user" ? "User" : capitalize(message.role);
    return `## ${role}\n\n${message.content.trim()}`;
  });
  return [heading, source, ...turns].join("\n\n").trim() + "\n";
}

function capitalize(value: string): string {
  return value ? `${value[0].toUpperCase()}${value.slice(1)}` : "Unknown";
}
