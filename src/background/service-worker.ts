import {
  base64ToBlob,
  blobToBase64,
  conversationAttachments,
  normalizeCapturedAsset,
  resolveMimeType,
  uint8ArrayToBase64
} from "../core/attachments";
import { injectIntoTarget, isTargetPageSupported } from "../core/bridge/injector";
import type {
  BridgeInjectionResponse,
  CaptureSingleImageResponse,
  ClearAssetsResponse,
  DownloadFileResponse,
  ExtensionRequest,
  ExtensionResponse,
  FetchRemoteAssetResponse,
  GetStagedAssetsResponse,
  RuntimeMessage,
  RuntimeResponse,
  StageAssetResponse,
  TargetPlatform
} from "../core/messages";
import type { Conversation } from "../core/models";
import { detectPlatform } from "../core/parsers";
import { assetDb, type StagedAssetRecord } from "../core/storage/asset-db";
import {
  clearTabState,
  getStandaloneImageSelectionKey,
  getTabState,
  updateTabState,
  type TabStandaloneImage
} from "../core/storage/tab-state";

const LAST_CONVERSATION_KEY = "lastConversation";
const LAST_DETECTED_PLATFORM_KEY = "lastDetectedPlatform";
const EXTRACT_IMAGE_MENU_ID = "convosync-extract-single-image";
const SUPPORTED_PAGE_PATTERNS = [
  "https://chatgpt.com/*",
  "https://chat.openai.com/*",
  "https://claude.ai/*",
  "https://*.claude.ai/*"
];
const MAX_FETCH_BYTES = 50 * 1024 * 1024;
const FIRST_PARTY_AI_CDN_PATTERN =
  /(\.|^)(chatgpt\.com|chat\.openai\.com|oaiusercontent\.com|claude\.ai|claudeusercontent\.com)$/i;

function registerContextMenus(): void {
  if (!chrome.contextMenus) return;
  try {
    chrome.contextMenus.removeAll(() => {
      void chrome.runtime.lastError;
      chrome.contextMenus.create(
        {
          id: EXTRACT_IMAGE_MENU_ID,
          title: "Add image to ConvoSync",
          contexts: ["image"],
          documentUrlPatterns: SUPPORTED_PAGE_PATTERNS
        },
        () => {
          void chrome.runtime.lastError;
        }
      );
    });
  } catch (error) {
    console.warn("[ConvoSync] Failed to register context menu", error);
  }
}

// Automatic 24-hour TTL purge & context menu registration on extension startup and installation.
chrome.runtime.onInstalled.addListener(() => {
  registerContextMenus();
  void assetDb.purgeExpiredAssets().catch((error: unknown) => {
    console.warn("[ConvoSync] Initial asset TTL purge failed", error);
  });
});

chrome.runtime.onStartup.addListener(() => {
  registerContextMenus();
  void assetDb.purgeExpiredAssets().catch((error: unknown) => {
    console.warn("[ConvoSync] Startup asset TTL purge failed", error);
  });
});

// Automatically clean up persisted tab state & unshared staged assets when a tab is closed.
chrome.tabs.onRemoved.addListener((tabId) => {
  void clearTabState(tabId).catch((error: unknown) => {
    console.debug("[ConvoSync] Failed to clean up closed tab state", { tabId, error });
  });
});

if (chrome.contextMenus?.onClicked) {
  chrome.contextMenus.onClicked.addListener((info, tab) => {
    if (info.menuItemId !== EXTRACT_IMAGE_MENU_ID) return;
    if (tab?.id === undefined || !info.srcUrl) return;
    void handleContextMenuImageCapture(tab.id, info.srcUrl, info.frameId, tab.url ?? info.pageUrl);
  });
}

