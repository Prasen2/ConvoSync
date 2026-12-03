/** Output targets currently supported by ConvoSync's portable formatter. */
import type { Attachment } from "../models";
import type { TargetPlatform } from "../messages";

export type FormatTarget = "chatgpt" | "claude" | "markdown" | "bridge-with-files";

export interface SanitizeMarkupOptions {
  includeImages?: boolean;
  excludedImageUrls?: ReadonlyArray<string>;
  excludedImageFilenames?: ReadonlyArray<string>;
  imagePathMap?: Readonly<Record<string, string>>;
}

/** Metadata used to produce an honest Research Package manifest with staged files. */
export interface ResearchPackageOptions extends SanitizeMarkupOptions {
  sourcePlatform: string;
  conversationTitle: string;
  targetPlatform: TargetPlatform;
  packageFolder: string;
  attachments: Attachment[];
  downloaded: string[];
  failed: string[];
  uploadedFiles?: string[];
}

/**
 * Sanitizes ChatGPT GenUI / JSX markup outside Markdown fenced code blocks and inline code spans:
 * - Converts `<AsyncImage>` and `<AsyncImageGroup>` tags into clean `[Image: ...]` lines (or strips them if `includeImages: false`).
 * - Strips interactive `<button>...</button>` action controls and empty wrappers.
 * - Unwraps layout-only tags (`<box>`, `<row>`, `<grid>`, `<grid-item>`, `<text>`, `<title>`, `<icon/>`).
 * - Strips excluded image links or rewrites bundled image URLs when `imagePathMap` is provided.
 * - Decodes HTML entities (`&lt;`, `&gt;`, `&quot;`, `&amp;`) only outside code blocks/spans.
 */
