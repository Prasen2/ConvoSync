import {
  captureAndStageConversationAssets,
  captureSingleImageFromDom,
  clearPendingDomCaptures,
  extractAttachmentsFromElement,
  isImageAttachment
} from "../core/attachments";
import type {
  CaptureSingleImageResponse,
  ExtensionRequest,
  ExtensionResponse,
  FetchRemoteAssetResponse,
  StageAssetPayload,
  StageAssetResponse,
  TargetPlatform
} from "../core/messages";
import type { Attachment, ParsedConversation } from "../core/models";
import {
  detectPlatform,
  extractConversation,
  extractConversationIdFromUrl,
  harvestChatGptTurnImages,
  parseChatGptNetworkPayload,
  parseChatGptSsePayload,
  parseClaudeNetworkPayload,
  parseClaudeSsePayload,
  type SupportedPlatform
} from "../core/parsers";
import { asArray, asString, isRecord } from "../core/parsers/network-utils";

const MAIN_HOOK_SOURCE = "convosync-network-hook";

interface HookRouteChangedPayload {
  source: string;
  type: "CONVOSYNC_ROUTE_CHANGED";
  url: string;
  platform: TargetPlatform;
  conversationId: string | null;
}

interface HookNetworkPayload {
  source: string;
  type: "CONVOSYNC_NETWORK_PAYLOAD";
  platform: TargetPlatform;
  kind: "history_json" | "sse_stream";
  url: string;
  pageUrl: string;
  conversationId: string | null;
  orgId: string | null;
  rawBody: string;
  requestBody: string | null;
  authHeader: string | null;
}

/** Tier 2 in-memory cache keyed by `${platform}:${conversationId}`. */
const conversationCache = new Map<string, ParsedConversation>();
let lastCacheKey: string | null = null;

let capturedChatGptAuthHeader: string | null = null;
let capturedClaudeOrgId: string | null = null;
let lastKnownUrl = window.location.href;

const initialPlatform = detectPlatform(window.location.href);
if (initialPlatform) {
  console.debug("[ConvoSync] Content script loaded", { platform: initialPlatform, url: window.location.href });
  void chrome.runtime.sendMessage({
    type: "CONVOSYNC_PLATFORM_DETECTED",
    platform: initialPlatform,
    url: window.location.href
  }).catch((error: unknown) => console.debug("[ConvoSync] Unable to notify background of platform", error));
}

// Listen for MAIN-world network payloads & SPA route changes.
window.addEventListener("message", (event: MessageEvent<unknown>) => {
  if (event.source !== window || event.origin !== window.location.origin) return;
  if (!isRecord(event.data) || event.data.source !== MAIN_HOOK_SOURCE) return;

  if (isHookRouteChangedPayload(event.data)) {
    handleRouteChanged(event.data);
    return;
  }

  if (isHookNetworkPayload(event.data)) {
    handleNetworkPayload(event.data);
  }
});

/** Receives extraction, single-image capture, & tab-sync requests from popup/background. */
chrome.runtime.onMessage.addListener((
  request: ExtensionRequest,
  _sender,
  sendResponse: (response: ExtensionResponse | CaptureSingleImageResponse) => void
) => {
  if (request.type === "CONVOSYNC_TAB_URL_UPDATED") {
    if (request.url !== lastKnownUrl) {
      invalidateCacheOnNavigation(lastKnownUrl, request.url);
      lastKnownUrl = request.url;
      clearPendingDomCaptures();
    }
    return false;
  }

  if (request.type === "CONVOSYNC_CAPTURE_SINGLE_IMAGE") {
    void captureSingleImageFromDom(request.srcUrl, request.convoId, createStageCallbacks())
      .then((image) => sendResponse({ ok: true, image }))
      .catch((error: unknown) => {
        console.warn("[ConvoSync] Single-image capture failed", error);
        sendResponse({
          ok: false,
          error: error instanceof Error ? error.message : "Unable to capture the selected image."
        });
      });
    return true;
  }

  if (request.type !== "CONVOSYNC_EXTRACT_ACTIVE_CONVERSATION") return false;

  const platform = detectPlatform(window.location.href);
  if (!platform) {
    sendResponse({ ok: false, error: "ConvoSync does not support this page yet." });
    return false;
  }

  const includeImages = request.includeImages ?? true;
  void extractThreeTierAndStage(platform, includeImages)
    .then((conversation) => sendResponse({ ok: true, conversation }))
    .catch((error: unknown) => {
      clearPendingDomCaptures();
      console.warn("[ConvoSync] Conversation extraction failed", error);
      sendResponse({
        ok: false,
        error: error instanceof Error ? error.message : "Unable to extract this conversation."
      });
    });

  return true;
});

