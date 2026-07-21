import type { Attachment, AttachmentConfidence, AttachmentSource, AttachmentType } from "./models";

const FILENAME_PATTERN = /^[\w-]+\.(xlsx?|pdf|csv|docx?|png|jpe?g|gif|zip|rar|py|js|ts|html?|json)$/i;
const FILENAME_IN_TEXT = /\b[\w-]+\.(xlsx?|pdf|csv|docx?|png|jpe?g|gif|zip|rar|py|js|ts|html?|json)\b/gi;
const FILE_URL_PATTERN = /\.(pdf|xlsx?|csv|docx?|png|jpe?g|gif|zip|rar|py|js|ts|html?|json)(?:$|[?#])/i;
const PLACEHOLDER_URL = "downloadable via ChatGPT UI";

/**
 * Extracts direct downloads and React-rendered file previews from one conversation turn.
 * Preview detection is filename-first and rejects table/grid descendants to avoid matching spreadsheet cells.
 */
export function extractAttachmentsFromElement(element: HTMLElement, baseUrl: string = window.location.href): Attachment[] {
  const candidates: Attachment[] = [];
  const add = (attachment: Attachment): void => { candidates.push(attachment); };

  // Preserve conventional links, which remain the highest-confidence attachment source.
  element.querySelectorAll<HTMLAnchorElement>("a[href]").forEach((link) => {
    const filename = filenameFromText(link.download) ?? filenameFromText(link.textContent ?? "") ?? filenameFromUrl(link.href);
    if (!FILE_URL_PATTERN.test(link.href) && !link.download) return;
    const url = resolveUrl(link.href, baseUrl);
    if (!url) return;
    add(createAttachment(filename, url, "direct-link", "high", "Direct download link found.", link.getAttribute("aria-label") ?? undefined));
  });

  // Generated images remain direct references even when not part of a file-preview card.
  element.querySelectorAll<HTMLImageElement>("img[src]").forEach((image) => {
    const url = resolveUrl(image.src, baseUrl);
    if (url) add(createAttachment(filenameFromText(image.alt) ?? filenameFromUrl(image.src), url, "direct-link", "high", "Image source found in message.", image.alt || undefined));
  });

  // ChatGPT preview titles are usually a small element whose entire text is the filename.
  const filenameElements = Array.from(element.querySelectorAll<HTMLElement>("span, div, p, strong, button, [title], [aria-label]"))
    .filter((node) => filenameFromStandaloneElement(node) !== null);
  console.log("[ConvoSync] File-preview filename candidates", { count: filenameElements.length });
  filenameElements.forEach((node) => {
    const filename = filenameFromStandaloneElement(node);
    if (!filename) return;
    const diagnostics = describeNode(node);
    console.log("[ConvoSync] Filename candidate", { filename, ...diagnostics });
    if (!isValidFilename(filename)) return logRejected(filename, "invalid filename length or extension", diagnostics);
    if (isInsideDataGrid(node)) return logRejected(filename, "inside table or grid cell", diagnostics);

    const card = findPreviewCard(node);
    const fileUi = inspectFileUi(card);
    if (!fileUi.hasFileUi) return logRejected(filename, "not near a file icon, preview marker, or download button", diagnostics);

    const directUrl = findDownloadUrl(card, baseUrl);
    const confidence: AttachmentConfidence = directUrl || fileUi.hasIcon ? "high" : "medium";
    const source: AttachmentSource = directUrl ? "direct-link" : "component-extracted";
    const reason = directUrl ? "File preview card with direct download URL." : "File preview card detected; download is only available through the source UI.";
    console.log("[ConvoSync] Accepted file preview", { filename, confidence, source, ...diagnostics });
    add(createAttachment(filename, directUrl ?? PLACEHOLDER_URL, source, confidence, reason, card.textContent?.trim().slice(0, 240) || undefined));
  });

  // Generic fallback: log every filename-looking value, but only keep medium-confidence UI-adjacent matches.
  Array.from(element.querySelectorAll<HTMLElement>("div, span, p, li, button")).forEach((node) => {
    if (isInsideDataGrid(node)) return;
    const matches = [...(node.textContent ?? "").matchAll(FILENAME_IN_TEXT)].map((match) => match[0]);
    matches.forEach((filename) => {
      const diagnostics = describeNode(node);
      console.log("[ConvoSync] Generic filename match", { filename, ...diagnostics });
      if (!isValidFilename(filename)) return logRejected(filename, "generic match is not a valid filename", diagnostics);
      const card = findPreviewCard(node);
      const fileUi = inspectFileUi(card);
      if (!fileUi.hasFileUi) return logRejected(filename, "generic match lacks file-preview UI", diagnostics);
      const directUrl = findDownloadUrl(card, baseUrl);
      add(createAttachment(filename, directUrl ?? PLACEHOLDER_URL, directUrl ? "direct-link" : "inferred", directUrl ? "high" : "medium", directUrl ? "Direct URL found near filename." : "Filename inferred near file-preview UI; verify before downloading.", card.textContent?.trim().slice(0, 240) || undefined));
    });
  });

  // Low-confidence candidates are logged above but never reach the UI.
  return deduplicate(candidates).filter((attachment) => attachment.confidence !== "low");
}

/** Returns conversation attachments, de-duplicated by filename and prioritised by confidence/source. */
export function conversationAttachments(messages: ReadonlyArray<{ attachments: Attachment[] }>): Attachment[] {
  return deduplicate(messages.flatMap((message) => message.attachments));
}

function createAttachment(filename: string, url: string, source: AttachmentSource, confidence: AttachmentConfidence, reason: string, description?: string): Attachment {
  return { type: attachmentType(filename, description ?? ""), filename, url, source, confidence, reason, ...(description ? { description } : {}) };
}

function filenameFromStandaloneElement(node: HTMLElement): string | null {
  const values = [node.getAttribute("title"), node.getAttribute("aria-label"), node.childElementCount === 0 ? node.textContent : null];
  return values.map((value) => filenameFromText(value ?? "")).find((value): value is string => value !== null) ?? null;
}

function filenameFromText(value: string): string | null {
  const trimmed = value.trim();
  return FILENAME_PATTERN.test(trimmed) ? trimmed : null;
}

function isValidFilename(filename: string): boolean {
  return filename.length > 3 && filename.length < 100 && FILENAME_PATTERN.test(filename) && !filename.includes("@");
}

function isInsideDataGrid(node: HTMLElement): boolean {
  return Boolean(node.closest("table, td, th, [role='gridcell'], [role='cell'], [role='row'], [data-row-index]"));
}

function findPreviewCard(node: HTMLElement): HTMLElement {
  let candidate: HTMLElement = node;
  for (let level = 0; level < 6 && candidate.parentElement; level += 1) {
    if (inspectFileUi(candidate).hasFileUi) return candidate;
    candidate = candidate.parentElement;
  }
  return node;
}

function inspectFileUi(card: HTMLElement): { hasFileUi: boolean; hasIcon: boolean } {
  const marker = `${card.dataset.testid ?? ""} ${classText(card)} ${card.getAttribute("aria-label") ?? ""}`.toLowerCase();
  const hasMarker = /file|attachment|download|preview|spreadsheet|artifact|document|canvas/.test(marker);
  const hasDownloadButton = Boolean(card.querySelector("button, [role='button']"));
  const hasIcon = Boolean(card.querySelector("svg, img, [class*='icon'], [data-testid*='icon']"));
  return { hasFileUi: hasMarker || (hasDownloadButton && hasIcon), hasIcon };
}

function findDownloadUrl(card: HTMLElement, baseUrl: string): string | null {
  const link = card.querySelector<HTMLAnchorElement>("a[href]") ?? card.closest<HTMLAnchorElement>("a[href]");
  if (link?.href) return resolveUrl(link.href, baseUrl);
  for (const node of Array.from(card.querySelectorAll<HTMLElement>("button, [data-download-url], [data-file-id], [data-url], [href], [src]"))) {
    const raw = node.getAttribute("data-download-url") ?? node.getAttribute("data-url") ?? node.getAttribute("href") ?? node.getAttribute("src") ?? node.getAttribute("onclick") ?? "";
    const blob = raw.match(/blob:[^\s'";]+/i)?.[0];
    if (blob) return blob;
    if (/^https?:|^\//.test(raw)) return resolveUrl(raw, baseUrl);
  }
  return null;
}

function resolveUrl(rawUrl: string, baseUrl: string): string | null {
  if (!rawUrl || rawUrl.startsWith("data:")) return null;
  try { return new URL(rawUrl, baseUrl).href; } catch { return null; }
}

function attachmentType(filename: string, hint: string): AttachmentType {
  const marker = `${filename} ${hint}`.toLowerCase();
  if (/\.(xlsx?|csv)\b|spreadsheet|excel/.test(marker)) return "spreadsheet";
  if (/\.pdf\b/.test(marker)) return "pdf";
  if (/\.(png|jpe?g|gif|webp|svg)\b|image|diagram/.test(marker)) return "image";
  if (/\.(py|js|ts|html?|json)\b|code/.test(marker)) return "code";
  if (/\.(docx?|zip|rar)\b|document/.test(marker)) return "document";
  return "other";
}

function filenameFromUrl(url: string): string { try { return decodeURIComponent(new URL(url).pathname.split("/").pop() || "Attachment"); } catch { return "Attachment"; } }
function classText(node: HTMLElement): string { return typeof node.className === "string" ? node.className : ""; }
function describeNode(node: HTMLElement): { tag: string; className: string; testId: string | null } { return { tag: node.tagName, className: classText(node), testId: node.dataset.testid ?? null }; }
function logRejected(filename: string, reason: string, diagnostics: ReturnType<typeof describeNode>): void { console.log("[ConvoSync] Rejected filename candidate", { filename, reason, ...diagnostics }); }

function deduplicate(attachments: Attachment[]): Attachment[] {
  const sourcePriority: Record<AttachmentSource, number> = { "direct-link": 3, "component-extracted": 2, inferred: 1 };
  const confidencePriority: Record<AttachmentConfidence, number> = { high: 3, medium: 2, low: 1 };
  const unique = new Map<string, Attachment>();
  for (const attachment of attachments) {
    const key = attachment.filename.toLowerCase();
    const previous = unique.get(key);
    if (!previous || confidencePriority[attachment.confidence] > confidencePriority[previous.confidence] || (attachment.confidence === previous.confidence && sourcePriority[attachment.source] > sourcePriority[previous.source])) unique.set(key, attachment);
  }
  return [...unique.values()];
}