export function sanitizeGenUiMarkup(text: string, options: SanitizeMarkupOptions = {}): string {
  if (!text) return "";

  const includeImages = options.includeImages ?? true;
  const excludedUrls = new Set((options.excludedImageUrls ?? []).filter(Boolean));
  const excludedFilenames = new Set((options.excludedImageFilenames ?? []).map((name) => name.toLowerCase()).filter(Boolean));
  const imagePathMap = options.imagePathMap ?? {};

  const isExcludedImageTarget = (label: string, rawUrl: string): boolean => {
    const cleanUrl = rawUrl.trim();
    if (!includeImages) return true;
    if (cleanUrl && excludedUrls.has(cleanUrl)) return true;
    const cleanLabel = label.trim().toLowerCase();
    if (cleanLabel && excludedFilenames.has(cleanLabel)) return true;
    return false;
  };

  const sanitized = transformOutsideCode(text, (prose) => {
    let out = prose;

    // 1. Remove interactive action prompt buttons and surrounding empty wrappers.
    out = out.replace(/<button\b[^>]*>[\s\S]*?<\/button>/gi, "");
    out = out.replace(/<button\b[^>]*\/>/gi, "");

    // 2. Convert <AsyncImage query="..." /> (and non-self-closing variants) into clean Markdown/image notes.
    out = out.replace(
      /<AsyncImage\b([^>]*?)(?:\/>|>[\s\S]*?<\/AsyncImage>)/gi,
      (_match, attrs: string) => {
        if (!includeImages) return "";
        const query = extractAttributeValue(attrs, "query") ?? extractAttributeValue(attrs, "alt");
        return query ? `\n[Image: ${query}]\n` : "";
      }
    );

    // 3. Expand <AsyncImageGroup query={["...", "..."]} /> into individual [Image: ...] lines.
    out = out.replace(
      /<AsyncImageGroup\b([^>]*?)(?:\/>|>[\s\S]*?<\/AsyncImageGroup>)/gi,
      (_match, attrs: string) => {
        if (!includeImages) return "";
        const groupMatch = attrs.match(/\bquery\s*=\s*\{?\s*\[([^\]]*)\]\s*\}?/i);
        if (!groupMatch?.[1]) return "";
        const queries = extractQuotedList(groupMatch[1]);
        if (queries.length === 0) return "";
        return `\n${queries.map((q) => `[Image: ${q}]`).join("\n")}\n`;
      }
    );

    // 4. Clean up empty <row> / <box> containers left behind after stripping buttons.
    out = out.replace(/<row\b[^>]*>\s*<\/row>/gi, "");
    out = out.replace(/<box\b[^>]*>\s*<\/box>/gi, "");

    // 5. Strip self-closing icons and unwrap layout-only GenUI tags while keeping inner text.
    out = out.replace(/<icon\b[^>]*\/>/gi, "");
    out = out.replace(/<icon\b[^>]*>[\s\S]*?<\/icon>/gi, "");
    out = out.replace(/<\/(?:box|row|grid|grid-item|text|title)>/gi, "\n");
    out = out.replace(/<(?:box|row|grid|grid-item|text|title)(?:\s[^>]*)?>/gi, "");

    // 6. Normalize empty Markdown image placeholders (`![Image: foo]()` -> `[Image: foo]` or strip when disabled).
    out = out.replace(/!\[([^\]]*)\]\(\s*\)/g, (_match, alt: string) => {
      if (!includeImages) return "";
      const cleanAlt = alt.trim();
      if (!cleanAlt) return "";
      return cleanAlt.toLowerCase().startsWith("image:") ? `[${cleanAlt}]` : `[Image: ${cleanAlt}]`;
    });

    // 7. Handle Markdown image syntax `![alt](url)` and explicit attachment links `[label](url)` for excluded/bundled images.
    out = out.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_match, alt: string, url: string) => {
      if (isExcludedImageTarget(alt, url)) return "";
      const mapped = imagePathMap[url];
      return mapped ? `![${alt}](${mapped})` : _match;
    });

    if (!includeImages) {
      out = out.replace(/^\s*\[Image:\s*[^\]]*\]\s*$/gim, "");
    }

    if (excludedUrls.size > 0 || excludedFilenames.size > 0) {
      out = out.replace(/(?<!!)\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (match, label: string, url: string) => {
        if (excludedUrls.has(url.trim()) || excludedFilenames.has(label.trim().toLowerCase())) {
          return "";
        }
        const mapped = imagePathMap[url];
        return mapped ? `[${label}](${mapped})` : match;
      });
    } else if (Object.keys(imagePathMap).length > 0) {
      out = out.replace(/(?<!!)\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (match, label: string, url: string) => {
        const mapped = imagePathMap[url];
        return mapped ? `[${label}](${mapped})` : match;
      });
    }

    // 8. Decode HTML entities outside code blocks/spans (&amp; decoded last to avoid double-unescaping).
    out = out
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, "\"")
      .replace(/&#39;|&apos;/g, "'")
      .replace(/&amp;/g, "&");

    return out;
  });

  return sanitized
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Converts portable conversation content into a target-friendly document format.
 * Code fences are retained and common platform-specific language labels are normalized.
 */
export function formatForTarget(
  content: string,
  target: FormatTarget,
  attachments: Attachment[] = [],
  options: SanitizeMarkupOptions = {}
): string {
  const sanitized = sanitizeGenUiMarkup(content, options);
  const normalized = normalizeCodeLanguages(normalizePlatformMarkup(sanitized)).trim();
  if (!normalized) return "";
  const filteredAttachments = filterIncludedAttachments(attachments, options);
  if (target === "bridge-with-files") return `${formatAttachmentSection(filteredAttachments)}\n\n${normalized}\n`;
  if (target === "claude") return formatForClaude(normalized);
  if (target === "chatgpt") return `# Conversation context\n\n${normalized}\n`;
  return `${normalized}\n`;
}

function filterIncludedAttachments(attachments: Attachment[], options: SanitizeMarkupOptions): Attachment[] {
  const includeImages = options.includeImages ?? true;
  const excludedUrls = new Set((options.excludedImageUrls ?? []).filter(Boolean));
  const excludedFilenames = new Set((options.excludedImageFilenames ?? []).map((name) => name.toLowerCase()).filter(Boolean));

  return attachments.filter((att) => {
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
  });
}