function handleRouteChanged(payload: HookRouteChangedPayload): void {
  if (payload.url !== lastKnownUrl) {
    invalidateCacheOnNavigation(lastKnownUrl, payload.url);
    lastKnownUrl = payload.url;
    clearPendingDomCaptures();
  }
  void chrome.runtime.sendMessage({
    type: "CONVOSYNC_ROUTE_CHANGED",
    platform: payload.platform,
    url: payload.url,
    conversationId: payload.conversationId
  }).catch(() => {});
}

function handleNetworkPayload(payload: HookNetworkPayload): void {
  let parsedPageUrl: URL;
  try {
    parsedPageUrl = new URL(payload.pageUrl);
  } catch {
    return;
  }
  if (parsedPageUrl.origin !== window.location.origin) return;

  if (payload.authHeader && payload.platform === "chatgpt") {
    capturedChatGptAuthHeader = payload.authHeader;
  }
  if (payload.orgId && payload.platform === "claude") {
    capturedClaudeOrgId = payload.orgId;
  }

  const activeConvId =
    payload.conversationId ?? extractConversationIdFromUrl(payload.platform, parsedPageUrl.pathname);
  const existing = resolveCachedConversation(payload.platform, activeConvId);

  let parsed: ParsedConversation | null = null;

  if (payload.platform === "chatgpt") {
    if (payload.kind === "history_json") {
      const json = safeJsonParse(payload.rawBody);
      if (json !== null) parsed = parseChatGptNetworkPayload(json, payload.pageUrl);
    } else if (payload.kind === "sse_stream") {
      parsed = parseChatGptSsePayload(payload.rawBody, existing, payload.pageUrl, payload.requestBody ?? undefined);
    }
  } else if (payload.platform === "claude") {
    if (payload.kind === "history_json") {
      const json = safeJsonParse(payload.rawBody);
      if (json !== null) parsed = parseClaudeNetworkPayload(json, payload.pageUrl, payload.orgId ?? capturedClaudeOrgId);
    } else if (payload.kind === "sse_stream") {
      parsed = parseClaudeSsePayload(
        payload.rawBody,
        existing,
        payload.pageUrl,
        activeConvId,
        payload.requestBody ?? undefined
      );
    }
  }

  if (!parsed || parsed.messages.length === 0) return;

  storeInCache(payload.platform, parsed, activeConvId);
  void chrome.runtime.sendMessage({
    type: "CONVOSYNC_CACHE_UPDATED",
    conversation: parsed
  }).catch(() => {});
}

/**
 * 3-Tier self-healing extraction pipeline:
 * 1. Tier 1: Read cached network-intercepted conversation for the active route.
 * 2. Tier 2: Cold-start direct authenticated API fetch if cache is empty (already-open tab).
 * 3. Tier 3: Multi-schema DOM fallback if network tiers yield zero messages.
 */
