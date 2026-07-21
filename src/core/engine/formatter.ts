/** Output targets currently supported by ConvoSync's portable formatter. */
import type { Attachment } from "../models";

export type FormatTarget = "gemini" | "claude" | "markdown" | "notebooklm" | "bridge-with-files";

/** Metadata used to produce an honest, local-file Research Package manifest. */
export interface ResearchPackageOptions {
  sourcePlatform: string;
  conversationTitle: string;
  targetPlatform: "gemini" | "claude";
  packageFolder: string;
  attachments: Attachment[];
  downloaded: string[];
  failed: string[];
}

/**
 * Converts portable conversation content into a target-friendly document format.
 * Code fences are retained and common platform-specific language labels are normalized.
 *
 * @example
 * formatForTarget("```gpt-4\\nprint('hi')\\n```", "markdown")
 * // => "```python\\nprint('hi')\\n```"
 */
export function formatForTarget(content: string, target: FormatTarget, attachments: Attachment[] = []): string {
  const normalized = normalizeCodeLanguages(normalizePlatformMarkup(content)).trim();
  if (!normalized) return "";
  if (target === "bridge-with-files") return `${formatAttachmentSection(attachments)}\n\n${normalized}\n`;
  if (target === "claude") return formatForClaude(normalized);
  if (target === "gemini") return `# Conversation context\n\n${normalized}\n`;
  if (target === "notebooklm") return formatForNotebookLm(normalized);
  return `${normalized}\n`;
}

function formatAttachmentSection(attachments: Attachment[]): string {
  if (attachments.length === 0) return "";
  return ["[FILES TO DOWNLOAD LOCALLY]", "Files from this conversation must be downloaded locally and uploaded manually to the target AI.", ...attachments.map((attachment) => `- ${attachment.filename} (${attachment.type})`)].join("\n");
}

/** Creates a paste-ready Research Package manifest without exposing auth-protected file URLs. */
export function formatResearchPackage(conversation: string, options: ResearchPackageOptions): string {
  const icon: Record<Attachment["type"], string> = { spreadsheet: "📊", pdf: "📄", image: "🖼️", code: "💻", document: "📝", other: "📎" };
  const fileList = options.attachments.length > 0
    ? options.attachments.map((attachment) => attachment.source === "direct-link"
      ? `- ${icon[attachment.type]} ${attachment.filename} (${attachment.type})`
      : `- ${icon[attachment.type]} ${attachment.filename} — Detected in conversation. Download manually from ${options.sourcePlatform}, then upload here.`).join("\n")
    : "- No files were attached to this conversation.";
  const failureNote = options.failed.length > 0
    ? `\nSome files could not be downloaded (${options.failed.join(", ")}). Re-generate them in the target platform if needed.\n`
    : "";
  return [
    `[RESEARCH PACKAGE FROM ${options.sourcePlatform.toUpperCase()}]`,
    `Topic: ${options.conversationTitle}`,
    `Files: ${options.downloaded.length} downloaded to ${options.packageFolder}/`,
    fileList,
    "[CONVERSATION]",
    conversation.trim(),
    "[NEXT STEPS]",
    `1. Your files are in ${options.packageFolder}/`,
    `2. Open ${options.targetPlatform === "claude" ? "Claude" : "Gemini"}`,
    "3. Upload the files using the \"+\" or paperclip icon",
    "4. Paste this message to continue your research",
    failureNote.trim()
  ].filter(Boolean).join("\n\n") + "\n";
}

function normalizePlatformMarkup(content: string): string {
  return content
    .replace(/<details>\s*<summary>([^<]+)<\/summary>/gi, "**$1**\n")
    .replace(/<\/details>/gi, "")
    .replace(/\[context\]\s*/gi, "[Context from previous segment]\n")
    .replace(/\n{3,}/g, "\n\n");
}

function normalizeCodeLanguages(content: string): string {
  const aliases: Record<string, string> = {
    "gpt-4": "python", "gpt4": "python", "py": "python", "js": "javascript", "ts": "typescript",
    "sh": "bash", "shell": "bash", "c++": "cpp", "c#": "csharp", "text": ""
  };
  return content.replace(/^```([^\s\n`]*)/gm, (_match, language: string) => {
    const normalized = aliases[language.toLowerCase()] ?? language.toLowerCase();
    return `\`\`\`${normalized}`;
  });
}

function formatForClaude(content: string): string {
  // XML tagging keeps the transcript structurally clear when pasted into Claude.
  return `<conversation>\n<content>\n${escapeXmlOutsideCode(content)}\n</content>\n</conversation>`;
}

function formatForNotebookLm(content: string): string {
  const title = content.match(/^#\s+(.+)$/m)?.[1] ?? "ConvoSync conversation export";
  return `# ${title}\n\n## Source document\nExported by ConvoSync for NotebookLM.\n\n## Conversation transcript\n\n${content}\n`;
}

function escapeXmlOutsideCode(content: string): string {
  return content.split(/(```[\s\S]*?```)/g).map((part, index) => {
    if (index % 2 === 1) return part;
    return part.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }).join("");
}