// Keep active tab SPA state synchronized when URL changes via browser history/tab updates.
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (!changeInfo.url) return;
  const platform = detectPlatform(changeInfo.url);
  if (!platform) return;

  const meta = {
    platform,
    url: changeInfo.url,
    tabId,
    detectedAt: new Date().toISOString()
  };

  void chrome.storage.local.set({ [LAST_DETECTED_PLATFORM_KEY]: meta });
  if (chrome.storage.session) {
    void chrome.storage.session.set({ [`tabRoute:${tabId}`]: meta }).catch(() => {});
  }

  void chrome.tabs.sendMessage<ExtensionRequest>(tabId, {
    type: "CONVOSYNC_TAB_URL_UPDATED",
    url: changeInfo.url,
    platform
  }).catch(() => {});
});

const PRIVILEGED_EXTENSION_MESSAGE_TYPES = new Set<RuntimeMessage["type"]>([
  "CONVOSYNC_GET_LAST_CONVERSATION",
  "CONVOSYNC_GET_TAB_STATE",
  "CONVOSYNC_CLEAR_TAB_STATE",
  "CONVOSYNC_DOWNLOAD_FILE",
  "CONVOSYNC_GET_STAGED_ASSETS",
  "CONVOSYNC_CLEAR_CONVO_ASSETS",
  "CONVOSYNC_PURGE_EXPIRED_ASSETS",
  "CONVOSYNC_BRIDGE_INJECT",
  "CONVOSYNC_EXTRACT_ACTIVE_CONVERSATION"
]);