async function extractThreeTierAndStage(
  platform: SupportedPlatform,
  includeImages: boolean = true
): Promise<ParsedConversation> {
  const urlConvId = extractConversationIdFromUrl(platform, window.location.pathname);

  // Never trust cached state blindly: compare against live DOM turns and re-hydrate Tier 2 API
  // so continuing an active conversation always captures newly sent/received turns.
  const cached: ParsedConversation | null = resolveCachedConversation(platform, urlConvId);

  const [domSnapshot, apiConversation] = await Promise.all([
    extractConversation(platform).catch(() => null),
    urlConvId && (platform === "chatgpt" || platform === "claude")
      ? hydrateConversationFromApi(platform, urlConvId)
      : Promise.resolve(null)
  ]);

  let conversation = pickFreshestConversation(platform, cached, apiConversation, domSnapshot);

  if (conversation && conversation.messages.length > 0) {
    storeInCache(platform, conversation, urlConvId);
    conversation = await harvestAttachmentsForPlatform(conversation, platform, includeImages);
  } else {
    const domBase = await extractConversation(platform);
    if (domBase.messages.length > 0) {
      storeInCache(platform, domBase, urlConvId);
      conversation = await harvestAttachmentsForPlatform(domBase, platform, includeImages);
    } else {
      conversation = domBase;
    }
  }

  // Stage 1 -> Stage 2 asset normalization & IndexedDB staging
  const stagedConversation = await captureAndStageConversationAssets(
    conversation,
    createStageCallbacks(),
    { includeImages }
  );

  if (stagedConversation.messages.length > 0) {
    storeInCache(platform, stagedConversation, urlConvId);
    void chrome.runtime.sendMessage({
      type: "CONVOSYNC_CACHE_UPDATED",
      conversation: stagedConversation
    }).catch(() => {});
  }

  return stagedConversation;
}

async function harvestAttachmentsForPlatform(
  conversation: ParsedConversation,
  platform: SupportedPlatform,
  includeImages: boolean
): Promise<ParsedConversation> {
  if (platform === "chatgpt") {
    return includeImages ? harvestChatGptTurnImages(conversation, document) : conversation;
  }
  return enrichWithDomAttachments(conversation, includeImages);
}

function createStageCallbacks() {
  return {
    fetchRemoteAsset: (url: string, expectedMimePrefix?: string) =>
      sendRuntimeMessage<FetchRemoteAssetResponse>({
        type: "CONVOSYNC_FETCH_REMOTE_ASSET",
        url,
        ...(expectedMimePrefix ? { expectedMimePrefix } : {})
      }),
    stageAsset: (asset: StageAssetPayload) =>
      sendRuntimeMessage<StageAssetResponse>({
        type: "CONVOSYNC_STAGE_ASSET",
        asset
      })
  };
}

/**
 * Wraps `chrome.runtime.sendMessage` with a callback inside a content-script `Promise` so
 * Firefox never exposes cross-compartment `Promise` `.constructor` Xray wrappers to `await`.
 */
