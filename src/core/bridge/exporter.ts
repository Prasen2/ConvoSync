import { sanitizeGenUiMarkup, type SanitizeMarkupOptions } from "../engine/formatter";
import type { Attachment, Conversation } from "../models";
import { conversationToMarkdown } from "../formatters/markdown";
import { blobToBase64, conversationAttachments, isImageAttachment } from "../attachments";
import type { DownloadFileResponse, ExtensionRequest } from "../messages";
import type { FileUploadAssetRecord, StagedAssetRecord } from "../storage/asset-db";
import {
  getAttachmentSelectionKey,
  getStandaloneImageSelectionKey,
  type TabStandaloneImage
} from "../storage/tab-state";

export interface ExportFilterOptions {
  includeImages?: boolean;
  excludedImageIds?: ReadonlyArray<string>;
  standaloneImages?: ReadonlyArray<TabStandaloneImage>;
  imagePathMap?: Readonly<Record<string, string>>;
}

interface ResolvedExportAttachments {
  included: Attachment[];
  sanitizeOptions: SanitizeMarkupOptions;
}

/** Resolves included attachments and markup sanitization rules respecting image toggles & selective removal. */
export function resolveExportAttachments(
  conversation: Conversation | null,
  options: ExportFilterOptions = {}
): ResolvedExportAttachments {
  const includeImages = options.includeImages ?? true;
  const excludedSet = new Set(options.excludedImageIds ?? []);
  const excludedUrls: string[] = [];
  const excludedFilenames: string[] = [];

  const convAttachments = conversation ? conversationAttachments(conversation.messages) : [];
  const standaloneAsAttachments: Attachment[] = (options.standaloneImages ?? []).map((img) => ({
    type: "image",
    filename: img.filename,
    url: img.url,
    source: "direct-link",
    confidence: "high",
    reason: "Captured via ConvoSync image context menu.",
    captureKind: "img",
    mimeType: img.mimeType,
    ...(img.assetId ? { assetId: img.assetId } : {}),
    ...(img.sizeBytes !== undefined ? { sizeBytes: img.sizeBytes } : {}),
    ...(img.captureError ? { captureError: img.captureError } : {})
  }));

  const seenKeys = new Set<string>();
  const combined: Array<{ attachment: Attachment; selectionKey: string }> = [];

  for (let i = 0; i < convAttachments.length; i += 1) {
    const att = convAttachments[i];
    const key = getAttachmentSelectionKey(att, i);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    combined.push({ attachment: att, selectionKey: key });
  }

  for (const img of options.standaloneImages ?? []) {
    const key = getStandaloneImageSelectionKey(img);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    const att = standaloneAsAttachments.find((item) => (item.assetId ?? "") === key || item.url === img.url);
    if (att) combined.push({ attachment: att, selectionKey: key });
  }

  const included: Attachment[] = [];
  for (const { attachment, selectionKey } of combined) {
    const isImage = isImageAttachment(attachment);
    const isExcluded =
      (isImage && !includeImages) ||
      excludedSet.has(selectionKey) ||
      (attachment.assetId ? excludedSet.has(attachment.assetId) : false);

    if (isExcluded) {
      if (attachment.url) excludedUrls.push(attachment.url);
      if (attachment.filename) excludedFilenames.push(attachment.filename);
      continue;
    }
    included.push(attachment);
  }

  return {
    included,
    sanitizeOptions: {
      includeImages,
      excludedImageUrls: excludedUrls,
      excludedImageFilenames: excludedFilenames,
      ...(options.imagePathMap ? { imagePathMap: options.imagePathMap } : {})
    }
  };
}

/** Exports Markdown with a direct-link attachment appendix, omitting disabled/excluded images cleanly. */
export function exportToMarkdown(conversation: Conversation, options: ExportFilterOptions = {}): string {
  const { included, sanitizeOptions } = resolveExportAttachments(conversation, options);
  const pathMap = options.imagePathMap ?? {};
  const appendix = included.length > 0
    ? `## Attachments\n\n${included.map((attachment) => {
      const targetUrl = pathMap[attachment.url] ?? attachment.url;
      return `- [${attachment.filename}](${targetUrl}) (${attachment.type})${attachment.description ? ` — ${attachment.description}` : ""}`;
    }).join("\n")}`
    : "";
  return [conversationToMarkdown(conversation, sanitizeOptions).trim(), appendix].filter(Boolean).join("\n\n") + "\n";
}

