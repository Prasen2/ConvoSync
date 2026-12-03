import type { FetchRemoteAssetResponse, StageAssetPayload, StageAssetResponse } from "./messages";
import type {
  Attachment,
  AttachmentCaptureKind,
  AttachmentConfidence,
  AttachmentSource,
  AttachmentType,
  Conversation
} from "./models";
import type { TabStandaloneImage } from "./storage/tab-state";

const SUPPORTED_EXTENSIONS =
  "xlsx?|pdf|csv|tsv|docx?|png|jpe?g|gif|webp|svg|py|js|jsx|ts|tsx|html?|json|jsonl|md|sql|sqlite|db|go|rs|java|ya?ml|toml|css|scss|sh";

const FILENAME_PATTERN = new RegExp(`^[\\w.-]+\\.(${SUPPORTED_EXTENSIONS})$`, "i");
const FILE_URL_PATTERN = new RegExp(`\\.(${SUPPORTED_EXTENSIONS})(?:$|[?#])`, "i");
const PLACEHOLDER_URL = "downloadable via source UI";

const MAX_ASSET_BYTES = 50 * 1024 * 1024;

const MIME_BY_EXTENSION: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  pdf: "application/pdf",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  json: "application/json",
  jsonl: "application/x-ndjson",
  py: "text/x-python",
  ts: "text/typescript",
  tsx: "text/typescript",
  js: "text/javascript",
  jsx: "text/javascript",
  md: "text/markdown",
  txt: "text/plain",
  sql: "application/sql",
  html: "text/html",
  htm: "text/html",
  css: "text/css",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  xls: "application/vnd.ms-excel",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  doc: "application/msword",
  sqlite: "application/vnd.sqlite3",
  db: "application/octet-stream"
};

export type PendingDomCapture =
  | { kind: "img"; element: HTMLImageElement; url: string; filename: string; turnIndex: number }
  | { kind: "canvas"; element: HTMLCanvasElement; filename: string; turnIndex: number }
  | { kind: "svg"; element: SVGSVGElement; filename: string; turnIndex: number };

const pendingDomCaptures = new Map<string, PendingDomCapture>();
let captureCounter = 0;

export interface CaptureStageCallbacks {
  fetchRemoteAsset: (url: string, expectedMimePrefix?: string) => Promise<FetchRemoteAssetResponse>;
  stageAsset: (payload: StageAssetPayload) => Promise<StageAssetResponse>;
}

export interface CaptureConversationOptions {
  includeImages?: boolean;
}

export function isImageAttachment(attachment: Attachment): boolean {
  if (attachment.type === "image") return true;
  if (attachment.captureKind === "img" || attachment.captureKind === "canvas" || attachment.captureKind === "svg") {
    return true;
  }
  return Boolean(attachment.mimeType?.toLowerCase().startsWith("image/"));
}

/**
 * Extracts direct downloads, images (`<img>`, `<canvas>`, `<svg>`),
 * and React-rendered file previews from one conversation turn.
 */
export function extractAttachmentsFromElement(
  element: HTMLElement,
  baseUrl: string = window.location.href,
  turnIndex: number = 0
): Attachment[] {
  const candidates: Attachment[] = [];
  const add = (attachment: Attachment): void => {
    candidates.push(attachment);
  };

  // 1. Direct download links (`a[href]`): ignore inline prose links unless `download` or AI file/CDN URL.
  element.querySelectorAll<HTMLAnchorElement>("a[href]").forEach((link) => {
    const rawHref = link.getAttribute("href") ?? link.href;
    const filename =
      filenameFromText(link.download) ??
      filenameFromText(link.textContent ?? "") ??
      filenameFromText(link.getAttribute("aria-label") ?? "") ??
      filenameFromUrl(link.href);
    const hasFileExt = FILE_URL_PATTERN.test(link.href) || (filename !== null && FILENAME_PATTERN.test(filename));
    if (!hasFileExt && !link.download) return;

    const url = resolveUrl(rawHref || link.href, baseUrl);
    if (!url) return;
    if (!link.download && isInsideProseOrCode(link) && !isDirectBinaryFileUrl(url)) return;
    const resolvedName = filename ?? filenameFromUrl(url);
    if (resolvedName.toLowerCase().endsWith(".zip")) return;
    const captureKind: AttachmentCaptureKind = /\.(pdf|xlsx?|csv|docx?|sqlite|db)$/i.test(resolvedName)
      ? "document"
      : "link";

    add(
      createAttachment(
        resolvedName,
        url,
        "direct-link",
        "high",
        "Direct download link found.",
        link.getAttribute("aria-label") ?? undefined,
        { captureKind, turnIndex, mimeType: resolveMimeType(resolvedName) }
      )
    );
  });

  // 2. Generated, GenUI, and user-uploaded `<img>` elements (including open Shadow DOM)
  let imageCounter = 0;
  const seenImageUrls = new Set<string>();
  querySelectorAllWithShadows<HTMLImageElement>(element, "img").forEach((image) => {
    const src = resolveImageElementSrc(image);
    const url = resolveUrl(src, baseUrl, true);
    if (!url || seenImageUrls.has(url) || isDecorativeOrAvatarImage(image, url)) return;
    seenImageUrls.add(url);

    imageCounter += 1;
    const inferredName =
      filenameFromText(image.alt) ??
      filenameFromText(image.getAttribute("title") ?? "") ??
      filenameFromUrl(url);
    const filename = ensureImageFilename(inferredName, url, `turn-${turnIndex + 1}-image-${imageCounter}.png`);
    const captureId = registerDomCapture({ kind: "img", element: image, url, filename, turnIndex });

    add(
      createAttachment(
        filename,
        url,
        "direct-link",
        "high",
        "Image element captured in conversation turn.",
        image.alt || undefined,
        { captureId, captureKind: "img", turnIndex, mimeType: resolveMimeType(filename) }
      )
    );
  });

  // 3. Rendered `<canvas>` elements (charts, drawings, generated graphics)
  let canvasCounter = 0;
  querySelectorAllWithShadows<HTMLCanvasElement>(element, "canvas").forEach((canvas) => {
    if (!isCapturableCanvas(canvas)) return;
    canvasCounter += 1;
    const label = canvas.getAttribute("aria-label") ?? canvas.getAttribute("title") ?? "";
    const filename = filenameFromText(label) ?? `turn-${turnIndex + 1}-canvas-${canvasCounter}.png`;
    const captureId = registerDomCapture({ kind: "canvas", element: canvas, filename, turnIndex });

    add(
      createAttachment(
        filename,
        `convosync-dom://${captureId}`,
        "component-extracted",
        "high",
        "Canvas graphic captured in conversation turn.",
        label || undefined,
        { captureId, captureKind: "canvas", turnIndex, mimeType: "image/png" }
      )
    );
  });

  // 4. Meaningful inline `<svg>` diagrams/charts (excluding UI icons)
  let svgCounter = 0;
  element.querySelectorAll<SVGSVGElement>("svg").forEach((svg) => {
    if (!isCapturableSvg(svg)) return;
    svgCounter += 1;
    const label = svg.getAttribute("aria-label") ?? svg.querySelector("title")?.textContent ?? "";
    const rawName = filenameFromText(label) ?? `turn-${turnIndex + 1}-diagram-${svgCounter}.svg`;
    const filename = rawName.toLowerCase().endsWith(".svg") ? rawName : `${rawName}.svg`;
    const captureId = registerDomCapture({ kind: "svg", element: svg, filename, turnIndex });

    add(
      createAttachment(
        filename,
        `convosync-dom://${captureId}`,
        "component-extracted",
        "high",
        "Inline SVG diagram captured for PNG rasterization.",
        label.trim() || undefined,
        { captureId, captureKind: "svg", turnIndex, mimeType: "image/svg+xml" }
      )
    );
  });

  // 5. Explicit file preview cards (ChatGPT / Claude / Gemini upload chips), never prose/code blocks.
  const filenameElements = Array.from(
    element.querySelectorAll<HTMLElement>("span, div, strong, button, [title], [aria-label]")
  ).filter((node) => !isInsideProseOrCode(node) && filenameFromStandaloneElement(node) !== null);

  filenameElements.forEach((node) => {
    const filename = filenameFromStandaloneElement(node);
    if (!filename) return;
    const diagnostics = describeNode(node);
    if (!isValidFilename(filename)) {
      logRejected(filename, "invalid filename length or extension", diagnostics);
      return;
    }
    if (isInsideDataGrid(node)) {
      logRejected(filename, "inside table or grid cell", diagnostics);
      return;
    }

    const card = findPreviewCard(node);
    const fileUi = inspectFileUi(card);
    if (!fileUi.hasFileUi) {
      logRejected(filename, "not near a file icon, preview marker, or download button", diagnostics);
      return;
    }

    const directUrl = findDownloadUrl(card, baseUrl);
    const confidence: AttachmentConfidence = directUrl || fileUi.hasIcon ? "high" : "medium";
    const source: AttachmentSource = directUrl ? "direct-link" : "component-extracted";
    const reason = directUrl
      ? "File preview card with direct download URL."
      : "File preview card detected; download is only available through the source UI.";

    add(
      createAttachment(
        filename,
        directUrl ?? PLACEHOLDER_URL,
        source,
        confidence,
        reason,
        card.textContent?.trim().slice(0, 240) || undefined,
        {
          captureKind: "document",
          turnIndex,
          mimeType: resolveMimeType(filename)
        }
      )
    );
  });

  return deduplicate(candidates).filter((attachment) => attachment.confidence !== "low");
}

