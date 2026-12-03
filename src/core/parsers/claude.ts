import type { Attachment, CodeBlock, Message, MessageRole, ParsedConversation } from "../models";
import { extractAttachmentsFromElement } from "../attachments";
import { asArray, asString, extractCodeBlocksFromMarkdown, inferAttachmentType, isRecord, stableIdHash } from "./network-utils";

const CLAUDE_TURN_SELECTORS = [
  "[data-testid='user-message']",
  "[data-testid='assistant-message']",
  "[data-testid*='user-message']",
  "[data-testid*='assistant-message']",
  "[data-testid*='conversation-turn']",
  "[data-testid*='chat-message']"
];

const CLAUDE_CONTENT_SELECTORS = [
  "[data-testid*='message-content']",
  "[data-testid*='message-text']",
  ".prose",
  "[class*='prose']"
];

/** Returns whether a location belongs to a Claude web conversation. */
export function isClaudePage(location: Location = window.location): boolean {
  return location.hostname === "claude.ai" || location.hostname.endsWith(".claude.ai")
    || location.hostname === "anthropic.com" || location.hostname.endsWith(".anthropic.com");
}

/**
 * Tier 1/2: Parses Claude `/api/organizations/<org_id>/chat_conversations/<uuid>` JSON into
 * a normalized `ParsedConversation`, preserving active-branch traversal and attachments.
 */
export function parseClaudeNetworkPayload(
  rawJson: unknown,
  sourceUrl: string = "https://claude.ai/",
  orgIdHint?: string | null
): ParsedConversation | null {
  if (!isRecord(rawJson)) return null;
  const rawMessages = asArray(rawJson.chat_messages).filter(isRecord);
  if (rawMessages.length === 0) return null;

  const uuid = asString(rawJson.uuid) ?? extractClaudeIdFromUrl(sourceUrl) ?? stableIdHash(sourceUrl);
  const title = asString(rawJson.name)?.trim() || "Untitled Claude conversation";
  const leafUuid = asString(rawJson.current_leaf_message_uuid);

  const ordered = orderClaudeBranch(rawMessages, leafUuid);
  const messages: Message[] = [];

  for (let index = 0; index < ordered.length; index += 1) {
    const parsed = parseClaudeNetworkMessage(ordered[index], index, orgIdHint ?? null);
    if (parsed) messages.push(parsed);
  }

  if (messages.length === 0) return null;

  return {
    id: `claude-${uuid}`,
    title,
    sourceUrl,
    platform: "claude",
    extractedAt: new Date().toISOString(),
    messages,
    metadata: {
      parser: "claude-network-v1",
      rawConversationId: uuid,
      ...(orgIdHint ? { orgId: orgIdHint } : {})
    }
  };
}

/**
 * Tier 1: Parses Claude `/completion` SSE responses (`event:` / `data:` JSON) and appends/updates
 * the active conversation in cache.
 */
