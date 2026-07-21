import { useEffect, useMemo, useState } from "react";
import type { BridgeInjectionResponse, ExtensionRequest, ExtensionResponse } from "../core/messages";
import type { Conversation, Message, MessageRole } from "../core/models";
import { detectPlatform, type SupportedPlatform } from "../core/parsers";
import { formatForTarget, generateBridgePrompt, preserveContext, smartChunk } from "../core/engine";
import { copyToClipboard, downloadAsFile, exportToMarkdown, exportToNotebookLM } from "../core/bridge/exporter";
import type { BridgeTarget } from "../core/bridge/injector";
import { conversationAttachments } from "../core/attachments";

type ExtractionStatus = "idle" | "loading" | "success" | "error";

const PLATFORM_DETAILS: Record<SupportedPlatform, { label: string; icon: string; className: string }> = {
  chatgpt: { label: "ChatGPT", icon: "✦", className: "border-emerald-400/30 bg-emerald-400/10 text-emerald-200" },
  claude: { label: "Claude", icon: "✺", className: "border-orange-400/30 bg-orange-400/10 text-orange-200" },
  gemini: { label: "Gemini", icon: "✧", className: "border-sky-400/30 bg-sky-400/10 text-sky-200" }
};

/** Displays platform-aware extraction controls and a compact conversation preview. */
export function PopupApp(): JSX.Element {
  const [status, setStatus] = useState<ExtractionStatus>("idle");
  const [platform, setPlatform] = useState<SupportedPlatform | null>(null);
  const [isDetectingPlatform, setIsDetectingPlatform] = useState(true);
  const [activeTabId, setActiveTabId] = useState<number | null>(null);
  const [conversation, setConversation] = useState<Conversation | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selectedChunkIndex, setSelectedChunkIndex] = useState(0);
  const [bridgeStatus, setBridgeStatus] = useState<string | null>(null);
  const [isBridging, setIsBridging] = useState(false);
  const [copyFormat, setCopyFormat] = useState<"gemini" | "claude" | "markdown">("markdown");
  const markdown = useMemo(() => conversation ? exportToMarkdown(conversation) : "", [conversation]);
  const estimatedTokens = useMemo(() => conversation ? estimateTokens(conversation) : 0, [conversation]);
  const chunks = useMemo(() => conversation ? smartChunk(conversation) : [], [conversation]);
  const selectedChunk = chunks[selectedChunkIndex] ?? chunks[0];
  const attachments = useMemo(() => conversation ? conversationAttachments(conversation.messages) : [], [conversation]);

  useEffect(() => {
    let isCurrent = true;
    void chrome.tabs.query({ active: true, lastFocusedWindow: true })
      .then((tabs) => {
        const tab = tabs[0];
        if (!isCurrent) return;
        setActiveTabId(tab?.id ?? null);
        setPlatform(tab?.url ? detectPlatform(tab.url) : null);
      })
      .catch((reason: unknown) => {
        console.warn("[ConvoSync] Unable to inspect the active tab", reason);
        if (isCurrent) setPlatform(null);
      })
      .finally(() => { if (isCurrent) setIsDetectingPlatform(false); });
    return () => { isCurrent = false; };
  }, []);

  const extractActiveConversation = async (): Promise<void> => {
    if (!platform || activeTabId === null) return;
    setStatus("loading");
    setError(null);
    try {
      // Send directly to the page's content script: conversation content never needs to cross a network boundary.
      const response = await chrome.tabs.sendMessage<ExtensionRequest, ExtensionResponse>(activeTabId, {
        type: "CONVOSYNC_EXTRACT_ACTIVE_CONVERSATION"
      });
      if (!response.ok) throw new Error(response.error);
      setConversation(response.conversation);
      setSelectedChunkIndex(0);
      setBridgeStatus(null);
      setStatus("success");
    } catch (reason) {
      console.warn("[ConvoSync] Popup extraction failed", reason);
      setStatus("error");
      setError(reason instanceof Error ? reason.message : "Unable to extract this conversation. Reload the page and try again.");
    }
  };

  const copyMarkdown = async (): Promise<void> => {
    if (!markdown) return;
    try {
      await copyToClipboard(markdown);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Unable to copy the conversation.");
      setStatus("error");
    }
  };

  const bridgeChunk = async (target: BridgeTarget): Promise<void> => {
    if (!conversation || !selectedChunk) return;
    setIsBridging(true);
    setError(null);
    try {
      setBridgeStatus("Chunking conversation…");
      await nextPaint();
      const snapshot = preserveContext(conversation);
      setBridgeStatus(`Formatting for ${target === "claude" ? "Claude" : "Gemini"}…`);
      await nextPaint();
      const prompt = target === "claude"
        ? generateBridgePrompt(snapshot, selectedChunk, "claude")
        : formatForTarget(generateBridgePrompt(snapshot, selectedChunk, "generic"), "gemini");
      if (attachments.length > 0) {
        setBridgeStatus(`Downloading ${attachments.length} file${attachments.length === 1 ? "" : "s"} locally…`);
        await nextPaint();
      }
      setBridgeStatus("Injecting Research Package into target tab…");
      const response = await chrome.runtime.sendMessage<ExtensionRequest, BridgeInjectionResponse>({
        type: "CONVOSYNC_BRIDGE_INJECT",
        target,
        content: prompt,
        sourcePlatform: conversation.platform,
        conversationTitle: conversation.title,
        conversationId: conversation.id,
        attachments
      });
      if (!response.success) throw new Error(response.error ?? "Unable to bridge this segment.");
      const fileStatus = response.downloaded.length > 0 ? `${response.downloaded.length} file${response.downloaded.length === 1 ? "" : "s"} ready in Downloads/ConvoSync/. ` : "";
      const failureStatus = response.failed.length > 0 ? ` ${response.failed.length} file${response.failed.length === 1 ? "" : "s"} could not be downloaded; re-generate them in the target platform if needed.` : "";
      setBridgeStatus(`${fileStatus}${response.method === "clipboard" ? `Copied to clipboard! Paste into ${target === "claude" ? "Claude" : "Gemini"}.` : `Research Package inserted into ${target === "claude" ? "Claude" : "Gemini"}.`}${failureStatus}`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Unable to bridge this segment.");
      setBridgeStatus(null);
    } finally {
      setIsBridging(false);
    }
  };

  const exportNotebookLm = (): void => {
    if (!conversation) return;
    downloadAsFile(exportToNotebookLM(conversation), `${safeFilename(conversation.title)}-notebooklm.txt`);
    setBridgeStatus("NotebookLM source downloaded.");
  };

  const downloadMarkdown = (): void => {
    if (!conversation) return;
    downloadAsFile(markdown, `${safeFilename(conversation.title)}.md`);
    setBridgeStatus("Markdown download started.");
  };

  const copyFormatted = async (): Promise<void> => {
    if (!conversation) return;
    try {
      await copyToClipboard(formatForTarget(markdown, copyFormat));
      setBridgeStatus(`${copyFormat === "markdown" ? "Markdown" : copyFormat === "claude" ? "Claude" : "Gemini"} format copied to clipboard.`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Unable to copy formatted conversation.");
    }
  };

  const platformDetail = platform ? PLATFORM_DETAILS[platform] : null;
  const canExtract = platform !== null && activeTabId !== null && status !== "loading" && !isDetectingPlatform;

  return (
    <main className="w-[390px] bg-slate-950 p-4 text-slate-100">
      <header className="mb-4 flex items-start justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold tracking-tight">ConvoSync</h1>
          <p className="text-xs text-slate-400">AI Conversation Bridge</p>
        </div>
        {isDetectingPlatform ? (
          <span className="animate-pulse rounded-full border border-slate-700 px-2 py-1 text-[10px] text-slate-400">DETECTING</span>
        ) : platformDetail ? (
          <span className={`rounded-full border px-2 py-1 text-[10px] font-semibold ${platformDetail.className}`}>
            {platformDetail.icon} {platformDetail.label.toUpperCase()}
          </span>
        ) : (
          <span className="rounded-full border border-slate-700 bg-slate-800 px-2 py-1 text-[10px] font-semibold text-slate-300">UNSUPPORTED</span>
        )}
      </header>

      {!isDetectingPlatform && !platform && (
        <p className="mb-3 rounded-md border border-amber-400/20 bg-amber-400/10 p-2.5 text-xs leading-5 text-amber-100">
          Open a supported AI platform to extract conversations.
        </p>
      )}

      <button
        type="button"
        className="primary-button flex items-center justify-center gap-2 transition-all disabled:cursor-not-allowed"
        onClick={() => void extractActiveConversation()}
        disabled={!canExtract}
      >
        {status === "loading" && <span aria-hidden="true" className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-white/30 border-t-white" />}
        {status === "loading" ? "Extracting conversation…" : platformDetail ? `Extract ${platformDetail.label} conversation` : "Extract conversation"}
      </button>

      {error && (
        <div role="alert" className="mt-3 rounded-md border border-rose-500/20 bg-rose-500/10 p-2.5 text-xs text-rose-100">
          <p>{error}</p>
          {platform && <button type="button" className="mt-2 font-semibold text-rose-200 underline underline-offset-2" onClick={() => void extractActiveConversation()}>Retry extraction</button>}
        </div>
      )}

      {conversation && (
        <section className="mt-4 border-t border-slate-800 pt-4">
          <div className="mb-3 flex items-start justify-between gap-3">
            <div className="min-w-0">
              <h2 className="truncate text-sm font-semibold">{conversation.title}</h2>
              <p className="mt-1 text-xs text-slate-400">
                {platformLabel(conversation.platform)} · {conversation.messages.length} messages · ~{estimatedTokens.toLocaleString()} tokens
              </p>
            </div>
            <button type="button" className="secondary-button" onClick={() => void copyMarkdown()}>Copy Markdown</button>
          </div>

          {attachments.length > 0 && (
            <details className="mb-3 rounded-md border border-amber-400/20 bg-amber-400/5 p-2.5 text-xs">
              <summary className="cursor-pointer font-medium text-amber-100">📎 {attachments.length} attachment{attachments.length === 1 ? "" : "s"} referenced</summary>
              <p className="mt-2 leading-5 text-amber-100/80">This conversation includes files that will be referenced but not transferred.</p>
              <AttachmentGroups attachments={attachments} />
            </details>
          )}

          <div className="max-h-64 space-y-2 overflow-y-auto pr-1">
            {conversation.messages.slice(0, 5).map((message) => <MessagePreview key={message.id} message={message} />)}
            {conversation.messages.length > 5 && <p className="px-1 text-center text-[11px] text-slate-500">+ {conversation.messages.length - 5} more messages</p>}
          </div>

          <section className="mt-4 rounded-lg border border-slate-800 bg-slate-900/50 p-3">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-300">Bridge to</h3>
            <p className="mt-1 text-xs text-slate-400">Send the selected context segment to another AI workspace.</p>
            {attachments.length > 0 && <p className="mt-2 rounded-md bg-amber-400/10 p-2 text-xs leading-4 text-amber-100">This will download files locally, then guide you to upload them in the target AI.</p>}
            {chunks.length > 1 && (
              <div className="mt-3 rounded-md bg-slate-950/70 p-2">
                <p className="text-xs font-medium text-slate-200">This conversation is split into {chunks.length} segments</p>
                <label className="mt-2 block text-[11px] text-slate-400" htmlFor="chunk-selector">Segment to bridge</label>
                <select id="chunk-selector" value={selectedChunk.index} onChange={(event) => setSelectedChunkIndex(Number(event.target.value))} className="mt-1 w-full rounded border border-slate-700 bg-slate-900 px-2 py-1.5 text-xs text-slate-100">
                  {chunks.map((chunk) => <option key={chunk.id} value={chunk.index}>Segment {chunk.index + 1} · ~{chunk.tokenEstimate.toLocaleString()} tokens</option>)}
                </select>
                {selectedChunk && <p className="mt-2 text-[11px] leading-4 text-slate-400">{selectedChunk.summary}</p>}
              </div>
            )}
            <div className="mt-3 grid grid-cols-2 gap-2">
              <button type="button" className="secondary-button" disabled={isBridging} onClick={() => void bridgeChunk("gemini")}>✧ Send to Gemini</button>
              <button type="button" className="secondary-button" disabled={isBridging} onClick={() => void bridgeChunk("claude")}>✺ Send to Claude</button>
            </div>
          </section>

          <section className="mt-3 rounded-lg border border-slate-800 bg-slate-900/50 p-3">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-300">Export</h3>
            <div className="mt-3 grid grid-cols-2 gap-2">
              <button type="button" className="secondary-button" onClick={exportNotebookLm}>NotebookLM Source</button>
              <button type="button" className="secondary-button" onClick={downloadMarkdown}>Download Markdown</button>
            </div>
            <div className="mt-2 flex gap-2">
              <select aria-label="Copy format" value={copyFormat} onChange={(event) => setCopyFormat(event.target.value as "gemini" | "claude" | "markdown")} className="min-w-0 flex-1 rounded border border-slate-700 bg-slate-900 px-2 py-1.5 text-xs text-slate-100">
                <option value="markdown">Markdown</option><option value="gemini">Gemini</option><option value="claude">Claude</option>
              </select>
              <button type="button" className="secondary-button" onClick={() => void copyFormatted()}>Copy Formatted</button>
            </div>
          </section>

          {bridgeStatus && <p role="status" className="mt-3 rounded-md bg-emerald-400/10 p-2 text-xs text-emerald-200">{isBridging && <span className="mr-2 inline-block h-3 w-3 animate-spin rounded-full border-2 border-emerald-100/30 border-t-emerald-100" />}{bridgeStatus}</p>}
        </section>
      )}

      {!conversation && !error && !isDetectingPlatform && platform && (
        <p className="mt-4 text-xs leading-5 text-slate-400">The extraction reads only the conversation already visible in this tab. Your content stays on this device.</p>
      )}
    </main>
  );
}

function MessagePreview({ message }: { message: Message }): JSX.Element {
  const role = roleDetail(message.role);
  return (
    <article className="rounded-md border border-slate-800 bg-slate-900/70 p-2.5 transition-colors hover:border-slate-700">
      <span className={`inline-flex rounded px-1.5 py-0.5 text-[10px] font-semibold ${role.className}`}>{role.label}</span>
      <p className="mt-1.5 line-clamp-3 whitespace-pre-wrap text-xs leading-5 text-slate-300">{truncate(message.content, 260)}</p>
    </article>
  );
}

function estimateTokens(conversation: Conversation): number {
  const characters = conversation.messages.reduce((total, message) => total + message.content.length, 0);
  return Math.max(1, Math.ceil(characters / 4));
}

function platformLabel(platform: Conversation["platform"]): string {
  return platform === "chatgpt" ? "ChatGPT" : platform === "claude" ? "Claude" : platform === "gemini" ? "Gemini" : "Unknown platform";
}

function roleDetail(role: MessageRole): { label: string; className: string } {
  if (role === "user") return { label: "USER", className: "bg-blue-400/10 text-blue-200" };
  if (role === "assistant") return { label: "ASSISTANT", className: "bg-violet-400/10 text-violet-200" };
  if (role === "system") return { label: "SYSTEM", className: "bg-amber-400/10 text-amber-200" };
  if (role === "tool") return { label: "TOOL", className: "bg-cyan-400/10 text-cyan-200" };
  return { label: "UNKNOWN", className: "bg-slate-700 text-slate-200" };
}

function truncate(value: string, maxLength: number): string {
  return value.length > maxLength ? `${value.slice(0, maxLength - 1).trimEnd()}…` : value;
}

function safeFilename(value: string): string {
  return (value || "convosync-conversation").replace(/[^a-z0-9-_]+/gi, "-").replace(/^-+|-+$/g, "").toLowerCase() || "convosync-conversation";
}

function AttachmentGroups({ attachments }: { attachments: ReturnType<typeof conversationAttachments> }): JSX.Element {
  const direct = attachments.filter((attachment) => attachment.source === "direct-link");
  const component = attachments.filter((attachment) => attachment.source === "component-extracted");
  const inferred = attachments.filter((attachment) => attachment.source === "inferred");
  return <div className="mt-2 max-h-28 space-y-2 overflow-auto text-slate-300">
    {direct.length > 0 && <AttachmentList label="Direct downloads" attachments={direct} />}
    {component.length > 0 && <AttachmentList label="Source-platform downloads" attachments={component} note="Download via source platform" />}
    {inferred.length > 0 && <AttachmentList label="Verify detections" attachments={inferred} note="⚠ Verify before downloading" />}
  </div>;
}

function AttachmentList({ label, attachments, note }: { label: string; attachments: ReturnType<typeof conversationAttachments>; note?: string }): JSX.Element {
  return <div><p className="text-[10px] uppercase tracking-wide text-slate-500">{label}</p><ul className="space-y-1">{attachments.map((attachment) => <li key={`${attachment.filename}-${attachment.source}`} className="truncate"><span className="text-slate-500">[{attachment.type} · {attachment.confidence}]</span> {attachment.source === "direct-link" ? <a className="underline hover:text-white" href={attachment.url} target="_blank" rel="noreferrer">{attachment.filename}</a> : <span>{attachment.filename}</span>} {(note || attachment.confidence === "medium") && <span className="text-amber-200">— {note ?? "Download via ChatGPT UI"}</span>}</li>)}</ul></div>;
}

function nextPaint(): Promise<void> {
  return new Promise((resolve) => window.requestAnimationFrame(() => resolve()));
}