/**
 * Extracts ONLY genuine uploaded/generated file chips from a turn element (ignoring prose/code).
 */
export function extractGenuineUploadChipsFromTurn(
  turnElement: HTMLElement,
  baseUrl: string,
  turnIndex: number
): Attachment[] {
  const found: Attachment[] = [];

  // Explicit download anchors pointing to AI CDN/blob endpoints or carrying `download`.
  turnElement.querySelectorAll<HTMLAnchorElement>("a[href]").forEach((link) => {
    const rawHref = link.getAttribute("href") ?? link.href;
    const url = resolveUrl(rawHref || link.href, baseUrl);
    if (!url) return;
    if (!link.download && !isDirectBinaryFileUrl(url)) return;

    const filename =
      filenameFromText(link.download) ??
      filenameFromText(link.textContent ?? "") ??
      filenameFromText(link.getAttribute("aria-label") ?? "") ??
      filenameFromUrl(url);
    if (!filename || !isValidFilename(filename) || filename.toLowerCase().endsWith(".zip")) return;

    found.push(
      createAttachment(filename, url, "direct-link", "high", "Direct file download link found.", undefined, {
        captureKind: "document",
        turnIndex,
        mimeType: resolveMimeType(filename)
      })
    );
  });

  // Dedicated upload-chip UI components outside markdown/code blocks.
  const chipSelectors = [
    "uploader-file-preview",
    "[data-test-id*='uploaded-file']",
    "[data-testid*='file']",
    "[data-testid*='attachment']",
    "[class*='file-preview']",
    "[class*='uploaded-file']"
  ].join(", ");

  turnElement.querySelectorAll<HTMLElement>(chipSelectors).forEach((chip) => {
    if (isInsideProseOrCode(chip)) return;
    const labelCandidates = [
      chip.getAttribute("title"),
      chip.getAttribute("aria-label"),
      ...Array.from(chip.querySelectorAll<HTMLElement>("[title], [aria-label], span, div, p")).map((el) =>
        el.childElementCount === 0 ? el.textContent : el.getAttribute("title") ?? el.getAttribute("aria-label")
      )
    ];
    const filename = labelCandidates
      .map((val) => filenameFromText(val ?? ""))
      .find((val): val is string => val !== null && isValidFilename(val));
    if (!filename) return;

    const directUrl = findDownloadUrl(chip, baseUrl);
    const validDownloadUrl = directUrl && isDirectBinaryFileUrl(directUrl) ? directUrl : null;
    found.push(
      createAttachment(
        filename,
        validDownloadUrl ?? PLACEHOLDER_URL,
        validDownloadUrl ? "direct-link" : "component-extracted",
        "high",
        validDownloadUrl
          ? "Uploaded file chip with download URL."
          : "Uploaded file chip detected; download is only available through the source UI.",
        undefined,
        {
          captureKind: "document",
          turnIndex,
          mimeType: resolveMimeType(filename)
        }
      )
    );
  });

  return deduplicate(found);
}

/**
 * Live DOM image & canvas harvester for a single conversation turn (including open Shadow DOM).
 * Briefly triggers lazy-loaded images, filters out UI chrome/avatars/icons (<120x120),
 * and deduplicates URLs per turn for background `credentials: "include"` capture.
 */
