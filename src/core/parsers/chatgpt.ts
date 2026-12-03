import type { Attachment, CodeBlock, Message, MessageRole, ParsedConversation } from "../models";
import { extractAttachmentsFromElement, harvestLiveDomImagesFromTurn } from "../attachments";
import { asArray, asNumber, asString, extractCodeBlocksFromMarkdown, inferAttachmentType, isRecord, stableIdHash } from "./network-utils";

// Tier 3 DOM selectors: supports both 2026 Dil/PUIK ChatGPT DOM schema and legacy selectors.
const TURN_SELECTORS = [
  "[data-chatgpt-selection-message-id]",
  "article[data-testid^='conversation-turn']",
  "[data-testid^='conversation-turn']",
  "[data-message-author-role]",
  "[data-response-body]",
  "[data-markdown-text-style='assistant-message']"
];

const CONTENT_SELECTORS = [
  "[data-response-body]",
  "[data-markdown-text-style='assistant-message']",
  "[data-message-author-role] .markdown",
  "[data-message-author-role] [class*='markdown']",
  ".markdown",
  "[class*='prose']"
];

/** Returns whether the current page is a ChatGPT page ConvoSync supports. */
export function isChatGptPage(location: Location = window.location): boolean {
  return location.hostname === "chatgpt.com" || location.hostname === "chat.openai.com";
}

/**
 * Tier 1/2: Parses ChatGPT `/backend-api/conversation/<uuid>` JSON by walking `mapping`
 * backward from `current_node` via `parent` pointers to reconstruct the active branch.
 */
export function parseChatGptNetworkPayload(
  rawJson: unknown,
  sourceUrl: string = "https://chatgpt.com/"
): ParsedConversation | null {
  if (!isRecord(rawJson)) return null;
  const mapping = rawJson.mapping;
  if (!isRecord(mapping)) return null;

  const conversationId =
    asString(rawJson.conversation_id) ??
    asString(rawJson.id) ??
    extractChatGptIdFromUrl(sourceUrl) ??
    stableIdHash(sourceUrl);
  const title = asString(rawJson.title)?.trim() || "Untitled ChatGPT conversation";

  const orderedNodes = collectActiveBranchNodes(mapping, asString(rawJson.current_node));
  const messages: Message[] = [];

  for (let index = 0; index < orderedNodes.length; index += 1) {
    const node = orderedNodes[index];
    const message = parseChatGptNetworkMessage(node, index);
    if (message) messages.push(message);
  }

  if (messages.length === 0) return null;

  return {
    id: `chatgpt-${conversationId}`,
    title,
    sourceUrl,
    platform: "chatgpt",
    extractedAt: new Date().toISOString(),
    messages,
    metadata: {
      parser: "chatgpt-network-v1",
      rawConversationId: conversationId,
      isSharedLink: sourceUrl.includes("/share/")
    }
  };
}

/**
 * Tier 1: Parses ChatGPT SSE stream chunks (`POST /backend-api/conversation`) and merges
 * the completed assistant turn (and optional user prompt from requestBody) into the active cache.
 */