function formatAttachmentSection(attachments: Attachment[]): string {
  if (attachments.length === 0) return "";
  return [
    "[STAGED ATTACHMENTS]",
    ...attachments.map((attachment) => `- ${attachment.filename} (${attachment.type})`)
  ].join("\n");
}

/** Creates a paste/injection-ready Research Package manifest and transcript. */
export function formatResearchPackage(conversation: string, options: ResearchPackageOptions): string {
  const icon: Record<Attachment["type"], string> = {
    spreadsheet: "📊",
    pdf: "📄",
    image: "🖼️",
    code: "💻",
    document: "📝",
    other: "📎"
  };

  const uploaded = options.uploadedFiles ?? [];
  const uploadedSet = new Set(uploaded);
  const visibleAttachments = filterIncludedAttachments(options.attachments, options);

  const fileList = visibleAttachments.length > 0
    ? visibleAttachments.map((attachment) => {
      if (uploadedSet.has(attachment.filename)) {
        return `- ${icon[attachment.type]} ${attachment.filename} (attached directly to this message)`;
      }
      if (attachment.source === "direct-link") {
        return `- ${icon[attachment.type]} ${attachment.filename} (${attachment.type})`;
      }
      return `- ${icon[attachment.type]} ${attachment.filename} — Detected in ${options.sourcePlatform}; upload manually if not attached.`;
    }).join("\n")
    : "- No files were attached to this conversation.";

  const failureNote = options.failed.length > 0
    ? `Some assets could not be transferred automatically (${options.failed.join(", ")}). Re-attach them manually if needed.`
    : "";

  const targetName = options.targetPlatform === "claude" ? "Claude" : "ChatGPT";

  const statusSummary = [
    uploaded.length > 0 ? `${uploaded.length} file(s) attached` : null,
    options.downloaded.length > 0 ? `${options.downloaded.length} downloaded to ${options.packageFolder}/` : null
  ].filter(Boolean).join(" · ") || "No binary files attached";

  const cleanConversation = sanitizeGenUiMarkup(conversation, options);

  return [
    `[RESEARCH PACKAGE FROM ${options.sourcePlatform.toUpperCase()} -> ${targetName.toUpperCase()}]`,
    `Topic: ${options.conversationTitle}`,
    `Assets: ${statusSummary}`,
    fileList,
    "[CONVERSATION]",
    cleanConversation,
    failureNote
  ].filter(Boolean).join("\n\n") + "\n";
}

function transformOutsideCode(text: string, transform: (prose: string) => string): string {
  // Split on fenced code blocks first so multiline code blocks are never altered.
  return text
    .split(/(```[\s\S]*?```)/g)
    .map((segment, index) => {
      if (index % 2 === 1) return segment;
      // Split outside-fence prose on inline code spans (`...`).
      return segment
        .split(/(`[^`\n]+`)/g)
        .map((subSegment, subIndex) => (subIndex % 2 === 1 ? subSegment : transform(subSegment)))
        .join("");
    })
    .join("");
}

function extractAttributeValue(attrs: string, name: string): string | null {
  const doubleQuoted = attrs.match(new RegExp(`\\b${name}\\s*=\\s*"([^"]+)"`, "i"));
  if (doubleQuoted?.[1]) return doubleQuoted[1].trim();
  const singleQuoted = attrs.match(new RegExp(`\\b${name}\\s*=\\s*'([^']+)'`, "i"));
  return singleQuoted?.[1]?.trim() ?? null;
}

function extractQuotedList(rawList: string): string[] {
  const results: string[] = [];
  const regex = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)'/g;
  for (const match of rawList.matchAll(regex)) {
    const raw = match[1] ?? match[2] ?? "";
    const unescaped = raw.replace(/\\(["'\\])/g, "$1").trim();
    if (unescaped) results.push(unescaped);
  }
  return results;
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
  return `<conversation>\n<content>\n${escapeXmlOutsideCode(content)}\n</content>\n</conversation>`;
}

function escapeXmlOutsideCode(content: string): string {
  return content.split(/(```[\s\S]*?```)/g).map((part, index) => {
    if (index % 2 === 1) return part;
    return part.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }).join("");
}