export async function harvestLiveDomImagesFromTurn(
  turnElement: HTMLElement,
  baseUrl: string,
  turnIndex: number
): Promise<Attachment[]> {
  const images = querySelectorAllWithShadows<HTMLImageElement>(turnElement, "img");

  // Trigger lazy-loaded GenUI images and briefly wait if any non-icon image is still decoding.
  const pendingLoads: Promise<void>[] = [];
  for (const img of images) {
    if (img.loading === "lazy") {
      img.loading = "eager";
    }
    const lazySrc = img.getAttribute("data-src") ?? img.dataset.src;
    if (!img.getAttribute("src") && lazySrc) {
      img.setAttribute("src", lazySrc);
    }
    if (!img.complete && (img.currentSrc || img.src)) {
      pendingLoads.push(
        new Promise<void>((resolve) => {
          const done = (): void => {
            img.removeEventListener("load", done);
            img.removeEventListener("error", done);
            resolve();
          };
          img.addEventListener("load", done, { once: true });
          img.addEventListener("error", done, { once: true });
        })
      );
    }
  }

  if (pendingLoads.length > 0) {
    await Promise.race([
      Promise.all(pendingLoads),
      new Promise<void>((resolve) => window.setTimeout(resolve, 250))
    ]);
  }

  const harvested: Attachment[] = [];
  const seenUrls = new Set<string>();
  let imageCounter = 0;

  for (const img of images) {
    const rawSrc = resolveImageElementSrc(img);
    const url = resolveUrl(rawSrc, baseUrl, true);
    if (!url || seenUrls.has(url) || isDecorativeOrAvatarImage(img, url)) continue;
    seenUrls.add(url);

    imageCounter += 1;
    const inferredName =
      filenameFromText(img.alt) ??
      filenameFromText(img.getAttribute("title") ?? "") ??
      filenameFromUrl(url);
    const filename = ensureImageFilename(inferredName, url, `turn-${turnIndex + 1}-image-${imageCounter}.png`);
    const captureId = registerDomCapture({ kind: "img", element: img, url, filename, turnIndex });

    harvested.push(
      createAttachment(
        filename,
        url,
        "direct-link",
        "high",
        "Live DOM image harvested from conversation turn.",
        img.alt || undefined,
        { captureId, captureKind: "img", turnIndex, mimeType: resolveMimeType(filename) }
      )
    );
  }

  let canvasCounter = 0;
  for (const canvas of querySelectorAllWithShadows<HTMLCanvasElement>(turnElement, "canvas")) {
    if (!isCapturableCanvas(canvas)) continue;
    canvasCounter += 1;
    const label = canvas.getAttribute("aria-label") ?? canvas.getAttribute("title") ?? "";
    const filename = filenameFromText(label) ?? `turn-${turnIndex + 1}-canvas-${canvasCounter}.png`;
    const captureId = registerDomCapture({ kind: "canvas", element: canvas, filename, turnIndex });

    harvested.push(
      createAttachment(
        filename,
        `convosync-dom://${captureId}`,
        "component-extracted",
        "high",
        "Live DOM canvas harvested from conversation turn.",
        label || undefined,
        { captureId, captureKind: "canvas", turnIndex, mimeType: "image/png" }
      )
    );
  }

  return harvested;
}

/** Returns conversation attachments, de-duplicated by filename and prioritised by confidence/source. */
export function conversationAttachments(messages: ReadonlyArray<{ attachments: Attachment[] }>): Attachment[] {
  return deduplicate(messages.flatMap((message) => message.attachments));
}

/**
 * Stage 1 orchestrator: captures DOM canvases/SVGs/images/blob-URLs, fetches remote CDN
 * URLs CORS-free via the background service worker, normalizes images (SVG/WebP -> PNG),
 * and stages everything into `ConvoSyncAssetsDB`.
 */
export async function captureAndStageConversationAssets(
  conversation: Conversation,
  callbacks: CaptureStageCallbacks,
  options: CaptureConversationOptions = {}
): Promise<Conversation> {
  const includeImages = options.includeImages ?? true;
  try {
    const updatedMessages = await Promise.all(
      conversation.messages.map(async (message, turnIndex) => {
        const eligibleAttachments = includeImages
          ? message.attachments
          : message.attachments.filter((att) => !isImageAttachment(att));

        if (eligibleAttachments.length === 0) {
          return message.attachments.length === 0 ? message : { ...message, attachments: [] };
        }
        const stagedAttachments = await Promise.all(
          eligibleAttachments.map((attachment, itemIndex) =>
            processSingleAttachment(attachment, {
              convoId: conversation.id,
              turnIndex: attachment.turnIndex ?? turnIndex,
              itemIndex,
              callbacks
            })
          )
        );
        return { ...message, attachments: stagedAttachments };
      })
    );

    return { ...conversation, messages: updatedMessages };
  } finally {
    pendingDomCaptures.clear();
  }
}

/**
 * Captures and stages a single `<img>` element or image URL (triggered via right-click context menu)
 * using Tier A in-page canvas extraction (works even for expired/auth-protected images already rendered)
 * with fallback to local `blob:`/`data:` XHR or Tier B authenticated background fetch.
 */
