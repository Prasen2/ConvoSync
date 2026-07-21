import { preserveContext } from "../engine/context";
import { estimateMessageTokens } from "../engine/chunker";
import type { Conversation } from "../models";
import { conversationToMarkdown } from "../formatters/markdown";
import { conversationAttachments } from "../attachments";

/** Creates a structured, upload-ready plain-text source document for Google NotebookLM. */
export function exportToNotebookLM(conversation: Conversation): string {
  const context = preserveContext(conversation);
  const tokens = conversation.messages.reduce((total, message) => total + estimateMessageTokens(message), 0);
  const topics = context.keyTopics.length > 0 ? context.keyTopics.map((topic) => `- ${topic}`).join("\n") : "- No recurring topics detected";
  const files = context.fileReferences.length > 0 ? context.fileReferences.map((file) => `- ${file}`).join("\n") : "- No file references detected";
  const attachments = conversationAttachments(conversation.messages);
  const attachmentList = attachments.length > 0 ? attachments.map((attachment) => `- ${attachment.filename} (${attachment.type}): ${attachment.url}${attachment.description ? ` — ${attachment.description}` : ""}`).join("\n") : "- No attachments detected";
  const artifacts = conversation.messages.flatMap((message) => message.codeBlocks.map((block, index) => `### ${message.role} code ${index + 1}\n\n\`\`\`${block.language ?? ""}\n${block.code}\n\`\`\``));
  return [
    `# ${conversation.title || "Untitled conversation"}`,
    `Source: ${conversation.platform} | Extracted: ${new Date(conversation.extractedAt).toLocaleString()} | Total Messages: ${conversation.messages.length} | Estimated Tokens: ${tokens}`,
    "## Summary", context.conversationSummary,
    "## Key Topics", topics,
    "## File References", files,
    "## [ATTACHMENTS]", attachmentList,
    "## Full Conversation", conversationToMarkdown(conversation),
    "## Code & Artifacts", artifacts.length > 0 ? artifacts.join("\n\n") : "No code blocks or artifacts detected."
  ].join("\n\n").trim() + "\n";
}

/** Exports Markdown with a direct-link attachment appendix for portable sharing. */
export function exportToMarkdown(conversation: Conversation): string {
  const attachments = conversationAttachments(conversation.messages);
  const appendix = attachments.length > 0
    ? `## Attachments\n\n${attachments.map((attachment) => `- [${attachment.filename}](${attachment.url}) (${attachment.type})${attachment.description ? ` — ${attachment.description}` : ""}`).join("\n")}`
    : "";
  return [conversationToMarkdown(conversation).trim(), appendix].filter(Boolean).join("\n\n") + "\n";
}

/** Downloads text as a local file using the Downloads API, with an anchor fallback. */
export function downloadAsFile(content: string, filename: string): void {
  const blob = new Blob([content], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  if (chrome.downloads?.download) {
    void chrome.downloads.download({ url, filename, saveAs: true }).catch(() => triggerAnchorDownload(url, filename));
  } else {
    triggerAnchorDownload(url, filename);
  }
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** Copies text using the asynchronous clipboard API with a DOM fallback. */
export async function copyToClipboard(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    return;
  } catch {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    document.body.append(textarea);
    textarea.select();
    const copied = document.execCommand("copy");
    textarea.remove();
    if (!copied) throw new Error("Clipboard access was unavailable.");
  }
}

function triggerAnchorDownload(url: string, filename: string): void {
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
}