/** Coordinates popup/content requests, SPA route sync, CORS-free asset fetches, and IndexedDB staging. */
chrome.runtime.onMessage.addListener((
  request: RuntimeMessage,
  sender,
  sendResponse: (response: RuntimeResponse) => void
) => {
  if (sender.id !== chrome.runtime.id) return false;

  const isExtensionPage = !sender.tab && Boolean(sender.url?.startsWith(chrome.runtime.getURL("")));
  if (PRIVILEGED_EXTENSION_MESSAGE_TYPES.has(request.type) && !isExtensionPage) {
    return false;
  }
  if (!isExtensionPage && (!sender.tab?.url || !detectPlatform(sender.tab.url))) {
    return false;
  }

  if (request.type === "CONVOSYNC_PLATFORM_DETECTED") {
    void chrome.storage.local.set({
      [LAST_DETECTED_PLATFORM_KEY]: {
        platform: request.platform,
        url: request.url,
        tabId: sender.tab?.id,
        detectedAt: new Date().toISOString()
      }
    });
    return false;
  }

  if (request.type === "CONVOSYNC_ROUTE_CHANGED") {
    const meta = {
      platform: request.platform,
      url: request.url,
      conversationId: request.conversationId,
      tabId: sender.tab?.id,
      detectedAt: new Date().toISOString()
    };
    void chrome.storage.local.set({ [LAST_DETECTED_PLATFORM_KEY]: meta });
    if (chrome.storage.session && sender.tab?.id !== undefined) {
      void chrome.storage.session.set({ [`tabRoute:${sender.tab.id}`]: meta }).catch(() => {});
    }
    return false;
  }

  if (request.type === "CONVOSYNC_CACHE_UPDATED") {
    void chrome.storage.local.set({ [LAST_CONVERSATION_KEY]: request.conversation });
    if (chrome.storage.session && sender.tab?.id !== undefined) {
      void chrome.storage.session.set({ [`tabConvo:${sender.tab.id}`]: request.conversation }).catch(() => {});
    }
    return false;
  }

  if (request.type === "CONVOSYNC_FETCH_REMOTE_ASSET") {
    void handleFetchRemoteAsset(request.url, request.expectedMimePrefix)
      .then(sendResponse)
      .catch((error: unknown) => {
        sendResponse({
          ok: false,
          error: error instanceof Error ? error.message : "Failed to fetch remote asset."
        });
      });
    return true;
  }

  if (request.type === "CONVOSYNC_STAGE_ASSET") {
    void handleStageAsset(request.asset)
      .then(sendResponse)
      .catch((error: unknown) => {
        sendResponse({
          ok: false,
          error: error instanceof Error ? error.message : "Failed to stage asset in ConvoSyncAssetsDB."
        });
      });
    return true;
  }

  if (request.type === "CONVOSYNC_GET_STAGED_ASSETS") {
    void handleGetStagedAssets(request.convoId)
      .then(sendResponse)
      .catch((error: unknown) => {
        sendResponse({
          ok: false,
          error: error instanceof Error ? error.message : "Failed to load staged assets."
        });
      });
    return true;
  }

  if (request.type === "CONVOSYNC_CLEAR_CONVO_ASSETS") {
    void assetDb.deleteAssetsByConvo(request.convoId)
      .then((count): ClearAssetsResponse => ({ ok: true, count }))
      .then(sendResponse)
      .catch((error: unknown) => {
        sendResponse({
          ok: false,
          error: error instanceof Error ? error.message : "Failed to clear conversation assets."
        });
      });
    return true;
  }

  if (request.type === "CONVOSYNC_PURGE_EXPIRED_ASSETS") {
    void assetDb.purgeExpiredAssets()
      .then((count): ClearAssetsResponse => ({ ok: true, count }))
      .then(sendResponse)
      .catch((error: unknown) => {
        sendResponse({
          ok: false,
          error: error instanceof Error ? error.message : "Failed to purge expired assets."
        });
      });
    return true;
  }

  if (request.type === "CONVOSYNC_GET_LAST_CONVERSATION") {
    void chrome.storage.local.get(LAST_CONVERSATION_KEY).then((stored) => {
      const conversation = stored[LAST_CONVERSATION_KEY] as Conversation | undefined;
      sendResponse(conversation ? { ok: true, conversation } : { ok: false, error: "No saved conversation yet." });
    });
    return true;
  }

  if (request.type === "CONVOSYNC_GET_TAB_STATE") {
    void getTabState(request.tabId)
      .then((state) => sendResponse({ ok: true, state }))
      .catch((error: unknown) => {
        sendResponse({
          ok: false,
          error: error instanceof Error ? error.message : "Failed to load tab state."
        });
      });
    return true;
  }

  if (request.type === "CONVOSYNC_CLEAR_TAB_STATE") {
    void clearTabState(request.tabId, { preserveOptions: request.preserveOptions })
      .then((state) => {
        void chrome.action?.setBadgeText({ tabId: request.tabId, text: "" }).catch(() => {});
        sendResponse({ ok: true, state });
      })
      .catch((error: unknown) => {
        sendResponse({
          ok: false,
          error: error instanceof Error ? error.message : "Failed to clear tab state."
        });
      });
    return true;
  }

  if (request.type === "CONVOSYNC_DOWNLOAD_FILE") {
    void handleDownloadFile(request.filename, request.mimeType, request.base64)
      .then(sendResponse)
      .catch((error: unknown) => {
        sendResponse({
          ok: false,
          error: error instanceof Error ? error.message : "Unable to start download."
        });
      });
    return true;
  }

  if (request.type === "CONVOSYNC_BRIDGE_INJECT") {
    void findTargetTab(request.target)
      .then((tab) => {
        if (tab?.id === undefined) {
          const response: BridgeInjectionResponse = {
            success: false,
            method: "clipboard",
            targetFound: false,
            uploadedFiles: [],
            downloaded: [],
            failed: [],
            error: `Open ${platformDisplayName(request.target)} in another tab first.`
          };
          sendResponse(response);
          return;
        }
        return injectIntoTarget(
          tab.id,
          {
            conversationContent: request.content,
            sourcePlatform: request.sourcePlatform,
            conversationTitle: request.conversationTitle,
            conversationId: request.conversationId,
            attachments: request.attachments,
            assetIds: request.assetIds
          },
          request.target
        ).then((result) => sendResponse({ ...result, targetFound: true }));
      })
      .catch((error: unknown) => {
        sendResponse({
          success: false,
          method: "clipboard",
          targetFound: false,
          uploadedFiles: [],
          downloaded: [],
          failed: [],
          error: error instanceof Error ? error.message : "Unable to locate the target tab."
        });
      });
    return true;
  }

  if (request.type !== "CONVOSYNC_EXTRACT_ACTIVE_CONVERSATION") return false;
  const extractStartedAt = Date.now();
  let targetTabId: number | undefined;
  void chrome.tabs.query({ active: true, lastFocusedWindow: true })
    .then((tabs) => {
      const tabId = tabs[0]?.id;
      if (!tabId) throw new Error("No active browser tab found.");
      targetTabId = tabId;
      return chrome.tabs.sendMessage<ExtensionRequest, ExtensionResponse>(tabId, request);
    })
    .then(async (response) => {
      if (response.ok) {
        await pruneOrphanedConvoAssets(response.conversation, extractStartedAt, targetTabId);
        await chrome.storage.local.set({ [LAST_CONVERSATION_KEY]: response.conversation });
        if (targetTabId !== undefined) {
          await updateTabState(targetTabId, (current) => ({
            ...current,
            conversation: response.conversation,
            url: response.conversation.sourceUrl || current.url,
            options: {
              ...current.options,
              includeImages: request.includeImages ?? current.options.includeImages,
              selectedChunkIndex: 0
            }
          })).catch(() => {});
        }
      }
      sendResponse(response);
    })
    .catch(() => {
      sendResponse({
        ok: false,
        error: "ConvoSync is unavailable on this page. Open a loaded AI conversation and try again."
      });
    });
  return true;
});