export async function captureSingleImageFromDom(
  srcUrl: string,
  convoId: string,
  callbacks: CaptureStageCallbacks,
  documentRoot: Document = document
): Promise<TabStandaloneImage> {
  const baseUrl = documentRoot.location?.href ?? window.location.href;
  const img = findImageElementByUrl(documentRoot, srcUrl, baseUrl);
  const rawUrl = (img ? resolveUrl(resolveImageElementSrc(img), baseUrl, true) : null) ?? resolveUrl(srcUrl, baseUrl, true) ?? srcUrl;

  const inferredName =
    (img ? filenameFromText(img.alt) ?? filenameFromText(img.getAttribute("title") ?? "") : null) ??
    filenameFromUrl(rawUrl);
  const initialFilename = ensureImageFilename(inferredName, rawUrl, `image-${stableHash(rawUrl)}.png`);

  let rawBlob: Blob | null = null;
  let resolvedFilename = initialFilename;
  let resolvedMime = resolveMimeType(initialFilename);

  // Tier A: Direct in-page canvas extraction from the live rendered <img> element.
  if (img) {
    const canvasBlob = await tryExtractImageViaCanvas(img);
    if (canvasBlob && canvasBlob.size > 0) {
      rawBlob = canvasBlob;
      resolvedFilename = normalizeImageFilename(initialFilename, "image/png");
      resolvedMime = "image/png";
    }
  }

  // Fallback for blob:/data: URLs.
  if (!rawBlob && (rawUrl.startsWith("blob:") || rawUrl.startsWith("data:"))) {
    const localBlob = await fetchLocalUrlAsBlob(rawUrl);
    if (localBlob.size === 0) {
      throw new Error("Captured local image was empty.");
    }
    rawBlob = localBlob;
    resolvedMime = resolveMimeType(initialFilename, localBlob.type);
  }

  // Tier B: Authenticated background fetch fallback for remote HTTPS images.
  if (!rawBlob && /^https?:/i.test(rawUrl)) {
    const remote = await callbacks.fetchRemoteAsset(rawUrl, "image/");
    if (!remote.ok) {
      const prefix = remote.expired ? "Signed URL expired or unauthorized: " : "";
      throw new Error(`${prefix}${remote.error}`);
    }
    if (remote.filename && resolvedFilename.startsWith("image-")) {
      resolvedFilename = remote.filename;
    }
    resolvedMime = resolveMimeType(resolvedFilename, remote.mimeType);
    rawBlob = base64ToBlob(remote.base64, resolvedMime);
  }

  if (!rawBlob || rawBlob.size === 0) {
    throw new Error("Unable to capture image bytes from the selected image.");
  }

  if (rawBlob.size > MAX_ASSET_BYTES) {
    throw new Error(`Image "${resolvedFilename}" exceeds the ${Math.round(MAX_ASSET_BYTES / (1024 * 1024))}MB limit.`);
  }

  const normalized = await normalizeCapturedAsset(rawBlob, resolvedFilename, resolvedMime);
  const assetId = `${convoId}__ctx__${stableHash(`${rawUrl}:${Date.now()}:${Math.random()}`)}`;
  const stageRes = await callbacks.stageAsset({
    id: assetId,
    convoId,
    turnIndex: -1,
    filename: normalized.filename,
    mimeType: normalized.mimeType,
    transferMode: "file_upload",
    base64: await blobToBase64(normalized.blob),
    ...(rawUrl.startsWith("http") ? { sourceUrl: rawUrl } : {})
  });

  if (!stageRes.ok) {
    throw new Error(stageRes.error);
  }

  return {
    id: stageRes.assetId,
    assetId: stageRes.assetId,
    filename: normalized.filename,
    mimeType: normalized.mimeType,
    url: rawUrl,
    ...(rawUrl.startsWith("http") ? { sourceUrl: rawUrl } : {}),
    sizeBytes: stageRes.sizeBytes,
    addedAt: new Date().toISOString()
  };
}

function findImageElementByUrl(documentRoot: Document, targetSrc: string, baseUrl: string): HTMLImageElement | null {
  const images = querySelectorAllWithShadows<HTMLImageElement>(documentRoot, "img");
  const normalizedTarget = resolveUrl(targetSrc, baseUrl, true) ?? targetSrc;

  for (const img of images) {
    const candidates = [img.currentSrc, img.src, img.getAttribute("src"), img.getAttribute("data-src"), img.dataset.src]
      .filter((val): val is string => Boolean(val));
    for (const raw of candidates) {
      const resolved = resolveUrl(raw, baseUrl, true) ?? raw;
      if (raw === targetSrc || resolved === normalizedTarget) {
        return img;
      }
    }
  }

  // Fallback: match by URL pathname if query tokens differ slightly.
  try {
    const targetPath = new URL(normalizedTarget).pathname;
    if (targetPath && targetPath !== "/") {
      for (const img of images) {
        const resolved = resolveUrl(resolveImageElementSrc(img), baseUrl, true);
        if (!resolved) continue;
        try {
          if (new URL(resolved).pathname === targetPath) return img;
        } catch {
          // Ignore malformed candidate URL.
        }
      }
    }
  } catch {
    // Ignore non-URL src strings (e.g. data:).
  }

  return null;
}

/** Releases any retained DOM capture references without staging (e.g., on cancellation). */
export function clearPendingDomCaptures(): void {
  pendingDomCaptures.clear();
}

/** Captures an HTML `<canvas>` element as an `image/png` Blob. */
export async function captureCanvasToPng(canvas: HTMLCanvasElement): Promise<Blob> {
  const domBlob = await new Promise<Blob>((resolve, reject) => {
    try {
      canvas.toBlob((blob) => {
        if (!blob || blob.size === 0) {
          reject(new Error("Canvas produced an empty image (it may be tainted by cross-origin content)."));
          return;
        }
        resolve(blob);
      }, "image/png");
    } catch (error) {
      reject(error instanceof Error ? error : new Error("Unable to export canvas as PNG."));
    }
  });
  const bytes = await blobToUint8Array(domBlob);
  return new Blob([toArrayBufferCopy(bytes)], { type: "image/png" });
}

/** Serializes an inline `<svg>` element and rasterizes it onto an offscreen canvas as `image/png`. */
export async function rasterizeSvgElementToPng(svg: SVGSVGElement): Promise<Blob> {
  const clone = svg.cloneNode(true) as SVGSVGElement;
  clone.querySelectorAll("script, foreignObject").forEach((node) => node.remove());
  for (const el of [clone, ...Array.from(clone.querySelectorAll("*"))]) {
    for (const attr of Array.from(el.attributes)) {
      if (attr.name.toLowerCase().startsWith("on")) {
        el.removeAttribute(attr.name);
      }
    }
  }
  if (!clone.getAttribute("xmlns")) {
    clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  }

  const { width, height } = resolveSvgDimensions(svg);
  clone.setAttribute("width", String(width));
  clone.setAttribute("height", String(height));

  const serialized = new XMLSerializer().serializeToString(clone);
  const svgBlob = new Blob([serialized], { type: "image/svg+xml;charset=utf-8" });
  return rasterizeImageBlobToPng(svgBlob, "image/svg+xml", width, height);
}

/**
 * Rasterizes `.svg` and `.webp` image Blobs onto an offscreen `<canvas>` and exports `image/png`
 * so all target LLMs (ChatGPT, Claude, Gemini) accept them natively.
 */
