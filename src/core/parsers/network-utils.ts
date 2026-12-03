import type { AttachmentType, CodeBlock } from "../models";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

export function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** Extracts fenced ```lang ... ``` code blocks from markdown text. */
export function extractCodeBlocksFromMarkdown(markdown: string): CodeBlock[] {
  const blocks: CodeBlock[] = [];
  const regex = /```([^\s\n`]*)\n([\s\S]*?)```/g;
  for (const match of markdown.matchAll(regex)) {
    const code = (match[2] ?? "").replace(/\n+$/, "");
    if (!code.trim()) continue;
    const language = match[1]?.trim() || undefined;
    blocks.push({ ...(language ? { language } : {}), code });
  }
  return blocks;
}

export function inferAttachmentType(filename: string, mimeType: string = ""): AttachmentType {
  const marker = `${filename} ${mimeType}`.toLowerCase();
  if (/\.(xlsx?|csv|tsv|sqlite|db)\b|spreadsheet|excel|csv/.test(marker)) return "spreadsheet";
  if (/\.pdf\b|application\/pdf/.test(marker)) return "pdf";
  if (/\.(png|jpe?g|gif|webp|svg)\b|image\//.test(marker)) return "image";
  if (/\.(py|js|jsx|ts|tsx|html?|json|jsonl|md|sql|go|rs|java|css|scss|sh|ya?ml|toml)\b|text\/x-python|javascript|typescript/.test(marker)) {
    return "code";
  }
  if (/\.(docx?|zip|rar)\b|zip|wordprocessingml/.test(marker)) return "document";
  return "other";
}

export function stableIdHash(value: string): string {
  let hash = 5381;
  for (let i = 0; i < value.length; i += 1) {
    hash = (hash * 33) ^ value.charCodeAt(i);
  }
  return (hash >>> 0).toString(36);
}