export function parseClaudeSsePayload(
  sseText: string,
  existing: ParsedConversation | null,
  sourceUrl: string = "https://claude.ai/",
  conversationIdHint?: string | null,
  requestBody?: string
): ParsedConversation | null {
  let completionText = "";
  let thinkingText = "";
  let messageUuid: string | null = null;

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

    if (asString(parsed.type) === "message_start" && isRecord(parsed.message)) {
      messageUuid = asString(parsed.message.uuid) ?? asString(parsed.message.id) ?? messageUuid;
    }

    const directCompletion = asString(parsed.completion);
    if (directCompletion) {
      completionText += directCompletion;
    }

    if (isRecord(parsed.delta)) {
      const deltaType = asString(parsed.delta.type);
      if (deltaType === "text_delta") {
        const chunk = asString(parsed.delta.text);
        if (chunk) completionText += chunk;
      } else if (deltaType === "thinking_delta") {
        const chunk = asString(parsed.delta.thinking);
        if (chunk) thinkingText += chunk;
      }
    }
  }

  const trimmedCompletion = completionText.trim();
  const trimmedThinking = thinkingText.trim();
  if (!trimmedCompletion && !trimmedThinking) return null;

  const convId =
    conversationIdHint ??
    (existing?.metadata.rawConversationId ? String(existing.metadata.rawConversationId) : null) ??
    extractClaudeIdFromUrl(sourceUrl) ??
    stableIdHash(sourceUrl);

  const messages: Message[] = existing ? [...existing.messages] : [];
  const promptText = extractClaudePromptFromRequest(requestBody);
  const lastMsg = messages[messages.length - 1];
  const lastUserMsg = [...messages].reverse().find((m) => m.role === "user");
  const isPromptAlreadyTail =
    promptText !== null &&
    ((lastMsg?.role === "user" && lastMsg.content === promptText) ||
      (lastUserMsg?.content === promptText && lastMsg?.id === (messageUuid ?? "")));

  if (promptText && !isPromptAlreadyTail) {
    messages.push({
      id: `claude-user-${messages.length}-${stableIdHash(promptText)}`,
      role: "user",
      content: promptText,
      codeBlocks: extractCodeBlocksFromMarkdown(promptText),
      attachments: [],
      metadata: { sourceIndex: messages.length, fromSse: true }
    });
  }

  const thinkingBlock = trimmedThinking ? `> **Claude thinking**\n> ${trimmedThinking.replace(/\n/g, "\n> ")}` : "";
  const fullContent = [thinkingBlock, trimmedCompletion].filter(Boolean).join("\n\n").trim();
  const assistantId = messageUuid ?? `claude-sse-${stableIdHash(fullContent.slice(0, 64))}`;

  const assistantMessage: Message = {
    id: assistantId,
    role: "assistant",
    content: fullContent,
    codeBlocks: extractCodeBlocksFromMarkdown(fullContent),
    attachments: [],
    metadata: { sourceIndex: messages.length, fromSse: true, hasThinking: Boolean(thinkingBlock) }
  };

  const existingIdx = messages.findIndex((m) => m.id === assistantId);
  if (existingIdx >= 0) messages[existingIdx] = assistantMessage;
  else messages.push(assistantMessage);

  return {
    id: `claude-${convId}`,
    title: existing?.title ?? "Untitled Claude conversation",
    sourceUrl,
    platform: "claude",
    extractedAt: new Date().toISOString(),
    messages,
    metadata: {
      parser: "claude-sse-v1",
      rawConversationId: convId
    }
  };
}

/**
 * Tier 3: Parses the currently rendered Claude conversation from the DOM.
 */
export function parseClaudeConversation(documentRoot: Document = document): ParsedConversation {
  if (!isClaudePage(documentRoot.location)) {
    throw new Error("This tab is not a Claude conversation.");
  }

  try {
    const turns = findClaudeTurns(documentRoot);
    if (turns.length === 0) {
      throw new Error("No Claude messages found. Wait for the conversation to finish loading and try again.");
    }

    const messages = turns.map(parseClaudeTurn).filter((message): message is Message => message !== null);
    if (messages.length === 0) {
      throw new Error("Claude has not rendered any readable messages yet.");
    }

    const rawId = extractClaudeIdFromUrl(documentRoot.location.href);
    console.debug("[ConvoSync] Parsed Claude conversation", { turnCount: turns.length, messageCount: messages.length });
    return {
      id: `claude-${rawId ?? stableIdHash(documentRoot.location.pathname)}`,
      title: extractTitle(documentRoot),
      sourceUrl: documentRoot.location.href,
      platform: "claude",
      extractedAt: new Date().toISOString(),
      messages,
      metadata: {
        parser: "claude-dom-v1",
        ...(rawId ? { rawConversationId: rawId } : {})
      }
    };
  } catch (error) {
    console.warn("[ConvoSync] Claude extraction failed", error);
    throw error instanceof Error ? error : new Error("Unable to read this Claude conversation.");
  }
}

/** Waits for Claude's dynamically rendered message containers before extraction. */
export function waitForClaudeConversation(documentRoot: Document = document, timeoutMs = 5_000): Promise<void> {
  if (findClaudeTurns(documentRoot).length > 0) return Promise.resolve();
  return waitForSelectors(documentRoot, CLAUDE_TURN_SELECTORS, timeoutMs);
}