export async function rasterizeImageBlobToPng(
  blob: Blob,
  sourceMimeType: string,
  targetWidth?: number,
  targetHeight?: number
): Promise<Blob> {
  const normalizedMime = sourceMimeType.toLowerCase();
  const isSvg = normalizedMime.includes("svg");

  // Worker / non-DOM path for raster images (e.g., .webp)
  if (typeof document === "undefined") {
    if (isSvg) {
      throw new Error("SVG rasterization requires a DOM document context.");
    }
    if (typeof createImageBitmap !== "function" || typeof OffscreenCanvas === "undefined") {
      throw new Error("OffscreenCanvas is unavailable for image rasterization.");
    }
    const bitmap = await createImageBitmap(blob);
    try {
      const width = targetWidth ?? (bitmap.width || 512);
      const height = targetHeight ?? (bitmap.height || 512);
      const canvas = new OffscreenCanvas(width, height);
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("Failed to acquire 2D context on OffscreenCanvas.");
      ctx.drawImage(bitmap, 0, 0, width, height);
      return await canvas.convertToBlob({ type: "image/png" });
    } finally {
      bitmap.close();
    }
  }

  // DOM path (supports both SVG and WebP cleanly via Image -> offscreen canvas)
  const objectUrl = URL.createObjectURL(blob);
  try {
    const img = await loadImageElement(objectUrl);
    const naturalWidth = targetWidth ?? (img.naturalWidth || img.width || 512);
    const naturalHeight = targetHeight ?? (img.naturalHeight || img.height || 512);
    const scale = isSvg ? 2 : 1;
    const width = Math.min(4096, Math.max(1, Math.round(naturalWidth * scale)));
    const height = Math.min(4096, Math.max(1, Math.round(naturalHeight * scale)));

    if (typeof OffscreenCanvas !== "undefined") {
      const offscreen = new OffscreenCanvas(width, height);
      const ctx = offscreen.getContext("2d");
      if (ctx) {
        ctx.drawImage(img, 0, 0, width, height);
        return await offscreen.convertToBlob({ type: "image/png" });
      }
    }

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Failed to acquire 2D canvas context.");
    ctx.drawImage(img, 0, 0, width, height);

    const domBlob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((png) => {
        if (!png || png.size === 0) {
          reject(new Error("Canvas PNG export returned an empty blob."));
          return;
        }
        resolve(png);
      }, "image/png");
    });
    const bytes = await blobToUint8Array(domBlob);
    return new Blob([toArrayBufferCopy(bytes)], { type: "image/png" });
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

export function uint8ArrayToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  const parts: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const slice = bytes.subarray(offset, offset + chunkSize);
    parts.push(String.fromCharCode(...slice));
  }
  return btoa(parts.join(""));
}

export function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export async function blobToUint8Array(blob: Blob): Promise<Uint8Array> {
  if (typeof FileReader !== "undefined") {
    try {
      const arrayBufferResult = await new Promise<unknown>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(new Error(extractErrorMessage(reader.error, "FileReader failed to read Blob.")));
        reader.readAsArrayBuffer(blob);
      });
      if (isArrayBufferLike(arrayBufferResult)) {
        return new Uint8Array(arrayBufferResult).slice();
      }
    } catch {
      // Fall back to DataURL primitive string if Firefox Xray blocks ArrayBuffer view.
    }
    const base64 = await readBlobAsDataUrlBase64(blob);
    return base64ToUint8Array(base64);
  }
  const buffer = await blob.arrayBuffer();
  return new Uint8Array(buffer);
}

export async function blobToBase64(blob: Blob): Promise<string> {
  if (typeof FileReader !== "undefined") {
    return readBlobAsDataUrlBase64(blob);
  }
  return uint8ArrayToBase64(await blobToUint8Array(blob));
}

function readBlobAsDataUrlBase64(blob: Blob): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result !== "string") {
        reject(new Error("FileReader DataURL did not return a string."));
        return;
      }
      const commaIndex = reader.result.indexOf(",");
      if (commaIndex < 0) {
        reject(new Error("Invalid DataURL returned by FileReader."));
        return;
      }
      resolve(reader.result.slice(commaIndex + 1));
    };
    reader.onerror = () => {
      reject(new Error(extractErrorMessage(reader.error, "FileReader failed to read Blob as DataURL.")));
    };
    reader.readAsDataURL(blob);
  });
}

function isArrayBufferLike(value: unknown): value is ArrayBuffer {
  if (value instanceof ArrayBuffer) return true;
  return (
    typeof value === "object" &&
    value !== null &&
    Object.prototype.toString.call(value) === "[object ArrayBuffer]"
  );
}

export function base64ToBlob(base64: string, mimeType: string): Blob {
  const bytes = base64ToUint8Array(base64);
  return new Blob([toArrayBufferCopy(bytes)], { type: mimeType || "application/octet-stream" });
}

export function resolveMimeType(filename: string, serverMimeType?: string): string {
  const cleanServer = serverMimeType?.split(";")[0]?.trim().toLowerCase();
  if (cleanServer && cleanServer !== "application/octet-stream" && cleanServer !== "binary/octet-stream") {
    return cleanServer;
  }
  const ext = filename.split(".").pop()?.toLowerCase() ?? "";
  return MIME_BY_EXTENSION[ext] ?? cleanServer ?? "application/octet-stream";
}

interface ProcessAttachmentContext {
  convoId: string;
  turnIndex: number;
  itemIndex: number;
  callbacks: CaptureStageCallbacks;
}

async function processSingleAttachment(
  attachment: Attachment,
  context: ProcessAttachmentContext
): Promise<Attachment> {
  const { convoId, turnIndex, itemIndex, callbacks } = context;
  const assetId = `${convoId}__t${turnIndex}__a${itemIndex}__${stableHash(attachment.filename + attachment.url)}`;

  try {
    // Skip placeholder-only entries and plain web citation/reference links.
    if (!attachment.captureId && (!attachment.url || attachment.url === PLACEHOLDER_URL)) {
      return attachment;
    }
    if (
      attachment.reason === "Grounding source link found." ||
      (attachment.captureKind === "link" && !isDirectBinaryFileUrl(attachment.url))
    ) {
      return attachment;
    }

    const captured = await acquireRawAsset(attachment, callbacks);
    if (!captured) return attachment;

    if (captured.blob.size > MAX_ASSET_BYTES) {
      throw new Error(`Asset "${captured.filename}" exceeds the ${Math.round(MAX_ASSET_BYTES / (1024 * 1024))}MB staging limit.`);
    }

    const normalized = await normalizeCapturedAsset(captured.blob, captured.filename, captured.mimeType);

    const stagePayload: StageAssetPayload = {
      id: assetId,
      convoId,
      turnIndex,
      filename: normalized.filename,
      mimeType: normalized.mimeType,
      transferMode: "file_upload",
      base64: await blobToBase64(normalized.blob),
      sourceUrl: attachment.url.startsWith("http") ? attachment.url : undefined
    };

    const stageRes = await callbacks.stageAsset(stagePayload);
    if (!stageRes.ok) {
      throw new Error(stageRes.error);
    }

    return {
      ...attachment,
      filename: normalized.filename,
      mimeType: normalized.mimeType,
      assetId: stageRes.assetId,
      transferMode: stageRes.transferMode,
      sizeBytes: stageRes.sizeBytes,
      turnIndex,
      captureId: undefined,
      captureError: undefined
    };
  } catch (error) {
    const message = extractErrorMessage(error, "Asset capture failed.");
    console.warn("[ConvoSync] Failed to capture/stage attachment", {
      filename: attachment.filename,
      url: attachment.url,
      error: message
    });
    return {
      ...attachment,
      turnIndex,
      captureId: undefined,
      captureError: message
    };
  }
}

