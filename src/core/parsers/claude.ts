import type { CodeBlock, Conversation, Message, MessageRole } from "../models";
import { extractAttachmentsFromElement } from "../attachments";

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
 * Parses the currently rendered Claude conversation without using network APIs.
 *
 * Claude's test IDs change more often than its semantic content classes, so the
 * extractor deliberately uses a small collection of test-ID prefixes and fallbacks.
 */
export function parseClaudeConversation(documentRoot: Document = document): Conversation {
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

    console.debug("[ConvoSync] Parsed Claude conversation", { turnCount: turns.length, messageCount: messages.length });
    return {
      id: `claude-${stableId(documentRoot.location.pathname)}`,
      title: extractTitle(documentRoot),
      sourceUrl: documentRoot.location.href,
      platform: "claude",
      extractedAt: new Date().toISOString(),
      messages,
      metadata: { parser: "claude-dom-v1" }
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

function findClaudeTurns(root: Document): HTMLElement[] {
  const candidates = CLAUDE_TURN_SELECTORS.flatMap((selector) => Array.from(root.querySelectorAll<HTMLElement>(selector)));
  const unique = [...new Set(candidates)];
  return unique.filter((turn) => !unique.some((candidate) => candidate !== turn && candidate.contains(turn)));
}

function parseClaudeTurn(turn: HTMLElement, index: number): Message | null {
  const role = inferClaudeRole(turn);
  const contentRoot = findContentRoot(turn);
  const thinking = extractThinking(turn);
  const rendered = renderMarkdown(contentRoot, thinking.elements);
  const content = [thinking.markdown, rendered.markdown].filter(Boolean).join("\n\n").trim();

  // Avoid feedback controls, empty turn shells, and Claude's in-progress response container.
  if (!content || isIncomplete(turn) || /message deleted|content unavailable/i.test(turn.textContent ?? "")) return null;

  return {
    id: turn.dataset.messageId ?? turn.dataset.testid ?? `claude-${index}-${stableId(content.slice(0, 96))}`,
    role,
    content,
    codeBlocks: rendered.codeBlocks,
    attachments: extractAttachmentsFromElement(turn),
    metadata: { sourceIndex: index, hasThinking: thinking.markdown.length > 0 }
  };
}

function inferClaudeRole(turn: HTMLElement): MessageRole {
  const marker = `${turn.dataset.testid ?? ""} ${turn.getAttribute("data-role") ?? ""} ${turn.getAttribute("aria-label") ?? ""}`.toLowerCase();
  if (/human|user/.test(marker)) return "user";
  if (/assistant|claude|model/.test(marker)) return "assistant";
  // TODO: Verify Claude's latest shared-link markup, which may omit the role test ID.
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
  // Thinking is normally an expandable details region; remove it from normal output to avoid duplication.
  const elements = Array.from(turn.querySelectorAll<HTMLElement>("details, [data-testid*='thinking'], [class*='thinking']"))
    .filter((element) => /thinking|reasoning/i.test(element.textContent ?? ""));
  const text = elements.map((element) => element.textContent?.trim() ?? "").filter(Boolean).join("\n\n");
  return { markdown: text ? `> **Claude thinking**\n> ${text.replace(/\n/g, "\n> ")}` : "", elements };
}

function renderMarkdown(root: HTMLElement, excluded: HTMLElement[]): { markdown: string; codeBlocks: CodeBlock[] } {
  const clone = root.cloneNode(true) as HTMLElement;
  // Interactive controls and visual-only nodes should never leak into exported text.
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

function stableId(value: string): string { let hash = 5381; for (let i = 0; i < value.length; i += 1) hash = (hash * 33) ^ value.charCodeAt(i); return (hash >>> 0).toString(36); }

function waitForSelectors(root: Document, selectors: string[], timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const observer = new MutationObserver(() => { if (findClaudeTurns(root).length > 0) { observer.disconnect(); resolve(); } });
    observer.observe(root.documentElement, { childList: true, subtree: true });
    window.setTimeout(() => { observer.disconnect(); reject(new Error("Claude messages are still loading. Please try again in a moment.")); }, timeoutMs);
  });
}
