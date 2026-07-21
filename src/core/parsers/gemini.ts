import type { Attachment, CodeBlock, Conversation, Message, MessageRole } from "../models";
import { extractAttachmentsFromElement } from "../attachments";

const GEMINI_TURN_SELECTORS = [
  "[role='user']",
  "[role='model']",
  "[data-testid*='user-message']",
  "[data-testid*='model-response']",
  "user-query",
  "model-response"
];

/** Returns whether a location belongs to Gemini's web application. */
export function isGeminiPage(location: Location = window.location): boolean {
  return location.hostname === "gemini.google.com" && location.pathname.startsWith("/app");
}

/**
 * Parses a fully rendered Gemini conversation from the page's DOM.
 * Grounding citations and uploaded-file references are retained as attachment hints.
 */
export function parseGeminiConversation(documentRoot: Document = document): Conversation {
  if (!isGeminiPage(documentRoot.location)) throw new Error("This tab is not a Gemini conversation.");

  try {
    const turns = findGeminiTurns(documentRoot);
    if (turns.length === 0) throw new Error("No Gemini messages found. Wait for the conversation to load and try again.");

    const messages = turns.map(parseGeminiTurn).filter((message): message is Message => message !== null);
    if (messages.length === 0) throw new Error("Gemini has no completed messages ready to export.");

    console.debug("[ConvoSync] Parsed Gemini conversation", { turnCount: turns.length, messageCount: messages.length });
    return {
      id: `gemini-${stableId(documentRoot.location.pathname)}`,
      title: extractTitle(documentRoot),
      sourceUrl: documentRoot.location.href,
      platform: "gemini",
      extractedAt: new Date().toISOString(),
      messages,
      metadata: { parser: "gemini-dom-v1" }
    };
  } catch (error) {
    console.warn("[ConvoSync] Gemini extraction failed", error);
    throw error instanceof Error ? error : new Error("Unable to read this Gemini conversation.");
  }
}

/** Waits for Gemini's lazy-rendered user/model turn nodes before extraction. */
export function waitForGeminiConversation(documentRoot: Document = document, timeoutMs = 5_000): Promise<void> {
  if (findGeminiTurns(documentRoot).length > 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const observer = new MutationObserver(() => {
      if (findGeminiTurns(documentRoot).length > 0) { observer.disconnect(); resolve(); }
    });
    observer.observe(documentRoot.documentElement, { childList: true, subtree: true });
    window.setTimeout(() => { observer.disconnect(); reject(new Error("Gemini messages are still loading. Please try again in a moment.")); }, timeoutMs);
  });
}

function findGeminiTurns(root: Document): HTMLElement[] {
  const candidates = GEMINI_TURN_SELECTORS.flatMap((selector) => Array.from(root.querySelectorAll<HTMLElement>(selector)));
  const unique = [...new Set(candidates)];
  // Nested role markers are common in Gemini; keep only their outer conversation container.
  return unique.filter((turn) => !unique.some((candidate) => candidate !== turn && candidate.contains(turn)));
}

function parseGeminiTurn(turn: HTMLElement, index: number): Message | null {
  const role = inferGeminiRole(turn);
  if (role === "unknown" || isIncomplete(turn)) return null;
  const contentRoot = findContentRoot(turn);
  const rendered = renderMarkdown(contentRoot);
  if (!rendered.markdown || /response stopped|generating/i.test(turn.textContent ?? "")) return null;

  const citations = extractGroundingSources(turn);
  return {
    id: turn.dataset.messageId ?? turn.id ?? `gemini-${index}-${stableId(rendered.markdown.slice(0, 96))}`,
    role,
    content: rendered.markdown,
    codeBlocks: rendered.codeBlocks,
    attachments: [...extractAttachmentsFromElement(turn), ...citations],
    metadata: { sourceIndex: index, groundingSourceCount: citations.length }
  };
}

function inferGeminiRole(turn: HTMLElement): MessageRole {
  const marker = `${turn.getAttribute("role") ?? ""} ${turn.dataset.testid ?? ""} ${turn.tagName}`.toLowerCase();
  if (/user|user-query/.test(marker)) return "user";
  if (/model|response/.test(marker)) return "assistant";
  return "unknown";
}

function findContentRoot(turn: HTMLElement): HTMLElement {
  // Gemini has used these classes and custom elements across app iterations; retain a semantic fallback.
  return turn.querySelector<HTMLElement>(".markdown, .model-response-text, [class*='response-content'], [class*='query-content']") ?? turn;
}

function renderMarkdown(root: HTMLElement): { markdown: string; codeBlocks: CodeBlock[] } {
  const clone = root.cloneNode(true) as HTMLElement;
  clone.querySelectorAll("button, svg, [aria-hidden='true'], [class*='toolbar'], [class*='feedback']").forEach((node) => node.remove());
  const codeBlocks: CodeBlock[] = [];
  clone.querySelectorAll("pre").forEach((pre) => {
    const code = pre.querySelector("code");
    const value = (code?.textContent ?? pre.textContent ?? "").replace(/\n+$/, "");
    if (!value.trim()) return;
    const language = `${pre.className} ${code?.className ?? ""}`.match(/(?:language-|lang-)([\w+-]+)/i)?.[1];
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

function extractGroundingSources(turn: HTMLElement): Attachment[] {
  // Grounding links are rendered after an answer and often expose "Sources" in an aria label.
  const links = Array.from(turn.querySelectorAll<HTMLAnchorElement>("a[href]"))
    .filter((link) => /source|grounding|citation/i.test(`${link.getAttribute("aria-label") ?? ""} ${link.textContent ?? ""} ${link.className}`));
  return links.map((link, index) => ({ type: "other", filename: `Gemini source ${index + 1}: ${link.textContent?.trim() || link.hostname}`, url: link.href, source: "direct-link", confidence: "high", reason: "Grounding source link found." }));
}

function isIncomplete(turn: HTMLElement): boolean {
  // Draft/preview cards are intentionally excluded: exporting them would make a false transcript.
  return turn.getAttribute("aria-busy") === "true" || Boolean(turn.querySelector("[class*='loading'], [class*='streaming'], [data-testid*='stop-generating']"));
}

function extractTitle(root: Document): string {
  // TODO: Test title selection for Gemini shared conversations, which can render the title outside main.
  return root.querySelector<HTMLElement>("main h1, h1, [data-testid*='conversation-title']")?.textContent?.trim()
    || root.title.replace(/\s*[|·-]\s*Gemini\s*$/i, "").trim() || "Untitled Gemini conversation";
}

function stableId(value: string): string { let hash = 5381; for (let i = 0; i < value.length; i += 1) hash = (hash * 33) ^ value.charCodeAt(i); return (hash >>> 0).toString(36); }