/** Exports standalone captured images as a clean Markdown manifest when no conversation is extracted. */
export function exportStandaloneImagesMarkdown(
  standaloneImages: ReadonlyArray<TabStandaloneImage>,
  options: ExportFilterOptions = {}
): string {
  const { included } = resolveExportAttachments(null, { ...options, standaloneImages });
  const pathMap = options.imagePathMap ?? {};
  if (included.length === 0) {
    return "# ConvoSync Captured Images\n\nNo images selected for export.\n";
  }
  const lines = included.map((attachment) => {
    const targetUrl = pathMap[attachment.url] ?? attachment.url;
    return `- ![${attachment.filename}](${targetUrl})`;
  });
  return `# ConvoSync Captured Images\n\n${lines.join("\n")}\n`;
}

export interface ZipBundleInput {
  conversation: Conversation | null;
  standaloneImages: ReadonlyArray<TabStandaloneImage>;
  stagedRecords: ReadonlyArray<StagedAssetRecord>;
  options?: ExportFilterOptions;
  markdownFilename?: string;
}

/**
 * Packages the exported Markdown and all included binary assets into a standard ZIP Blob,
 * omitting any unchecked/removed images from both `assets/` and Markdown links.
 */
export async function exportToZip(input: ZipBundleInput): Promise<Blob> {
  const options = input.options ?? {};
  const { included } = resolveExportAttachments(input.conversation, {
    ...options,
    standaloneImages: input.standaloneImages
  });

  const recordById = new Map<string, FileUploadAssetRecord>();
  for (const record of input.stagedRecords) {
    if (record.transferMode === "file_upload") {
      recordById.set(record.id, record);
    }
  }

  const zipEntries: Array<{ name: string; data: Uint8Array }> = [];
  const usedNames = new Set<string>();
  const imagePathMap: Record<string, string> = {};

  for (const attachment of included) {
    if (!attachment.assetId) continue;
    const record = recordById.get(attachment.assetId);
    if (!record) continue;

    const uniqueName = allocateUniqueZipFilename(record.filename || attachment.filename, usedNames);
    const relativePath = `assets/${uniqueName}`;
    const bytes = new Uint8Array(await record.blob.arrayBuffer());
    zipEntries.push({ name: relativePath, data: bytes });

    if (attachment.url) imagePathMap[attachment.url] = relativePath;
    if (record.sourceUrl) imagePathMap[record.sourceUrl] = relativePath;
  }

  const markdownContent = input.conversation
    ? exportToMarkdown(input.conversation, {
      ...options,
      standaloneImages: input.standaloneImages,
      imagePathMap
    })
    : exportStandaloneImagesMarkdown(input.standaloneImages, {
      ...options,
      imagePathMap
    });

  const mdFilename = input.markdownFilename ?? "conversation.md";
  const encoder = new TextEncoder();
  zipEntries.unshift({ name: mdFilename, data: encoder.encode(markdownContent) });

  return createZipBlob(zipEntries);
}

/** Downloads text as a local file via the background extension context, with an anchor fallback. */
export function downloadAsFile(content: string, filename: string): void {
  const blob = new Blob([content], { type: "text/plain;charset=utf-8" });
  void downloadBlobAsFile(blob, filename);
}

/**
 * Downloads a binary Blob via the persistent background script so opening the native
 * Save As dialog never revokes a popup-scoped `blob:` URL when the popup closes in Firefox.
 */