function sendRuntimeMessage<TResponse>(message: ExtensionRequest): Promise<TResponse> {
  return new Promise<TResponse>((resolve, reject) => {
    try {
      chrome.runtime.sendMessage(message, (response: TResponse) => {
        const lastErr = chrome.runtime.lastError;
        if (lastErr) {
          reject(new Error(lastErr.message || "Extension runtime messaging failed."));
          return;
        }
        if (response === undefined) {
          reject(new Error("Background script returned an empty response."));
          return;
        }
        resolve(response);
      });
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

/** Tier 2 cold-start recovery for already-open ChatGPT or Claude tabs before any new fetch occurred. */
async function hydrateConversationFromApi(
  platform: SupportedPlatform,
  conversationId: string
): Promise<ParsedConversation | null> {
  try {
    if (platform === "chatgpt") {
      const token = await resolveChatGptAccessToken();
      const headers: Record<string, string> = {};
      if (token) {
        headers.Authorization = token.startsWith("Bearer ") ? token : `Bearer ${token}`;
      }
      let res = await fetch(`/backend-api/conversation/${encodeURIComponent(conversationId)}`, {
        method: "GET",
        credentials: "include",
        cache: "no-store",
        headers
      });
      if (res.status === 401 && capturedChatGptAuthHeader) {
        capturedChatGptAuthHeader = null;
        const refreshed = await resolveChatGptAccessToken();
        if (refreshed) {
          res = await fetch(`/backend-api/conversation/${encodeURIComponent(conversationId)}`, {
            method: "GET",
            credentials: "include",
            cache: "no-store",
            headers: { Authorization: refreshed.startsWith("Bearer ") ? refreshed : `Bearer ${refreshed}` }
          });
        }
      }
      if (!res.ok) return null;
      const json: unknown = await res.json();
      return parseChatGptNetworkPayload(json, window.location.href);
    }

    if (platform === "claude") {
      const orgId = await resolveClaudeOrgId();
      if (!orgId) return null;
      const res = await fetch(
        `/api/organizations/${encodeURIComponent(orgId)}/chat_conversations/${encodeURIComponent(conversationId)}?tree=True&rendering_mode=messages&render_all_tools=true`,
        {
          method: "GET",
          credentials: "include",
          cache: "no-store"
        }
      );
      if (!res.ok) return null;
      const json: unknown = await res.json();
      return parseClaudeNetworkPayload(json, window.location.href, orgId);
    }
  } catch (error) {
    console.debug("[ConvoSync] Tier 2 cold-start API hydration fell back to DOM", { platform, error });
  }
  return null;
}

async function resolveChatGptAccessToken(): Promise<string | null> {
  if (capturedChatGptAuthHeader) return capturedChatGptAuthHeader;
  try {
    const res = await fetch("/api/auth/session", { method: "GET", credentials: "include" });
    if (!res.ok) return null;
    const json: unknown = await res.json();
    if (!isRecord(json)) return null;
    const token = asString(json.accessToken);
    if (token) {
      capturedChatGptAuthHeader = `Bearer ${token}`;
      return capturedChatGptAuthHeader;
    }
  } catch {
    return null;
  }
  return null;
}

async function resolveClaudeOrgId(): Promise<string | null> {
  if (capturedClaudeOrgId) return capturedClaudeOrgId;

  const cookieMatch = document.cookie.match(/(?:^|;\s*)lastActiveOrg=([^;]+)/);
  if (cookieMatch?.[1]) {
    capturedClaudeOrgId = decodeURIComponent(cookieMatch[1]);
    return capturedClaudeOrgId;
  }

  try {
    const res = await fetch("/api/organizations", { method: "GET", credentials: "include" });
    if (!res.ok) return null;
    const json: unknown = await res.json();
    const orgs = asArray(json).filter(isRecord);
    const uuid = asString(orgs[0]?.uuid);
    if (uuid) {
      capturedClaudeOrgId = uuid;
      return uuid;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Merges rendered DOM-only assets (`<canvas>`, inline `<svg>`, rendered `<img>` URLs for
 * `file-service://` / `sediment://` pointers) into network-parsed conversations.
 */
function enrichWithDomAttachments(
  conversation: ParsedConversation,
  includeImages: boolean = true
): ParsedConversation {
  const mainRoot = document.querySelector<HTMLElement>("main") ?? document.body;
  if (!mainRoot) return conversation;

  const rawDomAttachments = extractAttachmentsFromElement(mainRoot, window.location.href, 0);
  const domAttachments = includeImages
    ? rawDomAttachments
    : rawDomAttachments.filter((att) => !isImageAttachment(att));
  if (domAttachments.length === 0) return conversation;

  const lastMessageIdx = conversation.messages.length - 1;
  const updatedMessages = conversation.messages.map((message, index) => {
    const updatedAttachments = message.attachments.map((att) => {
      if (includeImages && (att.url.startsWith("file-service://") || att.url.startsWith("sediment://"))) {
        const matchedImg = domAttachments.find(
          (domAtt) => domAtt.type === "image" && domAtt.url.startsWith("http")
        );
        if (matchedImg) {
          return { ...att, url: matchedImg.url, captureId: matchedImg.captureId, source: "direct-link" as const };
        }
      }
      return att;
    });
    return { ...message, attachments: updatedAttachments, turnIndex: index } as typeof message;
  });

  if (includeImages) {
    // Attach any DOM-only canvases / SVGs not already covered by network metadata.
    const existingKeys = new Set(
      updatedMessages.flatMap((m) => m.attachments.map((a) => `${a.filename.toLowerCase()}::${a.url}`))
    );
    const extraDom: Attachment[] = domAttachments.filter(
      (att) =>
        (att.captureKind === "canvas" || att.captureKind === "svg") &&
        !existingKeys.has(`${att.filename.toLowerCase()}::${att.url}`)
    );

    if (extraDom.length > 0 && lastMessageIdx >= 0) {
      const tail = updatedMessages[lastMessageIdx];
      updatedMessages[lastMessageIdx] = {
        ...tail,
        attachments: [...tail.attachments, ...extraDom.map((att) => ({ ...att, turnIndex: lastMessageIdx }))]
      };
    }
  }

  return { ...conversation, messages: updatedMessages };
}

function visibleTurns(conversation: ParsedConversation | null): ParsedConversation["messages"] {
  return (conversation?.messages ?? []).filter((m) => m.role === "user" || m.role === "assistant");
}

function normalizeSnippet(text: string | undefined): string {
  return (text ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .slice(0, 60);
}

function snippetsCompatible(a: string, b: string): boolean {
  if (!a || !b) return true;
  return a === b || a.includes(b) || b.includes(a);
}

function hasLatestUserTurn(
  candidate: ParsedConversation["messages"],
  domMessages: ParsedConversation["messages"]
): boolean {
  const domUsers = domMessages.filter((m) => m.role === "user");
  const candidateUsers = candidate.filter((m) => m.role === "user");
  const lastDomUser = domUsers[domUsers.length - 1];
  if (!lastDomUser) return true;
  if (candidateUsers.length < domUsers.length) return false;
  const lastCandidateUser = candidateUsers[candidateUsers.length - 1];
  if (!lastCandidateUser) return false;
  return snippetsCompatible(normalizeSnippet(lastCandidateUser.content), normalizeSnippet(lastDomUser.content));
}

function pickFreshestConversation(
  _platform: SupportedPlatform,
  cached: ParsedConversation | null,
  apiConversation: ParsedConversation | null,
  domSnapshot: ParsedConversation | null
): ParsedConversation | null {
  const domVis = visibleTurns(domSnapshot);
  const apiVis = visibleTurns(apiConversation);
  const cachedVis = visibleTurns(cached);

  const domTail = normalizeSnippet(domVis[domVis.length - 1]?.content);
  const apiTail = normalizeSnippet(apiVis[apiVis.length - 1]?.content);
  const cachedTail = normalizeSnippet(cachedVis[cachedVis.length - 1]?.content);

  if (apiConversation && apiVis.length > 0) {
    const cachedFresherThanApi =
      cached !== null &&
      cachedVis.length > apiVis.length &&
      (domVis.length === 0 || (hasLatestUserTurn(cachedVis, domVis) && snippetsCompatible(cachedTail, domTail)));
    if (cachedFresherThanApi) {
      return cached;
    }

    const apiMatchesLatestDom =
      domVis.length === 0 ||
      (apiVis.length >= domVis.length &&
        hasLatestUserTurn(apiVis, domVis) &&
        snippetsCompatible(apiTail, domTail));

    if (!apiMatchesLatestDom && domSnapshot) {
      if (
        cached &&
        cachedVis.length >= domVis.length &&
        hasLatestUserTurn(cachedVis, domVis) &&
        snippetsCompatible(cachedTail, domTail)
      ) {
        return cached;
      }
      return domSnapshot;
    }

    return apiConversation;
  }

  if (domSnapshot && domVis.length > 0) {
    if (
      cached &&
      cachedVis.length > domVis.length &&
      hasLatestUserTurn(cachedVis, domVis) &&
      snippetsCompatible(cachedTail, domTail)
    ) {
      return cached;
    }
    return domSnapshot;
  }

  return cached ?? domSnapshot;
}

function invalidateCacheOnNavigation(previousUrl: string, nextUrl: string): void {
  const prevPlatform = detectPlatform(previousUrl);
  const nextPlatform = detectPlatform(nextUrl);
  try {
    const prevPath = new URL(previousUrl).pathname;
    const nextPath = new URL(nextUrl).pathname;
    const prevId = prevPlatform ? extractConversationIdFromUrl(prevPlatform, prevPath) : null;
    const nextId = nextPlatform ? extractConversationIdFromUrl(nextPlatform, nextPath) : null;

    // When a brand-new chat transitions from `/` or `/app` to `/c/<id>` or `/app/<id>`,
    // migrate any in-flight cached conversation rather than wiping it.
    if (prevPlatform && prevPlatform === nextPlatform && prevId === null && nextId !== null) {
      const prior = lastCacheKey ? conversationCache.get(lastCacheKey) : null;
      if (prior) {
        const migratedKey = cacheKey(nextPlatform, nextId);
        conversationCache.set(migratedKey, prior);
        lastCacheKey = migratedKey;
      }
      return;
    }

    if (prevPlatform && prevId) {
      conversationCache.delete(cacheKey(prevPlatform, prevId));
    }
    if (prevId !== nextId || prevPlatform !== nextPlatform) {
      conversationCache.clear();
      lastCacheKey = null;
    }
  } catch {
    conversationCache.clear();
    lastCacheKey = null;
  }
}

function resolveCachedConversation(
  platform: TargetPlatform,
  convId: string | null
): ParsedConversation | null {
  if (convId) {
    const direct = conversationCache.get(cacheKey(platform, convId));
    if (direct) return direct;
  }
  if (lastCacheKey && lastCacheKey.startsWith(`${platform}:`)) {
    const fallback = conversationCache.get(lastCacheKey) ?? null;
    if (fallback) {
      const rawId = asString(fallback.metadata.rawConversationId);
      if (!convId || !rawId || rawId === convId) {
        return fallback;
      }
    }
  }
  return null;
}

function storeInCache(
  platform: TargetPlatform,
  conversation: ParsedConversation,
  urlConvId: string | null
): void {
  const rawId = asString(conversation.metadata.rawConversationId);
  if (rawId) {
    const key = cacheKey(platform, rawId);
    conversationCache.set(key, conversation);
    lastCacheKey = key;
  }
  if (urlConvId) {
    const key = cacheKey(platform, urlConvId);
    conversationCache.set(key, conversation);
    lastCacheKey = key;
  }
  const convKey = cacheKey(platform, conversation.id);
  conversationCache.set(convKey, conversation);
  if (!rawId && !urlConvId) {
    lastCacheKey = convKey;
  }
}

function cacheKey(platform: string, id: string): string {
  return `${platform}:${id}`;
}

function safeJsonParse(raw: string): unknown | null {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function isHookRouteChangedPayload(data: Record<string, unknown>): data is Record<string, unknown> & HookRouteChangedPayload {
  return (
    data.type === "CONVOSYNC_ROUTE_CHANGED" &&
    typeof data.url === "string" &&
    (data.platform === "chatgpt" || data.platform === "claude")
  );
}

function isHookNetworkPayload(data: Record<string, unknown>): data is Record<string, unknown> & HookNetworkPayload {
  return (
    data.type === "CONVOSYNC_NETWORK_PAYLOAD" &&
    typeof data.rawBody === "string" &&
    typeof data.pageUrl === "string" &&
    (data.platform === "chatgpt" || data.platform === "claude")
  );
}