async function acquireRawAsset(
  attachment: Attachment,
  callbacks: CaptureStageCallbacks
): Promise<{ blob: Blob; filename: string; mimeType: string } | null> {
  const capture = attachment.captureId ? pendingDomCaptures.get(attachment.captureId) : undefined;

  if (capture?.kind === "canvas") {
    const blob = await captureCanvasToPng(capture.element);
    return { blob, filename: capture.filename, mimeType: "image/png" };
  }

  if (capture?.kind === "svg") {
    const blob = await rasterizeSvgElementToPng(capture.element);
    const pngName = normalizeImageFilename(capture.filename, "image/png");
    return { blob, filename: pngName, mimeType: "image/png" };
  }

  if (capture?.kind === "img") {
    // Tier A: Direct in-page <canvas> extraction (zero network requests for same-origin/CORS images).
    const canvasBlob = await tryExtractImageViaCanvas(capture.element);
    if (canvasBlob) {
      return {
        blob: canvasBlob,
        filename: normalizeImageFilename(capture.filename, "image/png"),
        mimeType: "image/png"
      };
    }
  }

  const targetUrl = capture?.kind === "img" ? capture.url : attachment.url;
  if (!targetUrl) return null;

  // `blob:` and `data:` URLs are page-origin scoped; read via XHR to avoid Firefox Xray Promise issues.
  if (targetUrl.startsWith("blob:") || targetUrl.startsWith("data:")) {
    const blob = await fetchLocalUrlAsBlob(targetUrl);
    if (blob.size === 0) throw new Error("Captured local image/file was empty.");
    const mimeType = resolveMimeType(attachment.filename, blob.type);
    return { blob, filename: attachment.filename, mimeType };
  }

  if (!/^https?:/i.test(targetUrl)) {
    return null;
  }

  // Tier B: Domain-aware background service worker fetch fallback.
  const expectedPrefix = attachment.type === "image" ? "image/" : undefined;
  const remote = await callbacks.fetchRemoteAsset(targetUrl, expectedPrefix);
  if (!remote.ok) {
    const prefix = remote.expired ? "Signed URL expired or unauthorized: " : "";
    throw new Error(`${prefix}${remote.error}`);
  }

  const filename = remote.filename && !attachment.filename.startsWith("turn-")
    ? attachment.filename
    : remote.filename ?? attachment.filename;
  const mimeType = resolveMimeType(filename, remote.mimeType);
  const blob = base64ToBlob(remote.base64, mimeType);
  return { blob, filename, mimeType };
}

/**
 * Tier A image capture: draws an already-loaded `HTMLImageElement` onto an offscreen canvas
 * inside the content-script compartment and exports `image/png`. Returns `null` if incomplete
 * or tainted (`SecurityError`), signaling fallback to Tier B.
 */
async function tryExtractImageViaCanvas(img: HTMLImageElement): Promise<Blob | null> {
  if (!img.complete || img.naturalWidth <= 0 || img.naturalHeight <= 0) {
    return null;
  }

  // Prefer OffscreenCanvas so the Promise & Blob stay in the content script's own compartment.
  if (typeof OffscreenCanvas !== "undefined") {
    try {
      const offscreen = new OffscreenCanvas(img.naturalWidth, img.naturalHeight);
      const ctx = offscreen.getContext("2d");
      if (ctx) {
        ctx.drawImage(img, 0, 0, img.naturalWidth, img.naturalHeight);
        const blob = await offscreen.convertToBlob({ type: "image/png" });
        if (blob && blob.size > 0) return blob;
      }
    } catch {
      return null;
    }
  }

  try {
    const canvas = document.createElement("canvas");
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;

    ctx.drawImage(img, 0, 0, img.naturalWidth, img.naturalHeight);
    const domBlob = await new Promise<Blob | null>((resolve) => {
      try {
        canvas.toBlob((blob) => {
          resolve(blob && blob.size > 0 ? blob : null);
        }, "image/png");
      } catch {
        resolve(null);
      }
    });
    if (!domBlob) return null;

    // Copy DOM-compartment Blob bytes into a fresh content-script Blob via FileReader.
    const bytes = await blobToUint8Array(domBlob);
    return new Blob([toArrayBufferCopy(bytes)], { type: "image/png" });
  } catch {
    return null;
  }
}

function fetchLocalUrlAsBlob(url: string): Promise<Blob> {
  return new Promise<Blob>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("GET", url, true);
    xhr.responseType = "blob";
    xhr.onload = () => {
      if (xhr.status !== 0 && (xhr.status < 200 || xhr.status >= 300)) {
        reject(new Error(`Unable to read local blob/data URL (${xhr.status}).`));
        return;
      }
      const responseBlob = xhr.response as unknown;
      if (!responseBlob || typeof responseBlob !== "object") {
        reject(new Error("Local URL response did not produce a Blob."));
        return;
      }
      const mime = xhr.getResponseHeader("content-type")?.split(";")[0]?.trim() || "application/octet-stream";
      void readBlobAsDataUrlBase64(responseBlob as Blob)
        .then((base64) => resolve(base64ToBlob(base64, mime)))
        .catch(reject);
    };
    xhr.onerror = () => {
      reject(new Error("Unable to read local blob/data URL."));
    };
    xhr.send();
  });
}

