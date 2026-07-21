import type { CodeBlock, Conversation, Message, MessageRole } from "../models";
import { extractAttachmentsFromElement } from "../attachments";

const TURN_SELECTORS = [
  "article[data-testid^='conversation-turn']",
  "[data-testid^='conversation-turn']",
  "[data-message-author-role]"
];

const CONTENT_SELECTORS = [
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
 * Extracts the rendered ChatGPT conversation from a standard or shared-link page.
 * The extractor intentionally only reads visible page data; it does not call private APIs.
 */
export function parseChatGptConversation(documentRoot: Document = document): Conversation {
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

  return {
    id: `chatgpt-${stableId(documentRoot.location.pathname || "conversation")}`,
    title: extractTitle(documentRoot),
    sourceUrl: documentRoot.location.href,
    platform: "chatgpt",
    extractedAt: new Date().toISOString(),
    messages,
    metadata: {
      parser: "chatgpt-dom-v1",
      isSharedLink: documentRoot.location.pathname.startsWith("/share/")
    }
  };
}

/** Serializes a normalized conversation to readable, portable Markdown. */
function findTurnElements(root: Document): HTMLElement[] {
  const candidates = TURN_SELECTORS.flatMap((selector) =>
    Array.from(root.querySelectorAll<HTMLElement>(selector))
  );
  const unique = [...new Set(candidates)];
  // Keep outer turn containers when selectors overlap, preserving chronological order.
  return unique.filter((element) => !unique.some((other) => other !== element && other.contains(element)));
}

function parseTurn(turn: HTMLElement, index: number): Message | null {
  const role = inferRole(turn);
  const contentRoot = findContentRoot(turn);
  const { markdown, codeBlocks } = renderMarkdown(contentRoot);
  const content = markdown.trim();

  // A blank streaming shell, feedback controls, and deleted message placeholders are not turns.
  if (!content || isDeletedTurn(turn)) {
    return null;
  }

  return {
    id: turn.dataset.messageId ?? turn.id ?? `message-${index}-${stableId(`${role}-${content.slice(0, 80)}`)}`,
    role,
    content,
    codeBlocks,
    // Includes generated-image cards, canvas downloads, and normal file links rendered in the turn.
    attachments: extractAttachmentsFromElement(turn),
    metadata: {
      sourceIndex: index,
      ...(turn.dataset.testid ? { testId: turn.dataset.testid } : {})
    }
  };
}

function inferRole(turn: HTMLElement): MessageRole {
  const roleSource = turn.closest<HTMLElement>("[data-message-author-role]")?.dataset.messageAuthorRole
    ?? turn.dataset.messageAuthorRole
    ?? turn.querySelector<HTMLElement>("[data-message-author-role]")?.dataset.messageAuthorRole
    ?? "";
  const normalized = roleSource.toLowerCase();
  if (normalized.includes("assistant") || normalized === "model") return "assistant";
  if (normalized.includes("user") || normalized === "human") return "user";
  if (normalized.includes("system")) return "system";
  if (normalized.includes("tool")) return "tool";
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

function stableId(value: string): string {
  let hash = 5381;
  for (let index = 0; index < value.length; index += 1) hash = (hash * 33) ^ value.charCodeAt(index);
  return (hash >>> 0).toString(36);
}
