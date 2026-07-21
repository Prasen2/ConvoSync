import type { Attachment } from "../models";

/** Outcome of downloading a set of conversation attachments to the user's Downloads folder. */
export interface AttachmentDownloadResult {
  downloaded: string[];
  failed: string[];
}

/**
 * Downloads visible attachment URLs to Downloads/ConvoSync/{packageId}/.
 * Fetching is deliberately local-only; protected or CORS-blocked files are reported as failures.
 */
export async function downloadAttachments(attachments: Attachment[], packageId = "research-package"): Promise<AttachmentDownloadResult> {
  const downloaded: string[] = [];
  const failed: string[] = [];
  const folder = `ConvoSync/${sanitizeSegment(packageId)}`;

  for (const attachment of attachments) {
    if (attachment.source !== "direct-link") {
      failed.push(attachment.filename);
      console.debug("[ConvoSync] Skipping non-direct attachment", { filename: attachment.filename, source: attachment.source });
      continue;
    }
    try {
      const response = await fetch(attachment.url, { credentials: "include" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const blob = await response.blob();
      if (blob.size === 0) throw new Error("Empty file response");
      const objectUrl = URL.createObjectURL(blob);
      try {
        await chrome.downloads.download({ url: objectUrl, filename: `${folder}/${sanitizeFilename(attachment.filename)}`, conflictAction: "uniquify", saveAs: false });
      } finally {
        setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
      }
      downloaded.push(attachment.filename);
    } catch (error) {
      console.warn("[ConvoSync] Attachment download failed", { attachment: attachment.filename, error });
      failed.push(attachment.filename);
    }
  }
  return { downloaded, failed };
}

function sanitizeFilename(value: string): string {
  const name = value.replace(/[\\/:*?"<>|]/g, "-").trim();
  return name || "attachment";
}

function sanitizeSegment(value: string): string {
  return sanitizeFilename(value).replace(/\.+/g, "-");
}