export async function normalizeCapturedAsset(
  blob: Blob,
  filename: string,
  mimeType: string
): Promise<{ transferMode: "file_upload"; blob: Blob; filename: string; mimeType: string }> {
  const lowerName = filename.toLowerCase();
  const lowerMime = mimeType.toLowerCase();

  // Rasterize .svg and .webp to image/png so all target LLMs accept them natively.
  if (
    lowerMime === "image/svg+xml" ||
    lowerMime === "image/webp" ||
    lowerName.endsWith(".svg") ||
    lowerName.endsWith(".webp")
  ) {
    const pngBlob = await rasterizeImageBlobToPng(blob, lowerMime || (lowerName.endsWith(".svg") ? "image/svg+xml" : "image/webp"));
    return {
      transferMode: "file_upload",
      blob: pngBlob,
      filename: normalizeImageFilename(filename, "image/png"),
      mimeType: "image/png"
    };
  }

  // Preserve raw Blobs, filenames, and exact MIME types for all other images & documents (.pdf, .xlsx, .sqlite, .docx, etc.).
  return {
    transferMode: "file_upload",
    blob,
    filename,
    mimeType: resolveMimeType(filename, mimeType)
  };
}

function extractErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "object" && error !== null) {
    const maybeMessage = (error as { message?: unknown }).message;
    if (typeof maybeMessage === "string" && maybeMessage.trim()) return maybeMessage;
    const maybeName = (error as { name?: unknown }).name;
    if (typeof maybeName === "string" && maybeName.trim()) return maybeName;
  }
  if (typeof error === "string" && error.trim()) return error;
  try {
    const text = String(error);
    if (text && text !== "[object Object]") return text;
  } catch {
    // Ignore cross-compartment stringification failures.
  }
  return fallback;
}

function registerDomCapture(capture: PendingDomCapture): string {
  captureCounter += 1;
  const id = `cap-${capture.turnIndex}-${captureCounter}`;
  pendingDomCaptures.set(id, capture);
  return id;
}

function createAttachment(
  filename: string,
  url: string,
  source: AttachmentSource,
  confidence: AttachmentConfidence,
  reason: string,
  description?: string,
  extra?: Partial<Pick<Attachment, "captureId" | "captureKind" | "turnIndex" | "mimeType">>
): Attachment {
  return {
    type: attachmentType(filename, description ?? ""),
    filename,
    url,
    source,
    confidence,
    reason,
    ...(description ? { description } : {}),
    ...extra
  };
}

function querySelectorAllWithShadows<T extends Element>(root: ParentNode, selector: string): T[] {
  const results: T[] = Array.from(root.querySelectorAll<T>(selector));
  const stack: Element[] = Array.from(root.querySelectorAll("*"));
  while (stack.length > 0) {
    const el = stack.pop();
    if (!el?.shadowRoot) continue;
    results.push(...Array.from(el.shadowRoot.querySelectorAll<T>(selector)));
    stack.push(...Array.from(el.shadowRoot.querySelectorAll("*")));
  }
  return results;
}

function resolveImageElementSrc(img: HTMLImageElement): string {
  return img.currentSrc || img.getAttribute("src") || img.src || img.getAttribute("data-src") || img.dataset.src || "";
}

function isDecorativeOrAvatarImage(img: HTMLImageElement, url: string): boolean {
  if (img.closest("nav, [aria-hidden='true'], [data-testid*='avatar'], [class*='avatar']")) {
    return true;
  }
  const lowerUrl = url.toLowerCase();
  if (lowerUrl.includes("/avatars/") || lowerUrl.includes("favicon") || lowerUrl.includes("gravatar")) {
    return true;
  }
  const marker = `${img.alt} ${classText(img)} ${img.dataset.testid ?? ""}`.toLowerCase();
  if (/\b(avatar|favicon|profile|user-icon|logo)\b/.test(marker)) return true;

  // Reject tiny SVG data-URI icons; allow real rasterized/GenUI images.
  if (lowerUrl.startsWith("data:image/svg+xml")) {
    const rect = img.getBoundingClientRect();
    const w = img.naturalWidth || rect.width || img.width;
    const h = img.naturalHeight || rect.height || img.height;
    if (w < 120 || h < 120) return true;
  }

  if (img.naturalWidth > 0 && img.naturalHeight > 0) {
    if (img.naturalWidth < 120 || img.naturalHeight < 120) return true;
    return false;
  }

  const rect = img.getBoundingClientRect();
  if ((rect.width > 0 && rect.width < 120) || (rect.height > 0 && rect.height < 120)) {
    return true;
  }

  // If still decoding and inside a small icon button, skip.
  const buttonAncestor = img.closest("button, [role='button']");
  if (buttonAncestor) {
    const btnRect = buttonAncestor.getBoundingClientRect();
    if (btnRect.width > 0 && btnRect.width < 64 && btnRect.height > 0 && btnRect.height < 64) {
      return true;
    }
  }

  return false;
}

function isCapturableCanvas(canvas: HTMLCanvasElement): boolean {
  if (canvas.closest("button, nav, [aria-hidden='true']")) return false;
  const rect = canvas.getBoundingClientRect();
  const w = canvas.width || rect.width;
  const h = canvas.height || rect.height;
  return w >= 32 && h >= 32;
}

function isCapturableSvg(svg: SVGSVGElement): boolean {
  if (svg.closest("button, nav, [role='button'], [aria-hidden='true'], [data-testid*='icon'], [class*='icon']")) {
    return false;
  }
  const marker = `${svg.getAttribute("class") ?? ""} ${svg.getAttribute("aria-label") ?? ""}`.toLowerCase();
  if (/\bicon\b/.test(marker)) return false;

  const { width, height } = resolveSvgDimensions(svg);
  if (width < 48 || height < 48) return false;
  return Boolean(svg.querySelector("path, rect, circle, polygon, polyline, ellipse, line, text"));
}

function resolveSvgDimensions(svg: SVGSVGElement): { width: number; height: number } {
  const rect = svg.getBoundingClientRect();
  if (rect.width >= 1 && rect.height >= 1) {
    return { width: Math.round(rect.width), height: Math.round(rect.height) };
  }
  const viewBox = svg.viewBox?.baseVal;
  if (viewBox && viewBox.width >= 1 && viewBox.height >= 1) {
    return { width: Math.round(viewBox.width), height: Math.round(viewBox.height) };
  }
  const attrW = Number.parseFloat(svg.getAttribute("width") ?? "");
  const attrH = Number.parseFloat(svg.getAttribute("height") ?? "");
  return {
    width: Number.isFinite(attrW) && attrW > 0 ? Math.round(attrW) : 512,
    height: Number.isFinite(attrH) && attrH > 0 ? Math.round(attrH) : 384
  };
}

function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise<HTMLImageElement>((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Failed to decode image into Image element for PNG rasterization."));
    img.src = src;
  });
}