async function handleFetchRemoteAsset(
  url: string,
  expectedMimePrefix?: string
): Promise<FetchRemoteAssetResponse> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, error: `Invalid asset URL: ${url}` };
  }

  if (parsed.protocol !== "https:") {
    return {
      ok: false,
      error: `Only HTTPS remote assets are permitted (got "${parsed.protocol}").`
    };
  }

  if (isPrivateOrLocalHost(parsed.hostname)) {
    return {
      ok: false,
      error: `Blocked fetch to private or local network host (${parsed.hostname}).`
    };
  }

  const isFirstPartyAiCdn = FIRST_PARTY_AI_CDN_PATTERN.test(parsed.hostname);
  let response: Response;
  try {
    response = await fetch(parsed.href, {
      method: "GET",
      credentials: isFirstPartyAiCdn ? "include" : "omit",
      cache: isFirstPartyAiCdn ? "no-store" : "force-cache"
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "NetworkError when attempting to fetch resource.";
    return {
      ok: false,
      needsPermission: !isFirstPartyAiCdn,
      error: !isFirstPartyAiCdn
        ? `External CDN blocked by CORS/missing permission (${parsed.hostname}): ${message}`
        : `Authenticated CDN fetch failed (${parsed.hostname}): ${message}`
    };
  }

  if (!response.ok) {
    const expired = response.status === 401 || response.status === 403 || response.status === 404 || response.status === 410;
    return {
      ok: false,
      status: response.status,
      expired,
      needsPermission: !isFirstPartyAiCdn && (response.status === 401 || response.status === 403),
      error: expired
        ? `Remote CDN asset returned HTTP ${response.status} (signed URL may have expired or session changed).`
        : `Remote asset fetch failed with HTTP ${response.status}.`
    };
  }

  const rawContentType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (expectedMimePrefix === "image/" && !rawContentType.startsWith("image/")) {
    return {
      ok: false,
      expired: rawContentType === "text/html",
      error: `Expected image/* response from ${parsed.hostname}, received "${rawContentType || "unknown"}" (hotlink protection or auth redirect).`
    };
  }
  if (rawContentType === "text/html" && expectedMimePrefix !== "text/") {
    return {
      ok: false,
      expired: true,
      error: "CDN returned an HTML page instead of binary asset data (authentication may have expired)."
    };
  }

  const buffer = await response.arrayBuffer();
  if (buffer.byteLength === 0) {
    return { ok: false, error: "Remote asset response was empty (0 bytes)." };
  }
  if (buffer.byteLength > MAX_FETCH_BYTES) {
    return { ok: false, error: `Remote asset exceeds ${Math.round(MAX_FETCH_BYTES / (1024 * 1024))}MB limit.` };
  }

  const bytes = new Uint8Array(buffer);
  const filename = parseContentDispositionFilename(response.headers.get("content-disposition"));
  const mimeType = resolveMimeType(filename ?? parsed.pathname, rawContentType);
  const base64 = uint8ArrayToBase64(bytes);

  return {
    ok: true,
    base64,
    mimeType,
    ...(filename ? { filename } : {}),
    sizeBytes: buffer.byteLength
  };
}

async function handleStageAsset(
  payload: Extract<ExtensionRequest, { type: "CONVOSYNC_STAGE_ASSET" }>["asset"]
): Promise<StageAssetResponse> {
  const createdAt = Date.now();
  const blob = base64ToBlob(payload.base64, payload.mimeType);
  if (blob.size === 0) {
    return { ok: false, error: `Cannot stage empty binary asset "${payload.filename}".` };
  }

  const record: StagedAssetRecord = {
    id: payload.id,
    convoId: payload.convoId,
    turnIndex: payload.turnIndex,
    filename: payload.filename,
    mimeType: payload.mimeType || blob.type || "application/octet-stream",
    transferMode: "file_upload",
    blob,
    createdAt,
    sizeBytes: blob.size,
    ...(payload.sourceUrl ? { sourceUrl: payload.sourceUrl } : {})
  };

  await assetDb.putAsset(record);
  void assetDb.purgeExpiredAssets().catch((error: unknown) => {
    console.debug("[ConvoSync] Background TTL purge skipped", error);
  });

  return {
    ok: true,
    assetId: record.id,
    transferMode: record.transferMode,
    sizeBytes: record.sizeBytes
  };
}

async function handleGetStagedAssets(convoId: string): Promise<GetStagedAssetsResponse> {
  await assetDb.purgeExpiredAssets().catch(() => 0);
  const assets = await assetDb.getAssetSummariesByConvo(convoId);
  return { ok: true, assets };
}

async function handleContextMenuImageCapture(
  tabId: number,
  srcUrl: string,
  frameId?: number,
  pageUrl?: string
): Promise<void> {
  try {
    const existingState = await getTabState(tabId);
    const convoId = existingState?.conversation?.id ?? `tab-${tabId}-images`;

    let capturedImage: TabStandaloneImage | null = null;

    // Primary path: ask the active tab's content script to capture via Tier A canvas or Tier B fetch.
    try {
      const messageOptions = typeof frameId === "number" ? { frameId } : undefined;
      const response = await chrome.tabs.sendMessage<ExtensionRequest, CaptureSingleImageResponse>(
        tabId,
        { type: "CONVOSYNC_CAPTURE_SINGLE_IMAGE", srcUrl, convoId },
        messageOptions ?? {}
      );
      if (response?.ok) {
        capturedImage = response.image;
      }
    } catch {
      // Fall back to direct service-worker fetch below if the content script frame is unreachable.
    }

    // Fallback path: direct background fetch & normalization for HTTPS URLs.
    if (!capturedImage && /^https?:/i.test(srcUrl)) {
      const remote = await handleFetchRemoteAsset(srcUrl, "image/");
      if (remote.ok) {
        const rawFilename = remote.filename ?? inferImageFilenameFromUrl(srcUrl);
        const rawBlob = base64ToBlob(remote.base64, remote.mimeType);
        const normalized = await normalizeCapturedAsset(rawBlob, rawFilename, remote.mimeType);
        const assetId = `${convoId}__ctx__${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
        const stageRes = await handleStageAsset({
          id: assetId,
          convoId,
          turnIndex: -1,
          filename: normalized.filename,
          mimeType: normalized.mimeType,
          transferMode: "file_upload",
          base64: await blobToBase64(normalized.blob),
          sourceUrl: srcUrl
        });
        if (stageRes.ok) {
          capturedImage = {
            id: stageRes.assetId,
            assetId: stageRes.assetId,
            filename: normalized.filename,
            mimeType: normalized.mimeType,
            url: srcUrl,
            sourceUrl: srcUrl,
            sizeBytes: stageRes.sizeBytes,
            addedAt: new Date().toISOString()
          };
        }
      }
    }

    if (!capturedImage) {
      console.warn("[ConvoSync] Context menu image capture yielded no image", { tabId, srcUrl });
      return;
    }

    const imageToAdd = capturedImage;
    const updated = await updateTabState(tabId, (current) => {
      const remaining = current.standaloneImages.filter(
        (item) => item.url !== imageToAdd.url && item.id !== imageToAdd.id
      );
      const removedKeySet = new Set([
        getStandaloneImageSelectionKey(imageToAdd),
        imageToAdd.id,
        ...(imageToAdd.assetId ? [imageToAdd.assetId] : [])
      ]);
      return {
        ...current,
        ...(pageUrl ? { url: current.url ?? pageUrl } : {}),
        standaloneImages: [...remaining, imageToAdd],
        excludedImageIds: current.excludedImageIds.filter((id) => !removedKeySet.has(id))
      };
    });

    if (chrome.action?.setBadgeText) {
      await chrome.action.setBadgeBackgroundColor({ tabId, color: "#6366f1" }).catch(() => {});
      await chrome.action.setBadgeText({ tabId, text: String(updated.standaloneImages.length) }).catch(() => {});
    }
  } catch (error) {
    console.warn("[ConvoSync] Context menu image capture failed", { tabId, srcUrl, error });
  }
}

function inferImageFilenameFromUrl(url: string): string {
  try {
    const pathname = new URL(url).pathname;
    const segment = pathname.split("/").pop();
    if (segment && /\.(png|jpe?g|gif|webp|svg)$/i.test(segment)) {
      return decodeURIComponent(segment);
    }
  } catch {
    // Ignore malformed URL.
  }
  return `context-image-${Date.now().toString(36)}.png`;
}

async function pruneOrphanedConvoAssets(
  conversation: Conversation,
  minTimestamp: number,
  tabId?: number
): Promise<void> {
  const activeAssetIds = new Set(
    conversationAttachments(conversation.messages)
      .map((att) => att.assetId)
      .filter((id): id is string => Boolean(id))
  );
  if (tabId !== undefined) {
    const tabState = await getTabState(tabId);
    for (const img of tabState?.standaloneImages ?? []) {
      if (img.assetId) activeAssetIds.add(img.assetId);
    }
  }
  const existing = await assetDb.getAssetSummariesByConvo(conversation.id);
  await Promise.all(
    existing
      .filter((asset) => !activeAssetIds.has(asset.id) || (asset.turnIndex >= 0 && asset.createdAt < minTimestamp))
      .map((asset) => assetDb.deleteAsset(asset.id))
  );
}

function parseContentDispositionFilename(header: string | null): string | undefined {
  if (!header) return undefined;
  const utf8Match = header.match(/filename\*\s*=\s*UTF-8''([^;]+)/i);
  if (utf8Match?.[1]) {
    try {
      return decodeURIComponent(utf8Match[1].trim().replace(/^["']|["']$/g, ""));
    } catch {
      return utf8Match[1].trim();
    }
  }
  const plainMatch = header.match(/filename\s*=\s*"?([^";]+)"?/i);
  return plainMatch?.[1]?.trim() || undefined;
}

async function findTargetTab(target: TargetPlatform): Promise<chrome.tabs.Tab | undefined> {
  const tabs = await chrome.tabs.query({});
  const activeMatches = tabs.filter(
    (tab) => tab.active && tab.url !== undefined && isTargetPageSupported(tab.url, target)
  );
  if (activeMatches.length > 0) return activeMatches[0];
  return tabs.find((tab) => tab.url !== undefined && isTargetPageSupported(tab.url, target));
}

const activeDownloadObjectUrls = new Map<number, string>();

if (chrome.downloads?.onChanged) {
  chrome.downloads.onChanged.addListener((delta) => {
    const state = delta.state?.current;
    if (state !== "complete" && state !== "interrupted") return;
    const objectUrl = activeDownloadObjectUrls.get(delta.id);
    if (!objectUrl) return;
    activeDownloadObjectUrls.delete(delta.id);
    try {
      URL.revokeObjectURL(objectUrl);
    } catch {
      // Ignore revoke errors if already cleaned up.
    }
  });
}

async function handleDownloadFile(
  filename: string,
  mimeType: string,
  base64: string
): Promise<DownloadFileResponse> {
  if (!chrome.downloads?.download) {
    return { ok: false, error: "DOWNLOADS_API_UNAVAILABLE" };
  }

  const baseName = filename.split(/[/\\]/).pop() ?? "convosync-export.pdf";
  const safeName = baseName.replace(/[:*?"<>|]+/g, "-").replace(/^\.+/, "") || "convosync-export.pdf";
  const resolvedMime = mimeType || "application/octet-stream";

  // In Firefox MV3 (background.scripts), creating the blob: URL in the persistent background
  // page prevents the popup closing on `saveAs: true` from revoking the URL mid-download.
  // In Chromium MV3 service workers, URL.createObjectURL is absent, so fall back to data: URL.
  let downloadUrl: string;
  let createdObjectUrl: string | null = null;
  if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
    const blob = base64ToBlob(base64, resolvedMime);
    createdObjectUrl = URL.createObjectURL(blob);
    downloadUrl = createdObjectUrl;
  } else {
    downloadUrl = `data:${resolvedMime};base64,${base64}`;
  }

  try {
    const downloadId = await new Promise<number>((resolve, reject) => {
      chrome.downloads.download(
        {
          url: downloadUrl,
          filename: safeName,
          saveAs: true
        },
        (id) => {
          const lastErr = chrome.runtime.lastError;
          if (lastErr) {
            reject(new Error(lastErr.message || "Download failed."));
            return;
          }
          if (typeof id !== "number") {
            reject(new Error("Browser did not return a download ID."));
            return;
          }
          resolve(id);
        }
      );
    });

    if (createdObjectUrl) {
      activeDownloadObjectUrls.set(downloadId, createdObjectUrl);
      globalThis.setTimeout(() => {
        const stored = activeDownloadObjectUrls.get(downloadId);
        if (stored) {
          activeDownloadObjectUrls.delete(downloadId);
          try {
            URL.revokeObjectURL(stored);
          } catch {
            // Ignore revoke error.
          }
        }
      }, 5 * 60_000);
    }

    return { ok: true, downloadId };
  } catch (error) {
    if (createdObjectUrl) {
      try {
        URL.revokeObjectURL(createdObjectUrl);
      } catch {
        // Ignore revoke error.
      }
    }
    return {
      ok: false,
      error: error instanceof Error ? error.message : "Download failed."
    };
  }
}

function isPrivateOrLocalHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "::1" ||
    host === "::" ||
    host.startsWith("fe80:") ||
    host.startsWith("fc") ||
    host.startsWith("fd")
  ) {
    return true;
  }
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!ipv4) return false;
  const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}

function platformDisplayName(target: TargetPlatform): string {
  return target === "chatgpt" ? "ChatGPT" : "Claude";
}