function orderClaudeBranch(
  messages: Record<string, unknown>[],
  leafUuid: string | null
): Record<string, unknown>[] {
  if (!leafUuid) return messages;
  const byUuid = new Map<string, Record<string, unknown>>();
  for (const item of messages) {
    const id = asString(item.uuid);
    if (id) byUuid.set(id, item);
  }
  if (!byUuid.has(leafUuid)) return messages;

  const branch: Record<string, unknown>[] = [];
  const visited = new Set<string>();
  let cursor: string | null = leafUuid;

  while (cursor && !visited.has(cursor)) {
    visited.add(cursor);
    const msg = byUuid.get(cursor);
    if (!msg) break;
    branch.push(msg);
    const parent = asString(msg.parent_message_uuid);
    cursor = parent && parent !== "00000000-0000-4000-8000-000000000000" ? parent : null;
  }

  return branch.length > 0 ? branch.reverse() : messages;
}

function parseClaudeNetworkMessage(
  rawMsg: Record<string, unknown>,
  index: number,
  orgId: string | null
): Message | null {
  const sender = asString(rawMsg.sender)?.toLowerCase() ?? "";
  const role: MessageRole = sender === "human" || sender === "user"
    ? "user"
    : sender === "assistant" || sender === "model"
      ? "assistant"
      : "unknown";

  const textParts: string[] = [];
  let hasThinking = false;

  for (const block of asArray(rawMsg.content)) {
    if (!isRecord(block)) continue;
    const blockType = asString(block.type);
    if (blockType === "text") {
      const t = asString(block.text);
      if (t?.trim()) textParts.push(t);
    } else if (blockType === "thinking") {
      const thinking = asString(block.thinking);
      if (thinking?.trim()) {
        hasThinking = true;
        textParts.push(`> **Claude thinking**\n> ${thinking.trim().replace(/\n/g, "\n> ")}`);
      }
    } else if (blockType === "tool_use" && asString(block.name) === "artifacts" && isRecord(block.input)) {
      const artifactTitle = asString(block.input.title) ?? asString(block.input.id) ?? "Artifact";
      const artifactContent = asString(block.input.content);
      const artifactLang = asString(block.input.language) ?? "";
      if (artifactContent?.trim()) {
        textParts.push(`**${artifactTitle}**\n\n\`\`\`${artifactLang}\n${artifactContent}\n\`\`\``);
      }
    }
  }

  if (textParts.length === 0) {
    const fallbackText = asString(rawMsg.text);
    if (fallbackText?.trim()) textParts.push(fallbackText);
  }

  const attachments: Attachment[] = [];

  for (const rawAtt of asArray(rawMsg.attachments)) {
    if (!isRecord(rawAtt)) continue;
    const filename = asString(rawAtt.file_name) ?? "attachment.txt";
    const mimeType = asString(rawAtt.file_type) ?? undefined;
    const extractedContent = asString(rawAtt.extracted_content);
    const id = asString(rawAtt.id);
    attachments.push({
      type: inferAttachmentType(filename, mimeType),
      filename,
      url: id && orgId ? `https://claude.ai/api/organizations/${encodeURIComponent(orgId)}/files/${encodeURIComponent(id)}` : "downloadable via source UI",
      source: "component-extracted",
      confidence: "high",
      reason: "Attachment metadata from Claude conversation JSON.",
      turnIndex: index,
      ...(mimeType ? { mimeType } : {}),
      ...(extractedContent ? { description: extractedContent.slice(0, 200) } : {})
    });
  }

  for (const rawFile of [...asArray(rawMsg.files), ...asArray(rawMsg.files_v2)]) {
    if (!isRecord(rawFile)) continue;
    const fileUuid = asString(rawFile.file_uuid);
    const filename = asString(rawFile.file_name) ?? (fileUuid ? `claude-file-${fileUuid.slice(0, 8)}` : "claude-file");
    const previewAsset = isRecord(rawFile.preview_asset) ? rawFile.preview_asset : null;
    const documentAsset = isRecord(rawFile.document_asset) ? rawFile.document_asset : null;
    const rawUrl =
      asString(previewAsset?.url) ??
      asString(documentAsset?.url) ??
      asString(rawFile.preview_url) ??
      asString(rawFile.thumbnail_url) ??
      (fileUuid && orgId
        ? `https://claude.ai/api/organizations/${encodeURIComponent(orgId)}/files/${encodeURIComponent(fileUuid)}/preview`
        : null);
    let resolvedUrl = "downloadable via source UI";
    let hasValidHttpsUrl = false;
    if (rawUrl) {
      try {
        const parsed = new URL(rawUrl, "https://claude.ai");
        if (parsed.protocol === "https:") {
          resolvedUrl = parsed.href;
          hasValidHttpsUrl = true;
        }
      } catch {
        // Keep placeholder URL when malformed.
      }
    }
    const fileKind = asString(rawFile.file_kind) ?? "";

    attachments.push({
      type: inferAttachmentType(filename, fileKind),
      filename,
      url: resolvedUrl,
      source: hasValidHttpsUrl ? "direct-link" : "component-extracted",
      confidence: "high",
      reason: "File metadata from Claude conversation JSON.",
      turnIndex: index,
      ...(fileKind === "image" ? { captureKind: "img" as const } : {})
    });
  }

  const content = textParts.join("\n\n").trim() || (attachments.length > 0 ? "[Attachment]" : "");
  if (!content) return null;

  const createdAt = asString(rawMsg.created_at) ?? undefined;
  return {
    id: asString(rawMsg.uuid) ?? `claude-net-${index}-${stableIdHash(content.slice(0, 80))}`,
    role,
    content,
    codeBlocks: extractCodeBlocksFromMarkdown(content),
    attachments,
    ...(createdAt ? { createdAt } : {}),
    metadata: { sourceIndex: index, hasThinking, fromNetwork: true }
  };
}