function ensureImageFilename(inferred: string | null, url: string, fallback: string): string {
  if (inferred && /\.(png|jpe?g|gif|webp|svg)$/i.test(inferred)) return inferred;
  if (url.startsWith("data:image/")) {
    const subtype = url.slice("data:image/".length).split(/[;,]/)[0]?.replace("+xml", "") || "png";
    return `${fallback.replace(/\.\w+$/, "")}.${subtype === "jpeg" ? "jpg" : subtype}`;
  }
  const fromUrl = filenameFromUrl(url);
  if (/\.(png|jpe?g|gif|webp|svg)$/i.test(fromUrl)) return fromUrl;
  return fallback;
}

function normalizeImageFilename(filename: string, targetMimeType: string): string {
  if (targetMimeType === "image/png") {
    if (/\.(svg|webp)$/i.test(filename)) {
      return filename.replace(/\.(svg|webp)$/i, ".png");
    }
    if (!/\.(png|jpe?g|gif)$/i.test(filename)) {
      return `${filename}.png`;
    }
  }
  return filename;
}

function toArrayBufferCopy(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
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

function isInsideProseOrCode(node: HTMLElement): boolean {
  return Boolean(
    node.closest(
      "pre, code, .markdown, [class*='markdown'], [class*='prose'], .model-response-text, [data-response-body], [data-message-author-role] .markdown"
    )
  );
}

function isDirectBinaryFileUrl(url: string): boolean {
  if (url.startsWith("blob:") || url.startsWith("data:")) return true;
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    return (
      host.endsWith("oaiusercontent.com") ||
      host.endsWith("googleusercontent.com") ||
      host.endsWith("googleapis.com") ||
      host.endsWith("claudeusercontent.com") ||
      (host === "chatgpt.com" && parsed.pathname.startsWith("/backend-api/files/")) ||
      (host.endsWith("claude.ai") && parsed.pathname.includes("/files/"))
    );
  } catch {
    return false;
  }
}

function isTurnOrProseBoundary(node: HTMLElement): boolean {
  return (
    node.matches(
      "article, main, user-query, model-response, [role='user'], [role='model'], [data-message-author-role], [data-chatgpt-selection-message-id], [data-testid*='conversation-turn'], .markdown, [class*='prose']"
    ) || (node.textContent?.trim().length ?? 0) > 260
  );
}

function findPreviewCard(node: HTMLElement): HTMLElement {
  let candidate: HTMLElement = node;
  for (let level = 0; level < 5 && candidate.parentElement; level += 1) {
    if (isTurnOrProseBoundary(candidate.parentElement)) break;
    if (inspectFileUi(candidate).hasFileUi) return candidate;
    candidate = candidate.parentElement;
  }
  return node;
}

function inspectFileUi(card: HTMLElement): { hasFileUi: boolean; hasIcon: boolean } {
  if (isTurnOrProseBoundary(card)) return { hasFileUi: false, hasIcon: false };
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
    const raw =
      node.getAttribute("data-download-url") ??
      node.getAttribute("data-url") ??
      node.getAttribute("href") ??
      node.getAttribute("src") ??
      node.getAttribute("onclick") ??
      "";
    const blob = raw.match(/blob:[^\s'";]+/i)?.[0];
    if (blob) return blob;
    if (/^https?:|^\//.test(raw)) return resolveUrl(raw, baseUrl);
  }
  return null;
}

function resolveUrl(rawUrl: string, baseUrl: string, allowDataImage: boolean = false): string | null {
  if (!rawUrl || /^javascript:/i.test(rawUrl)) return null;
  if (rawUrl.startsWith("data:")) {
    return allowDataImage && rawUrl.startsWith("data:image/") ? rawUrl : null;
  }
  if (rawUrl.startsWith("blob:")) return rawUrl;
  try {
    return new URL(rawUrl, baseUrl).href;
  } catch {
    return null;
  }
}

function attachmentType(filename: string, hint: string): AttachmentType {
  const marker = `${filename} ${hint}`.toLowerCase();
  if (/\.(xlsx?|csv|tsv|sqlite|db)\b|spreadsheet|excel|database/.test(marker)) return "spreadsheet";
  if (/\.pdf\b/.test(marker)) return "pdf";
  if (/\.(png|jpe?g|gif|webp|svg)\b|image|diagram|canvas/.test(marker)) return "image";
  if (/\.(py|js|jsx|ts|tsx|html?|json|jsonl|md|sql|go|rs|java|css|scss|sh|ya?ml|toml)\b|code|artifact/.test(marker)) return "code";
  if (/\.docx?\b|document/.test(marker)) return "document";
  return "other";
}

function filenameFromUrl(url: string): string {
  try {
    const last = new URL(url).pathname.split("/").pop();
    return decodeURIComponent(last || "Attachment");
  } catch {
    return "Attachment";
  }
}

function classText(node: Element): string {
  return typeof node.className === "string" ? node.className : "";
}

function describeNode(node: HTMLElement): { tag: string; className: string; testId: string | null } {
  return { tag: node.tagName, className: classText(node), testId: node.dataset.testid ?? null };
}

function logRejected(filename: string, reason: string, diagnostics: ReturnType<typeof describeNode>): void {
  console.log("[ConvoSync] Rejected filename candidate", { filename, reason, ...diagnostics });
}

function stableHash(value: string): string {
  let hash = 5381;
  for (let i = 0; i < value.length; i += 1) {
    hash = (hash * 33) ^ value.charCodeAt(i);
  }
  return (hash >>> 0).toString(36);
}

function deduplicate(attachments: Attachment[]): Attachment[] {
  const sourcePriority: Record<AttachmentSource, number> = { "direct-link": 3, "component-extracted": 2, inferred: 1 };
  const confidencePriority: Record<AttachmentConfidence, number> = { high: 3, medium: 2, low: 1 };
  const unique = new Map<string, Attachment>();
  for (const attachment of attachments) {
    const key = attachment.captureKind === "img" || attachment.captureKind === "canvas" || attachment.captureKind === "svg"
      ? `${attachment.filename.toLowerCase()}::${attachment.url}`
      : attachment.filename.toLowerCase();
    const previous = unique.get(key);
    if (
      !previous ||
      confidencePriority[attachment.confidence] > confidencePriority[previous.confidence] ||
      (attachment.confidence === previous.confidence && sourcePriority[attachment.source] > sourcePriority[previous.source])
    ) {
      unique.set(key, attachment);
    }
  }
  return [...unique.values()];
}

export type { AssetTransferMode } from "./storage/asset-db";