export async function downloadBlobAsFile(blob: Blob, filename: string): Promise<void> {
  if (typeof chrome !== "undefined" && chrome.runtime?.sendMessage) {
    const base64 = await blobToBase64(blob);
    const response = await new Promise<DownloadFileResponse>((resolve, reject) => {
      chrome.runtime.sendMessage<ExtensionRequest, DownloadFileResponse>(
        {
          type: "CONVOSYNC_DOWNLOAD_FILE",
          filename,
          mimeType: blob.type || "application/octet-stream",
          base64
        },
        (res) => {
          const lastErr = chrome.runtime.lastError;
          if (lastErr) {
            reject(new Error(lastErr.message || "Extension download messaging failed."));
            return;
          }
          if (!res) {
            reject(new Error("Background download handler returned an empty response."));
            return;
          }
          resolve(res);
        }
      );
    });
    if (!response.ok) {
      if (response.error === "DOWNLOADS_API_UNAVAILABLE") {
        const fallbackUrl = URL.createObjectURL(blob);
        triggerAnchorDownload(fallbackUrl, filename);
        window.setTimeout(() => URL.revokeObjectURL(fallbackUrl), 60_000);
        return;
      }
      throw new Error(response.error);
    }
    return;
  }

  const url = URL.createObjectURL(blob);
  if (typeof chrome !== "undefined" && chrome.downloads?.download) {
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

function allocateUniqueZipFilename(rawFilename: string, usedNames: Set<string>): string {
  const sanitized = (rawFilename || "asset.bin").replace(/[/\\:*?"<>|]+/g, "_");
  if (!usedNames.has(sanitized.toLowerCase())) {
    usedNames.add(sanitized.toLowerCase());
    return sanitized;
  }
  const dotIndex = sanitized.lastIndexOf(".");
  const stem = dotIndex > 0 ? sanitized.slice(0, dotIndex) : sanitized;
  const ext = dotIndex > 0 ? sanitized.slice(dotIndex) : "";
  let suffix = 2;
  while (usedNames.has(`${stem}-${suffix}${ext}`.toLowerCase())) {
    suffix += 1;
  }
  const unique = `${stem}-${suffix}${ext}`;
  usedNames.add(unique.toLowerCase());
  return unique;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let crc = i;
    for (let j = 0; j < 8; j += 1) {
      crc = (crc & 1) !== 0 ? (0xedb88320 ^ (crc >>> 1)) : (crc >>> 1);
    }
    table[i] = crc >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Creates a valid uncompressed (Store) PKZIP Blob with UTF-8 filenames and CRC-32 checksums. */
export function createZipBlob(entries: ReadonlyArray<{ name: string; data: Uint8Array }>): Blob {
  const encoder = new TextEncoder();
  const now = new Date();
  const dosTime =
    ((now.getHours() & 0x1f) << 11) |
    ((now.getMinutes() & 0x3f) << 5) |
    ((now.getSeconds() >> 1) & 0x1f);
  const dosDate =
    (((Math.max(1980, now.getFullYear()) - 1980) & 0x7f) << 9) |
    (((now.getMonth() + 1) & 0x0f) << 5) |
    (now.getDate() & 0x1f);

  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const data = entry.data;
    const checksum = crc32(data);

    const localHeader = new Uint8Array(30 + nameBytes.length);
    const localView = new DataView(localHeader.buffer);
    localView.setUint32(0, 0x04034b50, true);
    localView.setUint16(4, 20, true);
    localView.setUint16(6, 0x0800, true);
    localView.setUint16(8, 0, true);
    localView.setUint16(10, dosTime, true);
    localView.setUint16(12, dosDate, true);
    localView.setUint32(14, checksum, true);
    localView.setUint32(18, data.length, true);
    localView.setUint32(22, data.length, true);
    localView.setUint16(26, nameBytes.length, true);
    localView.setUint16(28, 0, true);
    localHeader.set(nameBytes, 30);

    localParts.push(localHeader, data);

    const centralHeader = new Uint8Array(46 + nameBytes.length);
    const centralView = new DataView(centralHeader.buffer);
    centralView.setUint32(0, 0x02014b50, true);
    centralView.setUint16(4, 20, true);
    centralView.setUint16(6, 20, true);
    centralView.setUint16(8, 0x0800, true);
    centralView.setUint16(10, 0, true);
    centralView.setUint16(12, dosTime, true);
    centralView.setUint16(14, dosDate, true);
    centralView.setUint32(16, checksum, true);
    centralView.setUint32(20, data.length, true);
    centralView.setUint32(24, data.length, true);
    centralView.setUint16(28, nameBytes.length, true);
    centralView.setUint16(30, 0, true);
    centralView.setUint16(32, 0, true);
    centralView.setUint16(34, 0, true);
    centralView.setUint16(36, 0, true);
    centralView.setUint32(38, 0, true);
    centralView.setUint32(42, offset, true);
    centralHeader.set(nameBytes, 46);

    centralParts.push(centralHeader);
    offset += localHeader.length + data.length;
  }

  const centralDirSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const eocd = new Uint8Array(22);
  const eocdView = new DataView(eocd.buffer);
  eocdView.setUint32(0, 0x06054b50, true);
  eocdView.setUint16(4, 0, true);
  eocdView.setUint16(6, 0, true);
  eocdView.setUint16(8, entries.length, true);
  eocdView.setUint16(10, entries.length, true);
  eocdView.setUint32(12, centralDirSize, true);
  eocdView.setUint32(16, offset, true);
  eocdView.setUint16(20, 0, true);

  const blobParts: BlobPart[] = [...localParts, ...centralParts, eocd].map((part) => {
    const copy = new Uint8Array(part.byteLength);
    copy.set(part);
    return copy.buffer;
  });
  return new Blob(blobParts, { type: "application/zip" });
}

export interface PdfBundleInput {
  conversation: Conversation | null;
  standaloneImages: ReadonlyArray<TabStandaloneImage>;
  stagedRecords: ReadonlyArray<StagedAssetRecord>;
  options?: ExportFilterOptions;
}

interface PdfJpegImage {
  data: Uint8Array;
  width: number;
  height: number;
  resourceName: string;
}

type PdfFontName = "F1" | "F2" | "F3" | "F4";

const PDF_PAGE_WIDTH = 612;
const PDF_PAGE_HEIGHT = 792;
const PDF_MARGIN_X = 48;
const PDF_MARGIN_TOP = 50;
const PDF_MARGIN_BOTTOM = 54;
const PDF_CONTENT_WIDTH = PDF_PAGE_WIDTH - PDF_MARGIN_X * 2;

/**
 * Generates a self-contained PDF 1.4 document from the extracted conversation and
 * included staged images, omitting disabled/excluded images cleanly.
 */
export async function exportToPdf(input: PdfBundleInput): Promise<Blob> {
  const options = input.options ?? {};
  const { included, sanitizeOptions } = resolveExportAttachments(input.conversation, {
    ...options,
    standaloneImages: input.standaloneImages
  });

  const includedAssetIds = new Set(
    included.map((att) => att.assetId).filter((id): id is string => Boolean(id))
  );
  const includedUrls = new Set(included.map((att) => att.url).filter(Boolean));

  const recordById = new Map<string, FileUploadAssetRecord>();
  for (const record of input.stagedRecords) {
    if (record.transferMode === "file_upload" && includedAssetIds.has(record.id)) {
      recordById.set(record.id, record);
    }
  }

  // Pre-convert included staged images to baseline JPEG XObjects.
  const jpegByAssetId = new Map<string, PdfJpegImage>();
  let imageSeq = 0;
  for (const [assetId, record] of recordById.entries()) {
    if (!record.mimeType.toLowerCase().startsWith("image/")) continue;
    const jpeg = await blobToPdfJpeg(record.blob);
    if (!jpeg) continue;
    imageSeq += 1;
    jpegByAssetId.set(assetId, {
      ...jpeg,
      resourceName: `Im${imageSeq}`
    });
  }

  const builder = new PdfDocumentBuilder();
  const title = input.conversation?.title?.trim() || "ConvoSync Captured Images";
  builder.addWrappedText(title, { font: "F2", size: 17, lineHeight: 22, color: [0.07, 0.09, 0.15] });

  if (input.conversation) {
    const platformName =
      input.conversation.platform === "chatgpt"
        ? "ChatGPT"
        : input.conversation.platform === "claude"
          ? "Claude"
          : input.conversation.platform;
    const extractedDate = new Date(input.conversation.extractedAt).toLocaleString();
    builder.addGap(3);
    builder.addWrappedText(
      `Source: ${platformName} | Extracted: ${extractedDate} | ${input.conversation.messages.length} messages`,
      { font: "F4", size: 9, lineHeight: 13, color: [0.35, 0.4, 0.48] }
    );
    if (input.conversation.sourceUrl) {
      builder.addWrappedText(input.conversation.sourceUrl, {
        font: "F4",
        size: 8.5,
        lineHeight: 12,
        color: [0.35, 0.4, 0.48]
      });
    }
  } else {
    builder.addGap(3);
    builder.addWrappedText(`Exported: ${new Date().toLocaleString()}`, {
      font: "F4",
      size: 9,
      lineHeight: 13,
      color: [0.35, 0.4, 0.48]
    });
  }

  builder.addGap(8);
  builder.addHorizontalRule();
  builder.addGap(10);

  const renderedAssetIds = new Set<string>();

  if (input.conversation) {
    for (const message of input.conversation.messages) {
      const roleLabel = message.role.toUpperCase();
      const roleColor: [number, number, number] =
        message.role === "user"
          ? [0.11, 0.34, 0.72]
          : message.role === "assistant"
            ? [0.38, 0.24, 0.72]
            : [0.35, 0.4, 0.48];

      builder.ensureSpace(32);
      builder.addWrappedText(roleLabel, { font: "F2", size: 10.5, lineHeight: 15, color: roleColor });
      builder.addGap(3);

      const cleanContent = sanitizeGenUiMarkup(message.content, sanitizeOptions).trim();
      if (cleanContent) {
        renderMarkdownBlocksToPdf(builder, cleanContent);
      }

      // Render included attachments belonging to this message turn.
      const turnAttachments = message.attachments.filter((att) => {
        if (att.assetId && includedAssetIds.has(att.assetId)) return true;
        return Boolean(att.url && includedUrls.has(att.url) && (!isImageAttachment(att) || (options.includeImages ?? true)));
      });

      for (const att of turnAttachments) {
        if (att.assetId) {
          const jpeg = jpegByAssetId.get(att.assetId);
          if (jpeg) {
            renderedAssetIds.add(att.assetId);
            builder.addGap(4);
            builder.addImage(jpeg, att.filename);
            builder.addGap(6);
            continue;
          }
        }
        builder.addWrappedText(`[Attachment: ${att.filename}]`, {
          font: "F4",
          size: 9,
          lineHeight: 13,
          color: [0.35, 0.4, 0.48]
        });
      }

      builder.addGap(8);
      builder.addHorizontalRule([0.88, 0.9, 0.94]);
      builder.addGap(10);
    }
  }

  // Render any remaining included standalone / context-menu images not tied to a message turn.
  const remainingImages: Array<{ filename: string; jpeg: PdfJpegImage }> = [];
  for (const att of included) {
    if (!att.assetId || renderedAssetIds.has(att.assetId)) continue;
    const jpeg = jpegByAssetId.get(att.assetId);
    if (jpeg) {
      renderedAssetIds.add(att.assetId);
      remainingImages.push({ filename: att.filename, jpeg });
    }
  }

  if (remainingImages.length > 0) {
    if (input.conversation) {
      builder.ensureSpace(40);
      builder.addWrappedText("Captured Images", { font: "F2", size: 12, lineHeight: 16, color: [0.07, 0.09, 0.15] });
      builder.addGap(6);
    }
    for (const item of remainingImages) {
      builder.addImage(item.jpeg, item.filename);
      builder.addGap(8);
    }
  }

  return builder.build([...jpegByAssetId.values()]);
}

type MarkdownBlock =
  | { kind: "code"; language: string; code: string }
  | { kind: "heading"; level: number; text: string }
  | { kind: "paragraph"; text: string };

function parseMarkdownBlocks(content: string): MarkdownBlock[] {
  const blocks: MarkdownBlock[] = [];
  const parts = content.split(/(```[^\n]*\n[\s\S]*?```)/g);

  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (!part) continue;

    if (i % 2 === 1) {
      const match = part.match(/^```([^\n]*)\n([\s\S]*?)```$/);
      const language = match?.[1]?.trim() ?? "";
      const code = (match?.[2] ?? "").replace(/\n+$/, "");
      if (code.trim()) {
        blocks.push({ kind: "code", language, code });
      }
      continue;
    }

    const paragraphs = part.split(/\n{2,}/);
    for (const rawParagraph of paragraphs) {
      const trimmed = rawParagraph.trim();
      if (!trimmed) continue;
      const headingMatch = trimmed.match(/^(#{1,3})\s+(.+)$/);
      if (headingMatch && !trimmed.includes("\n")) {
        blocks.push({ kind: "heading", level: headingMatch[1].length, text: headingMatch[2].trim() });
      } else {
        blocks.push({ kind: "paragraph", text: trimmed });
      }
    }
  }

  return blocks;
}

function renderMarkdownBlocksToPdf(builder: PdfDocumentBuilder, content: string): void {
  const blocks = parseMarkdownBlocks(content);
  for (const block of blocks) {
    if (block.kind === "heading") {
      const size = block.level === 1 ? 13 : block.level === 2 ? 11.5 : 10.5;
      builder.addGap(3);
      builder.addWrappedText(block.text, { font: "F2", size, lineHeight: size + 4, color: [0.09, 0.12, 0.19] });
      builder.addGap(3);
    } else if (block.kind === "code") {
      builder.addCodeBlock(block.code, block.language);
      builder.addGap(5);
    } else {
      for (const line of block.text.split("\n")) {
        const cleanLine = stripInlineMarkdownSyntax(line);
        if (!cleanLine.trim()) {
          builder.addGap(4);
          continue;
        }
        builder.addWrappedText(cleanLine, { font: "F1", size: 10, lineHeight: 14, color: [0.12, 0.15, 0.2] });
      }
      builder.addGap(5);
    }
  }
}

function stripInlineMarkdownSyntax(line: string): string {
  return line
    .replace(/^\s*[-*]\s+/, "• ")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1 ($2)");
}

class PdfDocumentBuilder {
  private pages: string[][] = [[]];
  private cursorY = PDF_PAGE_HEIGHT - PDF_MARGIN_TOP;

  private currentOps(): string[] {
    return this.pages[this.pages.length - 1];
  }

  newPage(): void {
    this.pages.push([]);
    this.cursorY = PDF_PAGE_HEIGHT - PDF_MARGIN_TOP;
  }

  ensureSpace(requiredHeight: number): void {
    if (this.cursorY - requiredHeight < PDF_MARGIN_BOTTOM) {
      this.newPage();
    }
  }

  addGap(points: number): void {
    this.cursorY -= points;
    if (this.cursorY < PDF_MARGIN_BOTTOM) {
      this.newPage();
    }
  }

  addHorizontalRule(color: [number, number, number] = [0.78, 0.82, 0.88]): void {
    this.ensureSpace(6);
    const y = this.cursorY;
    this.currentOps().push(
      `q ${color[0]} ${color[1]} ${color[2]} RG 0.6 w ${PDF_MARGIN_X} ${y.toFixed(2)} m ${PDF_PAGE_WIDTH - PDF_MARGIN_X} ${y.toFixed(2)} l S Q`
    );
    this.cursorY -= 4;
  }

  addWrappedText(
    text: string,
    style: { font: PdfFontName; size: number; lineHeight: number; color: [number, number, number]; indent?: number }
  ): void {
    const indent = style.indent ?? 0;
    const maxWidth = PDF_CONTENT_WIDTH - indent;
    const lines = wrapTextForPdf(text, maxWidth, style.size, style.font === "F3");
    for (const line of lines) {
      this.ensureSpace(style.lineHeight);
      const x = PDF_MARGIN_X + indent;
      const y = this.cursorY - style.size;
      this.currentOps().push(
        `BT /${style.font} ${style.size} Tf ${style.color[0]} ${style.color[1]} ${style.color[2]} rg ${x.toFixed(2)} ${y.toFixed(2)} Td (${escapePdfString(line)}) Tj ET`
      );
      this.cursorY -= style.lineHeight;
    }
  }

  addCodeBlock(code: string, language: string): void {
    const fontSize = 8.5;
    const lineHeight = 11.5;
    const padding = 7;
    const maxWidth = PDF_CONTENT_WIDTH - padding * 2;

    const rawLines = code.split(/\r?\n/);
    const wrappedLines: string[] = [];
    if (language) {
      wrappedLines.push(`[${language}]`);
    }
    for (const rawLine of rawLines) {
      const expanded = rawLine.replace(/\t/g, "  ");
      wrappedLines.push(...wrapTextForPdf(expanded || " ", maxWidth, fontSize, true));
    }

    let index = 0;
    while (index < wrappedLines.length) {
      const available = this.cursorY - PDF_MARGIN_BOTTOM - padding * 2;
      const maxLinesHere = Math.max(1, Math.floor(available / lineHeight));
      if (available < lineHeight + padding * 2) {
        this.newPage();
        continue;
      }

      const slice = wrappedLines.slice(index, index + maxLinesHere);
      const boxHeight = slice.length * lineHeight + padding * 2;
      const boxTop = this.cursorY;
      const boxBottom = boxTop - boxHeight;

      this.currentOps().push(
        `q 0.95 0.96 0.98 rg 0.84 0.87 0.91 RG 0.5 w ${PDF_MARGIN_X} ${boxBottom.toFixed(2)} ${PDF_CONTENT_WIDTH} ${boxHeight.toFixed(2)} re B Q`
      );

      let lineY = boxTop - padding - fontSize;
      for (const line of slice) {
        const x = PDF_MARGIN_X + padding;
        this.currentOps().push(
          `BT /F3 ${fontSize} Tf 0.14 0.18 0.25 rg ${x.toFixed(2)} ${lineY.toFixed(2)} Td (${escapePdfString(line)}) Tj ET`
        );
        lineY -= lineHeight;
      }

      this.cursorY = boxBottom - 4;
      index += slice.length;
      if (index < wrappedLines.length) {
        this.newPage();
      }
    }
  }

  addImage(image: PdfJpegImage, caption: string): void {
    const maxW = PDF_CONTENT_WIDTH;
    const maxH = 340;
    const scale = Math.min(maxW / image.width, maxH / image.height, 1);
    const drawW = Math.max(24, image.width * scale);
    const drawH = Math.max(24, image.height * scale);
    const captionHeight = 14;

    this.ensureSpace(drawH + captionHeight + 4);
    const x = PDF_MARGIN_X;
    const y = this.cursorY - drawH;
    this.currentOps().push(
      `q ${drawW.toFixed(2)} 0 0 ${drawH.toFixed(2)} ${x.toFixed(2)} ${y.toFixed(2)} cm /${image.resourceName} Do Q`
    );
    this.cursorY = y - 4;
    this.addWrappedText(caption, { font: "F4", size: 8.5, lineHeight: 12, color: [0.35, 0.4, 0.48] });
  }

  build(images: ReadonlyArray<PdfJpegImage>): Blob {
    const totalPages = this.pages.length;
    const encoder = new TextEncoder();
    const parts: Uint8Array[] = [];
    const offsets: number[] = [0];
    let byteLength = 0;

    const pushBytes = (bytes: Uint8Array): void => {
      parts.push(bytes);
      byteLength += bytes.byteLength;
    };

    const pushAscii = (text: string): void => {
      pushBytes(encoder.encode(text));
    };

    const beginObj = (objNum: number): void => {
      offsets[objNum] = byteLength;
      pushAscii(`${objNum} 0 obj\n`);
    };

    const endObj = (): void => {
      pushAscii("\nendobj\n");
    };

    // Binary PDF header
    pushBytes(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a, 0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));

    // Objects 1..6: Catalog, Pages, 4 Type1 Fonts
    const fontObjects = [
      { num: 3, name: "F1", baseFont: "Helvetica" },
      { num: 4, name: "F2", baseFont: "Helvetica-Bold" },
      { num: 5, name: "F3", baseFont: "Courier" },
      { num: 6, name: "F4", baseFont: "Helvetica-Oblique" }
    ];

    const firstImageObj = 7;
    const firstPageObj = firstImageObj + images.length;
    const pageObjNums = this.pages.map((_, idx) => firstPageObj + idx * 2);

    beginObj(1);
    pushAscii("<< /Type /Catalog /Pages 2 0 R >>");
    endObj();

    beginObj(2);
    pushAscii(`<< /Type /Pages /Kids [${pageObjNums.map((n) => `${n} 0 R`).join(" ")}] /Count ${totalPages} >>`);
    endObj();

    for (const font of fontObjects) {
      beginObj(font.num);
      pushAscii(`<< /Type /Font /Subtype /Type1 /BaseFont /${font.baseFont} /Encoding /WinAnsiEncoding >>`);
      endObj();
    }

    // Image XObjects
    images.forEach((img, idx) => {
      const objNum = firstImageObj + idx;
      beginObj(objNum);
      pushAscii(
        `<< /Type /XObject /Subtype /Image /Width ${img.width} /Height ${img.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${img.data.byteLength} >>\nstream\n`
      );
      pushBytes(img.data);
      pushAscii("\nendstream");
      endObj();
    });

    const xObjectDict = images.length > 0
      ? `/XObject << ${images.map((img, idx) => `/${img.resourceName} ${firstImageObj + idx} 0 R`).join(" ")} >>`
      : "";
    const fontDict = `/Font << ${fontObjects.map((f) => `/${f.name} ${f.num} 0 R`).join(" ")} >>`;

    // Pages + Content Streams
    this.pages.forEach((ops, pageIndex) => {
      const pageObj = firstPageObj + pageIndex * 2;
      const contentObj = pageObj + 1;

      const footer = `BT /F4 8.5 Tf 0.45 0.5 0.58 rg ${PDF_MARGIN_X} 26 Td (${escapePdfString(`ConvoSync  ·  Page ${pageIndex + 1} of ${totalPages}`)}) Tj ET`;
      const streamBytes = encodeWinAnsi(`${ops.join("\n")}\n${footer}`);

      beginObj(pageObj);
      pushAscii(
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PDF_PAGE_WIDTH} ${PDF_PAGE_HEIGHT}] /Resources << ${fontDict} ${xObjectDict} >> /Contents ${contentObj} 0 R >>`
      );
      endObj();

      beginObj(contentObj);
      pushAscii(`<< /Length ${streamBytes.byteLength} >>\nstream\n`);
      pushBytes(streamBytes);
      pushAscii("\nendstream");
      endObj();
    });

    const xrefOffset = byteLength;
    const totalObjects = offsets.length;
    pushAscii(`xref\n0 ${totalObjects}\n`);
    pushAscii("0000000000 65535 f \n");
    for (let i = 1; i < totalObjects; i += 1) {
      pushAscii(`${String(offsets[i]).padStart(10, "0")} 00000 n \n`);
    }
    pushAscii(`trailer\n<< /Size ${totalObjects} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);

    const blobParts: BlobPart[] = parts.map((part) => {
      const copy = new Uint8Array(part.byteLength);
      copy.set(part);
      return copy.buffer;
    });
    return new Blob(blobParts, { type: "application/pdf" });
  }
}

function normalizeWinAnsiText(input: string): string {
  return input
    .replace(/\u201c|\u201d/g, "\"")
    .replace(/\u2018|\u2019/g, "'")
    .replace(/\u2014/g, "--")
    .replace(/\u2013/g, "-")
    .replace(/\u2026/g, "...")
    .replace(/\u2022/g, "*")
    .replace(/\u2192/g, "->")
    .replace(/\u2190/g, "<-")
    .replace(/\u00a0/g, " ")
    .replace(/[\uFE00-\uFE0F]/g, "");
}

function encodeWinAnsi(input: string): Uint8Array {
  const bytes = new Uint8Array(input.length);
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    bytes[i] = code <= 0xff ? code : 0x3f;
  }
  return bytes;
}

function escapePdfString(raw: string): string {
  const normalized = normalizeWinAnsiText(raw);
  let out = "";
  for (let i = 0; i < normalized.length; i += 1) {
    const code = normalized.charCodeAt(i);
    const ch = code <= 0xff ? normalized[i] : "?";
    if (ch === "\\" || ch === "(" || ch === ")") {
      out += `\\${ch}`;
    } else if (code < 0x20) {
      out += " ";
    } else {
      out += ch;
    }
  }
  return out;
}

function estimateTextWidth(text: string, fontSize: number, isMono: boolean): number {
  if (isMono) return text.length * fontSize * 0.6;
  let units = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if ("iIljft1.,:;!|' ".includes(ch)) units += 0.29;
    else if ("mMwW@%#&".includes(ch)) units += 0.78;
    else if (ch >= "A" && ch <= "Z") units += 0.66;
    else units += 0.52;
  }
  return units * fontSize;
}

function wrapTextForPdf(raw: string, maxWidthPt: number, fontSize: number, isMono: boolean): string[] {
  const text = normalizeWinAnsiText(raw);
  if (!text) return [" "];
  if (estimateTextWidth(text, fontSize, isMono) <= maxWidthPt) return [text];

  const lines: string[] = [];
  const words = text.split(/(\s+)/);
  let current = "";

  for (const token of words) {
    const candidate = current + token;
    if (estimateTextWidth(candidate, fontSize, isMono) <= maxWidthPt) {
      current = candidate;
      continue;
    }

    if (current.trimEnd()) {
      lines.push(current.trimEnd());
      current = token.trimStart();
    } else {
      current = token;
    }

    // Hard-break a single long token (URL, identifier, long code string).
    while (estimateTextWidth(current, fontSize, isMono) > maxWidthPt && current.length > 1) {
      let cut = Math.max(1, Math.floor(current.length * (maxWidthPt / estimateTextWidth(current, fontSize, isMono))));
      while (cut > 1 && estimateTextWidth(current.slice(0, cut), fontSize, isMono) > maxWidthPt) {
        cut -= 1;
      }
      lines.push(current.slice(0, cut));
      current = current.slice(cut);
    }
  }

  if (current.trimEnd() || lines.length === 0) {
    lines.push(current.trimEnd() || " ");
  }
  return lines;
}

async function blobToPdfJpeg(blob: Blob): Promise<{ data: Uint8Array; width: number; height: number } | null> {
  if (typeof document === "undefined") return null;
  try {
    const maxDim = 1400;
    const objectUrl = URL.createObjectURL(blob);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error("Image decode failed."));
        el.src = objectUrl;
      });
      const srcW = img.naturalWidth || img.width;
      const srcH = img.naturalHeight || img.height;
      if (srcW <= 0 || srcH <= 0) return null;

      const scale = Math.min(1, maxDim / Math.max(srcW, srcH));
      const width = Math.max(1, Math.round(srcW * scale));
      const height = Math.max(1, Math.round(srcH * scale));

      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d");
      if (!ctx) return null;
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, width, height);
      ctx.drawImage(img, 0, 0, width, height);

      const jpegBlob = await new Promise<Blob | null>((resolve) => {
        canvas.toBlob((out) => resolve(out), "image/jpeg", 0.9);
      });
      if (!jpegBlob || jpegBlob.size === 0) return null;
      const data = new Uint8Array(await jpegBlob.arrayBuffer());
      return { data, width, height };
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  } catch {
    return null;
  }
}