function extractClaudePromptFromRequest(requestBody: string | undefined): string | null {
  if (!requestBody) return null;
  try {
    const parsed: unknown = JSON.parse(requestBody);
    if (!isRecord(parsed)) return null;
    return asString(parsed.prompt)?.trim() || null;
  } catch {
    return null;
  }
}

function extractClaudeIdFromUrl(url: string): string | null {
  try {
    const path = new URL(url, "https://claude.ai").pathname;
    const match = path.match(/\/(?:chat|chat_conversations|share)\/([a-zA-Z0-9-]+)/);
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}

function findClaudeTurns(root: Document): HTMLElement[] {
  const unique = Array.from(root.querySelectorAll<HTMLElement>(CLAUDE_TURN_SELECTORS.join(", ")));
  return unique.filter((turn) => !unique.some((candidate) => candidate !== turn && candidate.contains(turn)));
}

function parseClaudeTurn(turn: HTMLElement, index: number): Message | null {
  const role = inferClaudeRole(turn);
  const contentRoot = findContentRoot(turn);
  const thinking = extractThinking(turn);
  const rendered = renderMarkdown(contentRoot, thinking.elements);
  const attachments = extractAttachmentsFromElement(turn, turn.ownerDocument?.location?.href, index);
  const content = [thinking.markdown, rendered.markdown].filter(Boolean).join("\n\n").trim() || (attachments.length > 0 ? "[Attachment]" : "");

  // Avoid feedback controls, empty turn shells, and Claude's in-progress response container.
  if (!content || isIncomplete(turn) || /message deleted|content unavailable/i.test(turn.textContent ?? "")) return null;

  return {
    id: turn.dataset.messageId ?? turn.dataset.testid ?? `claude-${index}-${stableIdHash(content.slice(0, 96))}`,
    role,
    content,
    codeBlocks: rendered.codeBlocks,
    attachments,
    metadata: { sourceIndex: index, hasThinking: thinking.markdown.length > 0 }
  };
}

function inferClaudeRole(turn: HTMLElement): MessageRole {
  const marker = `${turn.dataset.testid ?? ""} ${turn.getAttribute("data-role") ?? ""} ${turn.getAttribute("aria-label") ?? ""}`.toLowerCase();
  if (/human|user/.test(marker)) return "user";
  if (/assistant|claude|model/.test(marker)) return "assistant";
  return "unknown";
}

function findContentRoot(turn: HTMLElement): HTMLElement {
  for (const selector of CLAUDE_CONTENT_SELECTORS) {
    const root = turn.querySelector<HTMLElement>(selector);
    if (root) return root;
  }
  return turn;
}

function extractThinking(turn: HTMLElement): { markdown: string; elements: HTMLElement[] } {
  const elements = Array.from(turn.querySelectorAll<HTMLElement>("details, [data-testid*='thinking'], [class*='thinking']"))
    .filter((element) => /thinking|reasoning/i.test(element.textContent ?? ""));
  const text = elements.map((element) => element.textContent?.trim() ?? "").filter(Boolean).join("\n\n");
  return { markdown: text ? `> **Claude thinking**\n> ${text.replace(/\n/g, "\n> ")}` : "", elements };
}

function renderMarkdown(root: HTMLElement, excluded: HTMLElement[]): { markdown: string; codeBlocks: CodeBlock[] } {
  const clone = root.cloneNode(true) as HTMLElement;
  clone.querySelectorAll("button, svg, nav, [aria-hidden='true'], [data-testid*='copy'], [data-testid*='feedback']").forEach((node) => node.remove());
  excluded.forEach((element) => {
    const selector = element.dataset.testid ? `[data-testid='${CSS.escape(element.dataset.testid)}']` : "details";
    clone.querySelector(selector)?.remove();
  });

  const codeBlocks: CodeBlock[] = [];
  clone.querySelectorAll("pre").forEach((pre) => {
    const code = pre.querySelector("code");
    const value = (code?.textContent ?? pre.textContent ?? "").replace(/\n+$/, "");
    if (!value.trim()) return;
    const language = languageFrom(pre, code);
    codeBlocks.push({ language, code: value });
    pre.replaceWith(document.createTextNode(`\n\n\`\`\`${language ?? ""}\n${value}\n\`\`\`\n\n`));
  });
  return { markdown: markdownFromNode(clone).replace(/\n{3,}/g, "\n\n").trim(), codeBlocks };
}

function markdownFromNode(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? "";
  if (!(node instanceof HTMLElement)) return "";
  const text = Array.from(node.childNodes).map(markdownFromNode).join("");
  if (/^H[1-3]$/.test(node.tagName)) return `${"#".repeat(Number(node.tagName[1]))} ${text.trim()}\n\n`;
  switch (node.tagName.toLowerCase()) {
    case "br": return "\n"; case "p": case "div": case "section": return `${text}\n\n`;
    case "strong": case "b": return `**${text}**`; case "em": case "i": return `*${text}*`;
    case "code": return `\`${text}\``; case "li": return `- ${text.trim()}\n`;
    case "ul": case "ol": return `\n${text}\n`;
    case "a": { const href = (node as HTMLAnchorElement).href; return href ? `[${text.trim()}](${href})` : text; }
    default: return text;
  }
}

function isIncomplete(turn: HTMLElement): boolean {
  return turn.getAttribute("aria-busy") === "true" || Boolean(turn.querySelector("[data-testid*='stop'], [data-testid*='loading']"));
}

function extractTitle(root: Document): string {
  return root.querySelector<HTMLElement>("main h1, h1")?.textContent?.trim() || root.title.replace(/\s*[|·-]\s*Claude\s*$/i, "").trim() || "Untitled Claude conversation";
}

function languageFrom(pre: HTMLElement, code: Element | null): string | undefined {
  return `${pre.className} ${code?.className ?? ""}`.match(/(?:language-|lang-)([\w+-]+)/i)?.[1];
}

function waitForSelectors(root: Document, selectors: string[], timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const observer = new MutationObserver(() => { if (findClaudeTurns(root).length > 0) { observer.disconnect(); resolve(); } });
    observer.observe(root.documentElement, { childList: true, subtree: true });
    window.setTimeout(() => { observer.disconnect(); reject(new Error("Claude messages are still loading. Please try again in a moment.")); }, timeoutMs);
  });
}