export function parseChatGptSsePayload(
  sseText: string,
  existing: ParsedConversation | null,
  sourceUrl: string = "https://chatgpt.com/",
  requestBody?: string
): ParsedConversation | null {
  let conversationId = existing?.metadata.rawConversationId
    ? String(existing.metadata.rawConversationId)
    : extractChatGptIdFromUrl(sourceUrl);
  let title = existing?.title ?? "Untitled ChatGPT conversation";

  const latestMessages = new Map<string, Record<string, unknown>>();
  let deltaText = "";
  let deltaMessageId: string | null = null;
  let lastDeltaPath = "";

  const applyDeltaOp = (op: string | null, path: string | null, val: unknown): void => {
    const resolvedPath = path ?? lastDeltaPath;
    if (path !== null) lastDeltaPath = path;
    if (typeof val !== "string") return;
    if (op && op !== "append" && op !== "replace" && op !== "add") return;
    if (resolvedPath && !resolvedPath.includes("/content/parts/") && resolvedPath !== "/message/content/text") {
      return;
    }
    if (op === "replace" && resolvedPath.includes("/content/parts/")) {
      deltaText = val;
    } else {
      deltaText += val;
    }
  };

  for (const rawLine of sseText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;

    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      continue;
    }
    if (!isRecord(parsed)) continue;

    const cid = asString(parsed.conversation_id) ?? (isRecord(parsed.v) ? asString(parsed.v.conversation_id) : null);
    if (cid) conversationId = cid;

    const msgTitle = asString(parsed.title) ?? (isRecord(parsed.v) ? asString(parsed.v.title) : null);
    if (msgTitle?.trim()) title = msgTitle.trim();

    if (isRecord(parsed.message)) {
      const msgId = asString(parsed.message.id);
      if (msgId) {
        const author = isRecord(parsed.message.author) ? asString(parsed.message.author.role) : null;
        if (author === "assistant") deltaMessageId = msgId;
        latestMessages.set(msgId, parsed.message);
      }
    }

    // Newer ChatGPT delta-encoding format (`o: "add"`, `o: "append"`, `o: "patch"`, or shorthand `{ v: "token" }`).
    const op = asString(parsed.o);
    const path = asString(parsed.p);
    if (typeof parsed.v === "string") {
      applyDeltaOp(op, path, parsed.v);
    } else if (Array.isArray(parsed.v)) {
      for (const patchOp of parsed.v) {
        if (!isRecord(patchOp)) continue;
        applyDeltaOp(asString(patchOp.o), asString(patchOp.p), patchOp.v);
      }
    } else if (isRecord(parsed.v) && isRecord(parsed.v.message)) {
      const msgId = asString(parsed.v.message.id);
      if (msgId) {
        const author = isRecord(parsed.v.message.author) ? asString(parsed.v.message.author.role) : null;
        if (!deltaMessageId || author === "assistant") {
          deltaMessageId = msgId;
        }
        latestMessages.set(msgId, parsed.v.message);
      }
    }
  }

  const resolvedId = conversationId ?? stableIdHash(sourceUrl);
  const baseMessages: Message[] = existing ? [...existing.messages] : [];

  // Recover user prompt from POST requestBody if not already present at the tail.
  const requestMessages = extractUserMessagesFromRequestBody(requestBody);
  const lastUserMessage = [...baseMessages].reverse().find((m) => m.role === "user");
  for (const reqMsg of requestMessages) {
    const alreadyById = baseMessages.some((m) => m.id === reqMsg.id);
    const matchesTail = lastUserMessage?.content === reqMsg.content && !baseMessages.some((m) => m.role === "assistant" && baseMessages.indexOf(m) > baseMessages.indexOf(lastUserMessage));
    if (!alreadyById && !matchesTail) {
      baseMessages.push(reqMsg);
    }
  }

  let updated = false;
  for (const rawMsg of latestMessages.values()) {
    const rawMsgId = asString(rawMsg.id);
    const isDeltaTarget = rawMsgId !== null && rawMsgId === deltaMessageId;
    let parsedMsg = parseChatGptRawMessageObject(rawMsg, baseMessages.length);
    if (!parsedMsg && isDeltaTarget && deltaText.trim()) {
      const author = isRecord(rawMsg.author) ? normalizeChatGptRole(asString(rawMsg.author.role)) : "assistant";
      const trimmedDelta = deltaText.trim();
      parsedMsg = {
        id: rawMsgId,
        role: author,
        content: trimmedDelta,
        codeBlocks: extractCodeBlocksFromMarkdown(trimmedDelta),
        attachments: [],
        metadata: { sourceIndex: baseMessages.length, fromSse: true }
      };
    }
    if (!parsedMsg) continue;
    if (isDeltaTarget && deltaText && !parsedMsg.content.includes(deltaText)) {
      parsedMsg.content = `${parsedMsg.content}${deltaText}`.trim();
      parsedMsg.codeBlocks = extractCodeBlocksFromMarkdown(parsedMsg.content);
    }
    const existingIdx = baseMessages.findIndex((m) => m.id === parsedMsg.id);
    if (existingIdx >= 0) {
      baseMessages[existingIdx] = parsedMsg;
    } else {
      baseMessages.push(parsedMsg);
    }
    updated = true;
  }

  if (!updated && deltaText.trim()) {
    const fallbackId = deltaMessageId ?? `chatgpt-sse-${stableIdHash(deltaText.slice(0, 64))}`;
    const trimmed = deltaText.trim();
    const msg: Message = {
      id: fallbackId,
      role: "assistant",
      content: trimmed,
      codeBlocks: extractCodeBlocksFromMarkdown(trimmed),
      attachments: [],
      metadata: { sourceIndex: baseMessages.length, fromSse: true }
    };
    const idx = baseMessages.findIndex((m) => m.id === fallbackId);
    if (idx >= 0) baseMessages[idx] = msg;
    else baseMessages.push(msg);
  }

  if (baseMessages.length === 0) return null;

  return {
    id: `chatgpt-${resolvedId}`,
    title,
    sourceUrl,
    platform: "chatgpt",
    extractedAt: new Date().toISOString(),
    messages: baseMessages,
    metadata: {
      parser: "chatgpt-sse-v1",
      rawConversationId: resolvedId,
      isSharedLink: sourceUrl.includes("/share/")
    }
  };
}

