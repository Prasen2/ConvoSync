(() => {
  interface ConvoSyncHookWindow extends Window {
    __CONVOSYNC_NETWORK_HOOK_INSTALLED__?: boolean;
  }

  type HookPlatform = "chatgpt" | "claude";

  interface XhrMetadata {
    method: string;
    url: string;
  }

  interface EndpointMatch {
    platform: HookPlatform;
    kind: "history_json" | "sse_stream";
    conversationId?: string;
    orgId?: string;
  }

  const hookWindow = window as ConvoSyncHookWindow;
  if (hookWindow.__CONVOSYNC_NETWORK_HOOK_INSTALLED__) return;
  hookWindow.__CONVOSYNC_NETWORK_HOOK_INSTALLED__ = true;

  const MESSAGE_SOURCE = "convosync-network-hook";

  function detectPlatformFromHost(hostname: string): HookPlatform | null {
    if (hostname === "chatgpt.com" || hostname === "chat.openai.com") return "chatgpt";
    if (hostname === "claude.ai" || hostname.endsWith(".claude.ai")) return "claude";
    return null;
  }

  function extractConversationIdFromPath(platform: HookPlatform, pathname: string): string | null {
    if (platform === "chatgpt") {
      const match = pathname.match(/\/(?:c|share)\/([a-zA-Z0-9-]+)/);
      return match?.[1] ?? null;
    }
    const match = pathname.match(/\/(?:chat|share)\/([a-zA-Z0-9-]+)/);
    return match?.[1] ?? null;
  }

  function matchEndpoint(platform: HookPlatform, rawUrl: string, method: string): EndpointMatch | null {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl, window.location.href);
    } catch {
      return null;
    }

    const upperMethod = method.toUpperCase();
    const path = parsed.pathname;

    if (platform === "chatgpt") {
      const historyMatch = path.match(/^\/backend-api\/conversation\/([a-zA-Z0-9-]+)$/);
      if (upperMethod === "GET" && historyMatch?.[1]) {
        return { platform: "chatgpt", kind: "history_json", conversationId: historyMatch[1] };
      }
      if (upperMethod === "POST" && (path === "/backend-api/conversation" || path === "/backend-api/f/conversation")) {
        return { platform: "chatgpt", kind: "sse_stream" };
      }
      const shareMatch = path.match(/^\/backend-api\/share\/([a-zA-Z0-9-]+)$/);
      if (upperMethod === "GET" && shareMatch?.[1]) {
        return { platform: "chatgpt", kind: "history_json", conversationId: shareMatch[1] };
      }
      return null;
    }

    if (platform === "claude") {
      const historyMatch = path.match(/^\/api\/organizations\/([^/]+)\/chat_conversations\/([a-zA-Z0-9-]+)$/);
      if (upperMethod === "GET" && historyMatch?.[1] && historyMatch?.[2]) {
        return {
          platform: "claude",
          kind: "history_json",
          orgId: historyMatch[1],
          conversationId: historyMatch[2]
        };
      }
      const completionMatch = path.match(/^\/api\/organizations\/([^/]+)\/chat_conversations\/([a-zA-Z0-9-]+)\/completion$/);
      if (upperMethod === "POST" && completionMatch?.[1] && completionMatch?.[2]) {
        return {
          platform: "claude",
          kind: "sse_stream",
          orgId: completionMatch[1],
          conversationId: completionMatch[2]
        };
      }
      if (upperMethod === "POST" && path.endsWith("/completion")) {
        return { platform: "claude", kind: "sse_stream" };
      }
      return null;
    }

    return null;
  }

  const detected = detectPlatformFromHost(window.location.hostname);
  if (!detected) return;
  const activePlatform: HookPlatform = detected;

  let lastNotifiedUrl = window.location.href;
  let capturedAuthHeader: string | null = null;

  function postRouteChanged(force: boolean = false): void {
    const currentUrl = window.location.href;
    if (!force && currentUrl === lastNotifiedUrl) return;
    lastNotifiedUrl = currentUrl;
    const platform: HookPlatform = detectPlatformFromHost(window.location.hostname) ?? activePlatform;
    const conversationId = extractConversationIdFromPath(platform, window.location.pathname);

    window.postMessage(
      {
        source: MESSAGE_SOURCE,
        type: "CONVOSYNC_ROUTE_CHANGED",
        url: currentUrl,
        platform,
        conversationId
      },
      window.location.origin
    );
  }

  function postNetworkPayload(params: {
    match: EndpointMatch;
    url: string;
    rawBody: string;
    requestBody?: string;
    authHeader?: string | null;
  }): void {
    window.postMessage(
      {
        source: MESSAGE_SOURCE,
        type: "CONVOSYNC_NETWORK_PAYLOAD",
        platform: params.match.platform,
        kind: params.match.kind,
        url: params.url,
        pageUrl: window.location.href,
        conversationId:
          params.match.conversationId ?? extractConversationIdFromPath(params.match.platform, window.location.pathname),
        orgId: params.match.orgId ?? null,
        rawBody: params.rawBody,
        requestBody: params.requestBody ?? null,
        authHeader: params.authHeader ?? capturedAuthHeader
      },
      window.location.origin
    );
  }

  function extractAuthHeader(input: RequestInfo | URL, init?: RequestInit): string | null {
    const checkHeaders = (headers: HeadersInit | undefined): string | null => {
      if (!headers) return null;
      if (headers instanceof Headers) return headers.get("authorization") ?? headers.get("Authorization");
      if (Array.isArray(headers)) {
        const found = headers.find(([key]) => key.toLowerCase() === "authorization");
        return found?.[1] ?? null;
      }
      for (const [key, value] of Object.entries(headers)) {
        if (key.toLowerCase() === "authorization") return value;
      }
      return null;
    };

    const fromInit = checkHeaders(init?.headers);
    if (fromInit) return fromInit;
    if (typeof Request !== "undefined" && input instanceof Request) {
      return input.headers.get("authorization") ?? input.headers.get("Authorization");
    }
    return null;
  }

  function extractRequestBodyText(body: BodyInit | null | undefined): string | undefined {
    if (typeof body === "string") return body;
    if (body instanceof URLSearchParams) return body.toString();
    return undefined;
  }

  function cloneRequestBodyPromise(input: RequestInfo | URL, init?: RequestInit): Promise<string | undefined> {
    const fromInit = extractRequestBodyText(init?.body);
    if (fromInit !== undefined) return Promise.resolve(fromInit);
    if (typeof Request !== "undefined" && input instanceof Request && input.body) {
      try {
        const clonedReq = input.clone();
        return clonedReq.text().then((text) => text || undefined).catch(() => undefined);
      } catch {
        return Promise.resolve(undefined);
      }
    }
    return Promise.resolve(undefined);
  }

  async function readResponseClone(
    match: EndpointMatch,
    resolvedUrl: string,
    requestBodyPromise: Promise<string | undefined>,
    cloned: Response
  ): Promise<void> {
    try {
      const requestBody = await requestBodyPromise;
      const contentType = (cloned.headers.get("content-type") ?? "").toLowerCase();
      const isStreaming =
        match.kind === "sse_stream" ||
        contentType.includes("text/event-stream");

      if (isStreaming) {
        const reader = cloned.body?.getReader();
        if (!reader) {
          const text = await cloned.text();
          if (text.trim().length > 0) {
            postNetworkPayload({ match, url: resolvedUrl, rawBody: text, requestBody });
          }
          return;
        }
        const decoder = new TextDecoder();
        let accumulated = "";
        let lastEmitAt = 0;
        let lastEmittedLen = 0;
        const STREAM_EMIT_INTERVAL_MS = 450;

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            accumulated += decoder.decode(value, { stream: true });
            const now = Date.now();
            if (
              accumulated.length > lastEmittedLen &&
              now - lastEmitAt >= STREAM_EMIT_INTERVAL_MS &&
              accumulated.trim().length > 0
            ) {
              lastEmitAt = now;
              lastEmittedLen = accumulated.length;
              postNetworkPayload({ match, url: resolvedUrl, rawBody: accumulated, requestBody });
            }
          }
        }
        accumulated += decoder.decode();
        if (accumulated.trim().length > 0) {
          postNetworkPayload({ match, url: resolvedUrl, rawBody: accumulated, requestBody });
        }
        return;
      }

      const text = await cloned.text();
      if (text.trim().length > 0) {
        postNetworkPayload({ match, url: resolvedUrl, rawBody: text, requestBody });
      }
    } catch {
      // Never propagate background inspection errors into page execution.
    }
  }

  // 1. Wrap history navigation APIs for immediate SPA route change detection.
  type HistoryStateMethod = (data: unknown, unused: string, url?: string | URL | null) => void;
  const originalPushState: HistoryStateMethod = history.pushState.bind(history);
  const originalReplaceState: HistoryStateMethod = history.replaceState.bind(history);

  history.pushState = function (data: unknown, unused: string, url?: string | URL | null): void {
    originalPushState(data, unused, url);
    postRouteChanged();
  };

  history.replaceState = function (data: unknown, unused: string, url?: string | URL | null): void {
    originalReplaceState(data, unused, url);
    postRouteChanged();
  };

  window.addEventListener("popstate", () => postRouteChanged());
  window.addEventListener("hashchange", () => postRouteChanged());

  // 2. Non-destructively wrap `window.fetch`, cloning matching responses synchronously before return.
  const originalFetch = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? (typeof Request !== "undefined" && input instanceof Request ? input.method : "GET");

    if (activePlatform === "chatgpt" && rawUrl.includes("/backend-api/")) {
      const auth = extractAuthHeader(input, init);
      if (auth) capturedAuthHeader = auth;
    }

    const match = matchEndpoint(activePlatform, rawUrl, method);
    const requestBodyPromise = match ? cloneRequestBodyPromise(input, init) : Promise.resolve(undefined);

    const response = await originalFetch(input, init);

    if (match && response.ok) {
      try {
        const resolvedUrl = new URL(rawUrl, window.location.href).href;
        const cloned = response.clone();
        void readResponseClone(match, resolvedUrl, requestBodyPromise, cloned);
      } catch {
        // Ignore clone failures on opaque or already-locked responses.
      }
    }

    return response;
  };

  // 3. Non-destructively wrap `XMLHttpRequest.prototype.open` and `send`.
  const xhrMetaMap = new WeakMap<XMLHttpRequest, XhrMetadata>();
  const originalXhrOpen = XMLHttpRequest.prototype.open;
  const originalXhrSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function (
    this: XMLHttpRequest,
    method: string,
    url: string | URL,
    asyncFlag?: boolean,
    username?: string | null,
    password?: string | null
  ): void {
    const resolvedUrl = typeof url === "string" ? url : url.href;
    xhrMetaMap.set(this, { method, url: resolvedUrl });
    if (asyncFlag === undefined) {
      originalXhrOpen.call(this, method, url, true);
    } else {
      originalXhrOpen.call(this, method, url, asyncFlag, username ?? null, password ?? null);
    }
  };

  XMLHttpRequest.prototype.send = function (
    this: XMLHttpRequest,
    body?: Document | XMLHttpRequestBodyInit | null
  ): void {
    const meta = xhrMetaMap.get(this);
    const match = meta ? matchEndpoint(activePlatform, meta.url, meta.method) : null;
    const requestBody =
      match && (typeof body === "string" || body instanceof URLSearchParams)
        ? body.toString()
        : undefined;

    if (match && meta) {
      this.addEventListener("load", () => {
        try {
          if (this.status < 200 || this.status >= 300) return;
          let rawBody = "";
          if (this.responseType === "" || this.responseType === "text") {
            rawBody = this.responseText;
          } else if (this.responseType === "json" && this.response !== null && this.response !== undefined) {
            rawBody = JSON.stringify(this.response);
          }
          if (!rawBody) return;
          const resolvedUrl = new URL(meta.url, window.location.href).href;
          postNetworkPayload({ match, url: resolvedUrl, rawBody, requestBody });
        } catch {
          // Ignore passive XHR read errors.
        }
      });
    }

    originalXhrSend.call(this, body ?? null);
  };
})();