/**
 * Tier 3: DOM fallback supporting both ChatGPT 2026 Dil/PUIK selectors and legacy selectors.
 */
export function parseChatGptConversation(documentRoot: Document = document): ParsedConversation {
  if (!isChatGptPage(documentRoot.location)) {
    throw new Error("This tab is not a ChatGPT conversation.");
  }

  const turnElements = findTurnElements(documentRoot);
  if (turnElements.length === 0) {
    throw new Error("No conversation messages found. Wait for ChatGPT to finish loading and try again.");
  }

  const messages = turnElements
    .map((turn, index) => parseTurn(turn, index))
    .filter((message): message is Message => message !== null);

  if (messages.length === 0) {
    throw new Error("Conversation messages are still loading or have no readable content.");
  }

  const rawId = extractChatGptIdFromUrl(documentRoot.location.href);
  return {
    id: `chatgpt-${rawId ?? stableIdHash(documentRoot.location.pathname || "conversation")}`,
    title: extractTitle(documentRoot),
    sourceUrl: documentRoot.location.href,
    platform: "chatgpt",
    extractedAt: new Date().toISOString(),
    messages,
    metadata: {
      parser: "chatgpt-dom-v2",
      ...(rawId ? { rawConversationId: rawId } : {}),
      isSharedLink: documentRoot.location.pathname.startsWith("/share/")
    }
  };
}

/**
 * Hybrid Network + Live DOM Image Harvester:
 * Keeps network JSON message order, roles, and verbatim text/code while harvesting rendered
 * GenUI `<AsyncImage>`, `<AsyncImageGroup>`, `<canvas>`, and lazy-loaded `<img>` elements from
 * each message turn container in the live DOM.
 */
export async function harvestChatGptTurnImages(
  conversation: ParsedConversation,
  documentRoot: Document = document
): Promise<ParsedConversation> {
  const domTurns = findTurnElements(documentRoot);
  const baseUrl = documentRoot.location?.href ?? "https://chatgpt.com/";

  const updatedMessages = await Promise.all(
    conversation.messages.map(async (message, turnIndex) => {
      const turnEl = findLiveTurnElementForMessage(documentRoot, domTurns, message.id, turnIndex);
      if (!turnEl) return message;

      const domImages = await harvestLiveDomImagesFromTurn(turnEl, baseUrl, turnIndex);
      if (domImages.length === 0) return message;

      const mergedAttachments = mergeNetworkAndDomImages(message.attachments, domImages, turnIndex);
      return { ...message, attachments: mergedAttachments };
    })
  );

  return { ...conversation, messages: updatedMessages };
}

function findLiveTurnElementForMessage(
  documentRoot: Document,
  domTurns: HTMLElement[],
  messageId: string,
  turnIndex: number
): HTMLElement | null {
  if (messageId) {
    const escaped =
      typeof CSS !== "undefined" && typeof CSS.escape === "function"
        ? CSS.escape(messageId)
        : messageId.replace(/["\\]/g, "\\$&");
    const bySelectionAttr = documentRoot.querySelector<HTMLElement>(`[data-chatgpt-selection-message-id="${escaped}"]`);
    if (bySelectionAttr) return bySelectionAttr;

    const byMessageAttr = documentRoot.querySelector<HTMLElement>(`[data-message-id="${escaped}"]`);
    if (byMessageAttr) return byMessageAttr;

    const byId = documentRoot.getElementById(messageId);
    if (byId) return byId;
  }

  return domTurns[turnIndex] ?? null;
}

function mergeNetworkAndDomImages(
  networkAttachments: Attachment[],
  domImages: Attachment[],
  turnIndex: number
): Attachment[] {
  const merged: Attachment[] = [];
  const seenUrls = new Set<string>();
  const usedDomIndices = new Set<number>();

  // Keep network-level attachments (DALL-E pointers, uploaded files) and resolve opaque
  // `file-service://` / `sediment://` pointers when a matching live `<img>` was harvested.
  for (const att of networkAttachments) {
    const normalizedAtt: Attachment = {
      ...att,
      turnIndex: att.turnIndex ?? turnIndex,
      captureId: undefined,
      captureError: undefined
    };
    if (normalizedAtt.url.startsWith("file-service://") || normalizedAtt.url.startsWith("sediment://")) {
      const matchIndex = domImages.findIndex((domImg, idx) => !usedDomIndices.has(idx) && domImg.url.startsWith("http"));
      if (matchIndex >= 0) {
        const matched = domImages[matchIndex];
        usedDomIndices.add(matchIndex);
        const resolved: Attachment = {
          ...normalizedAtt,
          url: matched.url,
          captureId: matched.captureId,
          captureKind: matched.captureKind,
          source: "direct-link"
        };
        seenUrls.add(resolved.url);
        merged.push(resolved);
        continue;
      }
    }
    if (normalizedAtt.url) seenUrls.add(normalizedAtt.url);
    merged.push(normalizedAtt);
  }

  // Append newly discovered GenUI <AsyncImage> / <AsyncImageGroup> / <canvas> captures.
  domImages.forEach((domImg, idx) => {
    if (usedDomIndices.has(idx) || seenUrls.has(domImg.url)) return;
    seenUrls.add(domImg.url);
    merged.push({ ...domImg, turnIndex });
  });

  return merged;
}

function collectActiveBranchNodes(
  mapping: Record<string, unknown>,
  currentNodeId: string | null
): Record<string, unknown>[] {
  if (currentNodeId && isRecord(mapping[currentNodeId])) {
    const chain: Record<string, unknown>[] = [];
    const visited = new Set<string>();
    let cursor: string | null = currentNodeId;

    while (cursor && !visited.has(cursor)) {
      visited.add(cursor);
      const node = mapping[cursor];
      if (!isRecord(node)) break;
      chain.push(node);
      cursor = asString(node.parent);
    }

    return chain.reverse();
  }

  // Fallback if `current_node` is absent: sort nodes by `message.create_time`.
  return Object.values(mapping)
    .filter(isRecord)
    .sort((a, b) => {
      const timeA = isRecord(a.message) ? (asNumber(a.message.create_time) ?? 0) : 0;
      const timeB = isRecord(b.message) ? (asNumber(b.message.create_time) ?? 0) : 0;
      return timeA - timeB;
    });
}

function parseChatGptNetworkMessage(node: Record<string, unknown>, index: number): Message | null {
  if (!isRecord(node.message)) return null;
  return parseChatGptRawMessageObject(node.message, index);
}

function parseChatGptRawMessageObject(msg: Record<string, unknown>, index: number): Message | null {
  const metadata = isRecord(msg.metadata) ? msg.metadata : {};
  if (metadata.is_visually_hidden_from_conversation === true) return null;

  const author = isRecord(msg.author) ? msg.author : {};
  const role = normalizeChatGptRole(asString(author.role));

  const contentObj = isRecord(msg.content) ? msg.content : {};
  const contentType = asString(contentObj.content_type) ?? "text";
  const attachments: Attachment[] = [];
  const textChunks: string[] = [];

  for (const part of asArray(contentObj.parts)) {
    if (typeof part === "string") {
      if (part.trim()) textChunks.push(part);
      continue;
    }
    if (!isRecord(part)) continue;

    const partType = asString(part.content_type);
    if (partType === "image_asset_pointer") {
      const pointer = asString(part.asset_pointer) ?? "";
      const fileId = pointer.replace(/^(?:file-service|sediment):\/\//, "");
      if (fileId) {
        const filename = `chatgpt-image-${fileId.slice(-10)}.png`;
        const url = pointer.startsWith("file-service://")
          ? `https://chatgpt.com/backend-api/files/${encodeURIComponent(fileId)}/download`
          : pointer;
        attachments.push({
          type: "image",
          filename,
          url,
          source: pointer.startsWith("file-service://") ? "direct-link" : "component-extracted",
          confidence: "high",
          reason: "Image asset pointer from ChatGPT conversation JSON.",
          captureKind: "img",
          turnIndex: index,
          mimeType: "image/png"
        });
      }
      continue;
    }

    const partText = asString(part.text);
    if (partText?.trim()) textChunks.push(partText);
  }

  const rawText = asString(contentObj.text);
  if (rawText?.trim()) {
    if (contentType === "code") {
      const lang = asString(contentObj.language) ?? "";
      textChunks.push(`\`\`\`${lang}\n${rawText}\n\`\`\``);
    } else if (contentType === "execution_output") {
      textChunks.push(`\`\`\`text\n${rawText}\n\`\`\``);
    } else {
      textChunks.push(rawText);
    }
  }

  for (const rawAttachment of asArray(metadata.attachments)) {
    if (!isRecord(rawAttachment)) continue;
    const id = asString(rawAttachment.id);
    const filename = asString(rawAttachment.name) ?? (id ? `attachment-${id.slice(-8)}` : "attachment");
    const mimeType = asString(rawAttachment.mime_type) ?? asString(rawAttachment.mimeType) ?? undefined;
    const directUrl =
      asString(rawAttachment.download_url) ??
      asString(rawAttachment.url) ??
      (id ? `https://chatgpt.com/backend-api/files/${encodeURIComponent(id)}/download` : null);

    attachments.push({
      type: inferAttachmentType(filename, mimeType),
      filename,
      url: directUrl ?? "downloadable via source UI",
      source: directUrl ? "direct-link" : "component-extracted",
      confidence: "high",
      reason: "Attachment metadata from ChatGPT conversation JSON.",
      turnIndex: index,
      ...(mimeType ? { mimeType } : {})
    });
  }

  const markdown = textChunks.join("\n\n").trim() || (attachments.length > 0 ? "[Attachment]" : "");
  if (!markdown) return null;
  if (role === "system" && markdown === "[Attachment]") return null;

  const createTime = asNumber(msg.create_time);
  return {
    id: asString(msg.id) ?? `chatgpt-net-${index}-${stableIdHash(markdown.slice(0, 80))}`,
    role,
    content: markdown,
    codeBlocks: extractCodeBlocksFromMarkdown(markdown),
    attachments,
    ...(createTime ? { createdAt: new Date(createTime * 1000).toISOString() } : {}),
    metadata: { sourceIndex: index, fromNetwork: true }
  };
}

function extractUserMessagesFromRequestBody(requestBody: string | undefined): Message[] {
  if (!requestBody) return [];
  try {
    const parsed: unknown = JSON.parse(requestBody);
    if (!isRecord(parsed)) return [];
    const results: Message[] = [];
    for (const [idx, item] of asArray(parsed.messages).entries()) {
      if (!isRecord(item)) continue;
      const msg = parseChatGptRawMessageObject(item, idx);
      if (msg && msg.role === "user") results.push(msg);
    }
    return results;
  } catch {
    return [];
  }
}

function normalizeChatGptRole(raw: string | null): MessageRole {
  const normalized = (raw ?? "").toLowerCase();
  if (normalized === "assistant" || normalized === "model") return "assistant";
  if (normalized === "user" || normalized === "human") return "user";
  if (normalized === "system") return "system";
  if (normalized === "tool") return "tool";
  return "unknown";
}

function extractChatGptIdFromUrl(url: string): string | null {
  try {
    const path = new URL(url, "https://chatgpt.com").pathname;
    const match = path.match(/\/(?:c|share|conversation)\/([a-zA-Z0-9-]+)/);
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}

function findTurnElements(root: Document): HTMLElement[] {
  const unique = Array.from(root.querySelectorAll<HTMLElement>(TURN_SELECTORS.join(", ")));
  // Keep outer turn containers when selectors overlap, preserving chronological DOM order.
  return unique.filter((element) => !unique.some((other) => other !== element && other.contains(element)));
}

function parseTurn(turn: HTMLElement, index: number): Message | null {
  const role = inferRole(turn);
  const contentRoot = findContentRoot(turn);
  const { markdown, codeBlocks } = renderMarkdown(contentRoot);
  const attachments = extractAttachmentsFromElement(turn, turn.ownerDocument?.location?.href, index);
  const content = markdown.trim() || (attachments.length > 0 ? "[Attachment]" : "");

  // A blank streaming shell, feedback controls, and deleted message placeholders are not turns.
  if (!content || isDeletedTurn(turn)) {
    return null;
  }

  return {
    id:
      turn.dataset.chatgptSelectionMessageId ??
      turn.dataset.messageId ??
      turn.id ??
      `message-${index}-${stableIdHash(`${role}-${content.slice(0, 80)}`)}`,
    role,
    content,
    codeBlocks,
    attachments,
    metadata: {
      sourceIndex: index,
      ...(turn.dataset.testid ? { testId: turn.dataset.testid } : {})
    }
  };
}

function inferRole(turn: HTMLElement): MessageRole {
  const roleSource =
    turn.closest<HTMLElement>("[data-message-author-role]")?.dataset.messageAuthorRole ??
    turn.dataset.messageAuthorRole ??
    turn.querySelector<HTMLElement>("[data-message-author-role]")?.dataset.messageAuthorRole ??
    "";
  const normalized = roleSource.toLowerCase();
  if (normalized.includes("assistant") || normalized === "model") return "assistant";
  if (normalized.includes("user") || normalized === "human") return "user";
  if (normalized.includes("system")) return "system";
  if (normalized.includes("tool")) return "tool";

  // 2026 Dil / PUIK schema attributes.
  if (
    turn.hasAttribute("data-response-body") ||
    Boolean(turn.querySelector("[data-response-body], [data-markdown-text-style='assistant-message']")) ||
    turn.getAttribute("data-markdown-text-style") === "assistant-message"
  ) {
    return "assistant";
  }
  if (
    turn.getAttribute("data-markdown-text-style") === "user-message" ||
    Boolean(turn.querySelector("[data-markdown-text-style='user-message']"))
  ) {
    return "user";
  }

  const testId = (turn.dataset.testid ?? turn.closest<HTMLElement>("[data-testid]")?.dataset.testid ?? "").toLowerCase();
  if (testId.includes("assistant")) return "assistant";
  if (testId.includes("user")) return "user";

  // Heuristic for `[data-chatgpt-selection-message-id]` user bubbles without markdown wrapper.
  if (turn.hasAttribute("data-chatgpt-selection-message-id")) {
    return turn.querySelector(".markdown, [class*='markdown']") ? "assistant" : "user";
  }

  return "unknown";
}

function findContentRoot(turn: HTMLElement): HTMLElement {
  for (const selector of CONTENT_SELECTORS) {
    const candidate = turn.querySelector<HTMLElement>(selector);
    if (candidate) return candidate;
  }
  return turn;
}

function renderMarkdown(root: HTMLElement): { markdown: string; codeBlocks: CodeBlock[] } {
  const clone = root.cloneNode(true) as HTMLElement;
  clone.querySelectorAll("button, nav, svg, [aria-hidden='true'], [data-testid*='copy'], [data-testid*='thumb']")
    .forEach((element) => element.remove());

  const codeBlocks: CodeBlock[] = [];
  clone.querySelectorAll("pre").forEach((pre) => {
    const code = pre.querySelector("code");
    const value = (code?.textContent ?? pre.textContent ?? "").replace(/\n+$/, "");
    if (!value.trim()) return;
    const language = detectCodeLanguage(pre, code);
    codeBlocks.push({ language, code: value });
    const fence = `\n\n\`\`\`${language ?? ""}\n${value}\n\`\`\`\n\n`;
    pre.replaceWith(document.createTextNode(fence));
  });

  return { markdown: markdownFromNode(clone).replace(/\n{3,}/g, "\n\n").trim(), codeBlocks };
}

function markdownFromNode(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? "";
  if (!(node instanceof HTMLElement)) return "";
  const childText = Array.from(node.childNodes).map(markdownFromNode).join("");
  switch (node.tagName.toLowerCase()) {
    case "br": return "\n";
    case "p": case "div": case "section": return `${childText}\n\n`;
    case "h1": return `# ${childText.trim()}\n\n`;
    case "h2": return `## ${childText.trim()}\n\n`;
    case "h3": return `### ${childText.trim()}\n\n`;
    case "strong": case "b": return `**${childText}**`;
    case "em": case "i": return `*${childText}*`;
    case "code": return `\`${childText}\``;
    case "a": {
      const href = (node as HTMLAnchorElement).href;
      return href ? `[${childText.trim()}](${href})` : childText;
    }
    case "li": return `- ${childText.trim()}\n`;
    case "ul": case "ol": return `\n${childText}\n`;
    case "blockquote": return childText.split("\n").filter(Boolean).map((line) => `> ${line}`).join("\n") + "\n\n";
    case "table": return `${tableToMarkdown(node)}\n\n`;
    default: return childText;
  }
}

function tableToMarkdown(table: HTMLElement): string {
  const rows = Array.from(table.querySelectorAll("tr")).map((row) =>
    Array.from(row.querySelectorAll("th, td")).map((cell) => cell.textContent?.trim().replace(/\|/g, "\\|") ?? "")
  ).filter((cells) => cells.length > 0);
  if (rows.length === 0) return "";
  const header = rows[0];
  const separator = header.map(() => "---");
  return [header, separator, ...rows.slice(1)].map((cells) => `| ${cells.join(" | ")} |`).join("\n");
}

function detectCodeLanguage(pre: HTMLElement, code: Element | null): string | undefined {
  const classes = `${pre.className} ${code?.className ?? ""}`;
  const match = classes.match(/(?:language-|lang-)([\w+-]+)/i);
  return match?.[1];
}

function isDeletedTurn(turn: HTMLElement): boolean {
  return /message deleted|this message is unavailable/i.test(turn.textContent ?? "");
}

function extractTitle(root: Document): string {
  const heading = root.querySelector<HTMLElement>("main h1, h1");
  const title = heading?.textContent?.trim() || root.title.replace(/\s*[|·-]\s*ChatGPT\s*$/i, "").trim();
  return title || "Untitled ChatGPT conversation";
}
