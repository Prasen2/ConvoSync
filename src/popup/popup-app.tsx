import { useCallback, useEffect, useMemo, useState } from "react";
import { conversationAttachments, isImageAttachment } from "../core/attachments";
import { formatForTarget, generateBridgePrompt, preserveContext, smartChunk } from "../core/engine";
import {
  copyToClipboard,
  downloadBlobAsFile,
  exportToMarkdown,
  exportToPdf,
  resolveExportAttachments,
  type ExportFilterOptions
} from "../core/bridge/exporter";
import type { BridgeTarget } from "../core/bridge/injector";
import type { BridgeInjectionResponse, ExtensionRequest, ExtensionResponse } from "../core/messages";
import type { Attachment, Conversation, Message, MessageRole } from "../core/models";
import { detectPlatform, type SupportedPlatform } from "../core/parsers";
import {
  ensureHostPermissions,
  hasBroadImageHostPermission,
  hasRequiredHostPermissions,
  requestBroadImageHostPermission
} from "../core/permissions";
import { assetDb, type StagedAssetSummary } from "../core/storage/asset-db";
import {
  clearTabState,
  defaultTabOptions,
  deleteUnsharedAssets,
  getAttachmentSelectionKey,
  getStandaloneImageSelectionKey,
  getTabState,
  tabStateKey,
  updateTabState,
  type TabPersistedState,
  type TabStandaloneImage
} from "../core/storage/tab-state";

type ExtractionStatus = "idle" | "loading" | "success" | "error";

interface CapturedImageCard {
  selectionKey: string;
  filename: string;
  url: string;
  assetId?: string;
  sizeBytes?: number;
  captureError?: string;
  origin: "conversation" | "context-menu";
  isIncluded: boolean;
}

const PLATFORM_DETAILS: Record<SupportedPlatform, { label: string; icon: string; className: string }> = {
  chatgpt: { label: "ChatGPT", icon: "✦", className: "border-emerald-400/30 bg-emerald-400/10 text-emerald-200" },
  claude: { label: "Claude", icon: "✺", className: "border-orange-400/30 bg-orange-400/10 text-orange-200" }
};

/** Displays platform-aware extraction controls, persisted tab state, image preview/filter grid, and export/bridge actions. */
export function PopupApp(): JSX.Element {
  const [status, setStatus] = useState<ExtractionStatus>("idle");
  const [platform, setPlatform] = useState<SupportedPlatform | null>(null);
  const [isDetectingPlatform, setIsDetectingPlatform] = useState(true);
  const [activeTabId, setActiveTabId] = useState<number | null>(null);
  const [activeTabUrl, setActiveTabUrl] = useState<string | undefined>(undefined);
  const [conversation, setConversation] = useState<Conversation | null>(null);
  const [standaloneImages, setStandaloneImages] = useState<TabStandaloneImage[]>([]);
  const [excludedImageIds, setExcludedImageIds] = useState<string[]>([]);
  const [includeImages, setIncludeImages] = useState(true);
  const [stagedAssets, setStagedAssets] = useState<StagedAssetSummary[]>([]);
  const [previewUrls, setPreviewUrls] = useState<Record<string, string>>({});
  const [hostPermissionsGranted, setHostPermissionsGranted] = useState(true);
  const [broadImagePermissionGranted, setBroadImagePermissionGranted] = useState(false);
  const [externalImageNotice, setExternalImageNotice] = useState<string | null>(null);
  const [permissionNotice, setPermissionNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selectedChunkIndex, setSelectedChunkIndex] = useState(0);
  const [bridgeStatus, setBridgeStatus] = useState<string | null>(null);
  const [isBridging, setIsBridging] = useState(false);
  const [isExportingPdf, setIsExportingPdf] = useState(false);

  const applyPersistedState = useCallback(async (persisted: TabPersistedState | null): Promise<void> => {
    if (!persisted) return;
    setConversation(persisted.conversation);
    setStandaloneImages(persisted.standaloneImages);
    setExcludedImageIds(persisted.excludedImageIds);
    setIncludeImages(persisted.options.includeImages);
    setSelectedChunkIndex(persisted.options.selectedChunkIndex);
    setStatus(persisted.conversation || persisted.standaloneImages.length > 0 ? "success" : "idle");

    const assetIds = new Set<string>();
    if (persisted.conversation) {
      for (const att of conversationAttachments(persisted.conversation.messages)) {
        if (att.assetId) assetIds.add(att.assetId);
      }
    }
    for (const img of persisted.standaloneImages) {
      if (img.assetId) assetIds.add(img.assetId);
    }

    if (assetIds.size > 0) {
      const records = await assetDb.getAssetsByIds([...assetIds]).catch(() => []);
      setStagedAssets(
        records.map((record) => ({
          id: record.id,
          convoId: record.convoId,
          turnIndex: record.turnIndex,
          filename: record.filename,
          mimeType: record.mimeType,
          transferMode: record.transferMode,
          createdAt: record.createdAt,
          sizeBytes: record.sizeBytes,
          ...(record.sourceUrl ? { sourceUrl: record.sourceUrl } : {})
        }))
      );
    } else {
      setStagedAssets([]);
    }
  }, []);

  useEffect(() => {
    let isCurrent = true;
    void assetDb.purgeExpiredAssets().catch((reason: unknown) => {
      console.debug("[ConvoSync] Popup TTL cleanup skipped", reason);
    });

    void hasRequiredHostPermissions().then((granted) => {
      if (isCurrent) setHostPermissionsGranted(granted);
    });
    void hasBroadImageHostPermission().then((granted) => {
      if (isCurrent) setBroadImagePermissionGranted(granted);
    });

    void chrome.tabs.query({ active: true, lastFocusedWindow: true })
      .then(async (tabs) => {
        const tab = tabs[0];
        if (!isCurrent) return;
        const tabId = tab?.id ?? null;
        setActiveTabId(tabId);
        setActiveTabUrl(tab?.url);
        setPlatform(tab?.url ? detectPlatform(tab.url) : null);

        if (tabId !== null) {
          const persisted = await getTabState(tabId);
          if (isCurrent && persisted) {
            await applyPersistedState(persisted);
          }
        }
      })
      .catch((reason: unknown) => {
        console.warn("[ConvoSync] Unable to inspect the active tab", reason);
        if (isCurrent) setPlatform(null);
      })
      .finally(() => { if (isCurrent) setIsDetectingPlatform(false); });

    return () => { isCurrent = false; };
  }, [applyPersistedState]);

  // Keep popup synchronized if context-menu captures or clears happen while popup is open.
  useEffect(() => {
    if (activeTabId === null || !chrome.storage?.onChanged) return;
    const expectedKey = tabStateKey(activeTabId);
    const listener = (changes: Record<string, chrome.storage.StorageChange>, areaName: string): void => {
      if (areaName !== "session" && areaName !== "local") return;
      const change = changes[expectedKey];
      if (!change) return;
      const next = (change.newValue as TabPersistedState | undefined) ?? null;
      if (!next) {
        setConversation(null);
        setStandaloneImages([]);
        setExcludedImageIds([]);
        setStagedAssets([]);
        setStatus("idle");
        return;
      }
      void applyPersistedState(next);
    };
    chrome.storage.onChanged.addListener(listener);
    return () => {
      chrome.storage.onChanged.removeListener(listener);
    };
  }, [activeTabId, applyPersistedState]);

  const exportFilterOptions = useMemo<ExportFilterOptions>(() => ({
    includeImages,
    excludedImageIds,
    standaloneImages
  }), [includeImages, excludedImageIds, standaloneImages]);

  const { included: includedAttachments, sanitizeOptions } = useMemo(
    () => resolveExportAttachments(conversation, exportFilterOptions),
    [conversation, exportFilterOptions]
  );

  const allAttachments = useMemo(
    () => (conversation ? conversationAttachments(conversation.messages) : []),
    [conversation]
  );

  const capturedImageCards = useMemo<CapturedImageCard[]>(() => {
    const excludedSet = new Set(excludedImageIds);
    const cards: CapturedImageCard[] = [];
    const seenKeys = new Set<string>();

    allAttachments.forEach((att, idx) => {
      if (!isImageAttachment(att)) return;
      const selectionKey = getAttachmentSelectionKey(att, idx);
      if (seenKeys.has(selectionKey)) return;
      seenKeys.add(selectionKey);
      const isExcluded = !includeImages || excludedSet.has(selectionKey) || (att.assetId ? excludedSet.has(att.assetId) : false);
      cards.push({
        selectionKey,
        filename: att.filename,
        url: att.url,
        ...(att.assetId ? { assetId: att.assetId } : {}),
        ...(att.sizeBytes !== undefined ? { sizeBytes: att.sizeBytes } : {}),
        ...(att.captureError ? { captureError: att.captureError } : {}),
        origin: "conversation",
        isIncluded: !isExcluded
      });
    });

    for (const img of standaloneImages) {
      const selectionKey = getStandaloneImageSelectionKey(img);
      if (seenKeys.has(selectionKey)) continue;
      seenKeys.add(selectionKey);
      const isExcluded = excludedSet.has(selectionKey) || (img.assetId ? excludedSet.has(img.assetId) : false);
      cards.push({
        selectionKey,
        filename: img.filename,
        url: img.url,
        ...(img.assetId ? { assetId: img.assetId } : {}),
        ...(img.sizeBytes !== undefined ? { sizeBytes: img.sizeBytes } : {}),
        ...(img.captureError ? { captureError: img.captureError } : {}),
        origin: "context-menu",
        isIncluded: !isExcluded
      });
    }

    return cards;
  }, [allAttachments, standaloneImages, excludedImageIds, includeImages]);

  // Load local Blob object URLs from ConvoSyncAssetsDB for thumbnail previews.
  useEffect(() => {
    let active = true;
    const createdUrls: string[] = [];
    const assetIds = [...new Set(capturedImageCards.map((card) => card.assetId).filter((id): id is string => Boolean(id)))];

    if (assetIds.length === 0) {
      setPreviewUrls({});
      return;
    }

    void assetDb.getAssetsByIds(assetIds)
      .then((records) => {
        if (!active) return;
        const map: Record<string, string> = {};
        for (const record of records) {
          if (record.transferMode === "file_upload" && record.blob.size > 0) {
            const objUrl = URL.createObjectURL(record.blob);
            createdUrls.push(objUrl);
            map[record.id] = objUrl;
          }
        }
        setPreviewUrls(map);
      })
      .catch(() => {
        if (active) setPreviewUrls({});
      });

    return () => {
      active = false;
      for (const url of createdUrls) {
        URL.revokeObjectURL(url);
      }
    };
  }, [capturedImageCards]);

  const markdown = useMemo(() => {
    if (conversation) return exportToMarkdown(conversation, exportFilterOptions);
    return "";
  }, [conversation, exportFilterOptions]);

  const estimatedTokens = useMemo(() => (conversation ? estimateTokens(conversation) : 0), [conversation]);
  const chunks = useMemo(() => (conversation ? smartChunk(conversation) : []), [conversation]);
  const selectedChunk = chunks[selectedChunkIndex] ?? chunks[0];

  const hasFailedImages = useMemo(
    () => includeImages && allAttachments.some((item) => isImageAttachment(item) && Boolean(item.captureError)),
    [allAttachments, includeImages]
  );

  const includedAssetIds = useMemo(
    () => includedAttachments.map((att) => att.assetId).filter((id): id is string => Boolean(id)),
    [includedAttachments]
  );

  const persistTabPatch = async (updater: (current: TabPersistedState) => TabPersistedState): Promise<void> => {
    if (activeTabId === null) return;
    await updateTabState(activeTabId, (current) => ({
      ...updater(current),
      ...(activeTabUrl ? { url: activeTabUrl } : {})
    })).catch((reason: unknown) => {
      console.debug("[ConvoSync] Unable to persist tab state", reason);
    });
  };

  const handleToggleIncludeImages = async (checked: boolean): Promise<void> => {
    setIncludeImages(checked);
    await persistTabPatch((current) => ({
      ...current,
      options: {
        ...current.options,
        includeImages: checked
      }
    }));
  };

  const handleToggleImageSelection = async (selectionKey: string): Promise<void> => {
    const nextExcluded = excludedImageIds.includes(selectionKey)
      ? excludedImageIds.filter((id) => id !== selectionKey)
      : [...excludedImageIds, selectionKey];
    setExcludedImageIds(nextExcluded);
    await persistTabPatch((current) => ({
      ...current,
      excludedImageIds: nextExcluded
    }));
  };

  const handleRemoveImage = async (card: CapturedImageCard): Promise<void> => {
    const nextStandalone = standaloneImages.filter(
      (img) => getStandaloneImageSelectionKey(img) !== card.selectionKey && img.id !== card.selectionKey
    );

    let nextConversation = conversation;
    if (conversation && card.origin === "conversation") {
      nextConversation = {
        ...conversation,
        messages: conversation.messages.map((msg) => ({
          ...msg,
          attachments: msg.attachments.filter((att, idx) => getAttachmentSelectionKey(att, idx) !== card.selectionKey)
        }))
      };
    }

    const nextExcluded = excludedImageIds.filter((id) => id !== card.selectionKey && id !== card.assetId);
    setStandaloneImages(nextStandalone);
    setConversation(nextConversation);
    setExcludedImageIds(nextExcluded);
    setStagedAssets((prev) => prev.filter((item) => item.id !== card.assetId));

    if (activeTabId !== null) {
      await persistTabPatch((current) => ({
        ...current,
        conversation: nextConversation,
        standaloneImages: nextStandalone,
        excludedImageIds: nextExcluded
      }));

      if (card.assetId) {
        const stillReferenced =
          nextStandalone.some((img) => img.assetId === card.assetId) ||
          Boolean(
            nextConversation &&
              conversationAttachments(nextConversation.messages).some((att) => att.assetId === card.assetId)
          );
        if (!stillReferenced) {
          await deleteUnsharedAssets([card.assetId], activeTabId).catch(() => {});
        }
      }

      if (chrome.action?.setBadgeText) {
        const badgeText = nextStandalone.length > 0 ? String(nextStandalone.length) : "";
        void chrome.action.setBadgeText({ tabId: activeTabId, text: badgeText }).catch(() => {});
      }
    }

    if (!nextConversation && nextStandalone.length === 0) {
      setStatus("idle");
    }
  };

  const handleClearTabState = async (): Promise<void> => {
    setError(null);
    setBridgeStatus(null);
    setExternalImageNotice(null);
    setConversation(null);
    setStandaloneImages([]);
    setExcludedImageIds([]);
    setStagedAssets([]);
    setSelectedChunkIndex(0);
    setStatus("idle");

    if (activeTabId !== null) {
      await clearTabState(activeTabId, { preserveOptions: true }).catch(() => {});
      if (chrome.action?.setBadgeText) {
        void chrome.action.setBadgeText({ tabId: activeTabId, text: "" }).catch(() => {});
      }
    }
  };

  const requestHostPermissionsFromGesture = async (): Promise<boolean> => {
    const result = await ensureHostPermissions(!hostPermissionsGranted);
    setHostPermissionsGranted(result.granted);
    setPermissionNotice(result.granted ? null : (result.error ?? "Host permissions are required to access AI platform CDNs."));
    return result.granted;
  };

  const allowExternalImageCapture = async (): Promise<void> => {
    const granted = await requestBroadImageHostPermission(!broadImagePermissionGranted);
    setBroadImagePermissionGranted(granted);
    if (granted) {
      setExternalImageNotice(null);
      await extractActiveConversation(true);
    } else {
      setExternalImageNotice("External image host permission was declined. It will prompt again on your next extraction.");
    }
  };

  const extractActiveConversation = async (skipBroadPrompt?: boolean): Promise<void> => {
    if (!platform || activeTabId === null) return;
    // Must run first in the click handler so Firefox preserves the user-gesture token.
    if (!hostPermissionsGranted) {
      const permissionsOk = await requestHostPermissionsFromGesture();
      if (!permissionsOk) return;
    }

    // Request optional external CDN permission whenever image extraction is enabled and not yet granted.
    if (includeImages && !skipBroadPrompt && !broadImagePermissionGranted) {
      const broadGranted = await requestBroadImageHostPermission(true);
      setBroadImagePermissionGranted(broadGranted);
      if (!broadGranted) {
        setExternalImageNotice("External image capture permission was declined; third-party web images may be skipped. Extract again to re-prompt.");
      } else {
        setExternalImageNotice(null);
      }
    }

    const extractStartedAt = Date.now();
    setStatus("loading");
    setError(null);
    setSelectedChunkIndex(0);
    setBridgeStatus(null);
    try {
      const response = await chrome.tabs.sendMessage<ExtensionRequest, ExtensionResponse>(activeTabId, {
        type: "CONVOSYNC_EXTRACT_ACTIVE_CONVERSATION",
        includeImages
      });
      if (!response.ok) throw new Error(response.error);

      const activeAssetIds = new Set(
        conversationAttachments(response.conversation.messages)
          .map((item) => item.assetId)
          .filter((id): id is string => Boolean(id))
      );
      const standaloneAssetIds = new Set(
        standaloneImages.map((img) => img.assetId).filter((id): id is string => Boolean(id))
      );

      // Only prune stale conversation-turn assets (`turnIndex >= 0`); preserve standalone context-menu captures.
      const existingAssets = await assetDb.getAssetSummariesByConvo(response.conversation.id);
      const orphanedIds = existingAssets
        .filter(
          (asset) =>
            asset.turnIndex >= 0 &&
            !standaloneAssetIds.has(asset.id) &&
            (!activeAssetIds.has(asset.id) || asset.createdAt < extractStartedAt)
        )
        .map((asset) => asset.id);
      if (orphanedIds.length > 0) {
        await deleteUnsharedAssets(orphanedIds, activeTabId).catch(() => {});
      }

      await chrome.storage.local.set({ lastConversation: response.conversation }).catch(() => {});

      const allTabAssetIds = [...new Set([...activeAssetIds, ...standaloneAssetIds])];
      const records = allTabAssetIds.length > 0 ? await assetDb.getAssetsByIds(allTabAssetIds) : [];
      const summaries: StagedAssetSummary[] = records.map((record) => ({
        id: record.id,
        convoId: record.convoId,
        turnIndex: record.turnIndex,
        filename: record.filename,
        mimeType: record.mimeType,
        transferMode: record.transferMode,
        createdAt: record.createdAt,
        sizeBytes: record.sizeBytes,
        ...(record.sourceUrl ? { sourceUrl: record.sourceUrl } : {})
      }));

      setConversation(response.conversation);
      setSelectedChunkIndex(0);
      setBridgeStatus(null);
      setStagedAssets(summaries);
      setStatus("success");

      await persistTabPatch((current) => ({
        ...current,
        conversation: response.conversation,
        url: response.conversation.sourceUrl || activeTabUrl,
        options: {
          ...current.options,
          includeImages,
          selectedChunkIndex: 0
        }
      }));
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
      setBridgeStatus("Markdown copied to clipboard.");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Unable to copy the conversation.");
      setStatus("error");
    }
  };

  const bridgeChunk = async (target: BridgeTarget): Promise<void> => {
    if (!conversation || !selectedChunk) return;
    const permissionsOk = await requestHostPermissionsFromGesture();
    if (!permissionsOk) return;

    setIsBridging(true);
    setError(null);
    const targetName = target === "claude" ? "Claude" : "ChatGPT";
    try {
      setBridgeStatus("Chunking conversation…");
      await nextPaint();
      const snapshot = preserveContext(conversation, sanitizeOptions);
      setBridgeStatus(`Formatting for ${targetName}…`);
      await nextPaint();
      const prompt = target === "claude"
        ? generateBridgePrompt(snapshot, selectedChunk, "claude", sanitizeOptions)
        : formatForTarget(
            generateBridgePrompt(snapshot, selectedChunk, "generic", sanitizeOptions),
            target,
            includedAttachments,
            sanitizeOptions
          );

      if (includedAssetIds.length > 0) {
        setBridgeStatus(`Injecting ${includedAssetIds.length} staged asset${includedAssetIds.length === 1 ? "" : "s"} into ${targetName}…`);
        await nextPaint();
      } else {
        setBridgeStatus(`Injecting Research Package into ${targetName}…`);
      }

      const response = await chrome.runtime.sendMessage<ExtensionRequest, BridgeInjectionResponse>({
        type: "CONVOSYNC_BRIDGE_INJECT",
        target,
        content: prompt,
        sourcePlatform: conversation.platform,
        conversationTitle: conversation.title,
        conversationId: conversation.id,
        attachments: includedAttachments,
        assetIds: includedAssetIds
      });

      if (!response.success) throw new Error(response.error ?? "Unable to bridge this segment.");

      const uploadedNote = response.uploadedFiles.length > 0
        ? `${response.uploadedFiles.length} file${response.uploadedFiles.length === 1 ? "" : "s"} uploaded (${response.injectionStrategy === "clipboard_paste" ? "paste fallback" : "file input"}). `
        : "";
      const timeoutNote = response.uploadWaitTimedOut
        ? " Upload indicator timed out; verify attachment chips before sending."
        : "";
      const failureNote = response.failed.length > 0
        ? ` ${response.failed.length} asset${response.failed.length === 1 ? "" : "s"} could not be transferred (${response.failed.join(", ")}).`
        : "";
      const warningNote = response.error ? ` Note: ${response.error}` : "";

      setBridgeStatus(
        `${uploadedNote}${
          response.method === "clipboard"
            ? `Copied prompt to clipboard! Paste into ${targetName}.`
            : `Research Package inserted into ${targetName}.`
        }${timeoutNote}${failureNote}${warningNote}`
      );
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Unable to bridge this segment.");
      setBridgeStatus(null);
    } finally {
      setIsBridging(false);
    }
  };

  const downloadPdf = async (): Promise<void> => {
    if (!conversation && standaloneImages.length === 0) return;
    setIsExportingPdf(true);
    setError(null);
    try {
      const stagedRecords = includedAssetIds.length > 0 ? await assetDb.getAssetsByIds(includedAssetIds) : [];
      const baseName = conversation ? safeFilename(conversation.title) : "convosync-images";
      const pdfBlob = await exportToPdf({
        conversation,
        standaloneImages,
        stagedRecords,
        options: exportFilterOptions
      });
      await downloadBlobAsFile(pdfBlob, `${baseName}.pdf`);
      setBridgeStatus("PDF download started.");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Unable to generate PDF.");
    } finally {
      setIsExportingPdf(false);
    }
  };

  const handleChunkSelectionChange = async (nextIndex: number): Promise<void> => {
    setSelectedChunkIndex(nextIndex);
    await persistTabPatch((current) => ({
      ...current,
      options: {
        ...current.options,
        selectedChunkIndex: nextIndex
      }
    }));
  };

  const platformDetail = platform ? PLATFORM_DETAILS[platform] : null;
  const canExtract = platform !== null && activeTabId !== null && status !== "loading" && !isDetectingPlatform;
  const hasPersistedData = conversation !== null || standaloneImages.length > 0 || excludedImageIds.length > 0;
  const nonImageAttachments = useMemo(
    () => allAttachments.filter((att) => !isImageAttachment(att)),
    [allAttachments]
  );
  const includedImageCount = useMemo(
    () => capturedImageCards.filter((card) => card.isIncluded).length,
    [capturedImageCards]
  );

  const brandIconUrl =
    typeof chrome !== "undefined" && chrome.runtime?.getURL
      ? chrome.runtime.getURL("icons/icon-48.png")
      : "icons/icon-48.png";

  return (
    <main className="w-[390px] max-w-full bg-slate-950 p-4 text-slate-100">
      <header className="mb-3 flex items-start justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <img
            src={brandIconUrl}
            alt="ConvoSync logo"
            className="h-8 w-8 shrink-0 rounded-full object-contain"
          />
          <div>
            <h1 className="text-lg font-semibold tracking-tight">ConvoSync</h1>
            <p className="text-xs text-slate-400">AI Conversation & Asset Bridge</p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          {hasPersistedData && (
            <button
              type="button"
              className="rounded border border-slate-700 bg-slate-900 px-2 py-1 text-[10px] font-semibold text-slate-300 transition hover:border-rose-400/40 hover:bg-rose-500/10 hover:text-rose-200"
              onClick={() => void handleClearTabState()}
              title="Clear stored extraction and images for this tab"
            >
              Clear / Reset
            </button>
          )}
          {isDetectingPlatform ? (
            <span className="animate-pulse rounded-full border border-slate-700 px-2 py-1 text-[10px] text-slate-400">DETECTING</span>
          ) : platformDetail ? (
            <span className={`rounded-full border px-2 py-1 text-[10px] font-semibold ${platformDetail.className}`}>
              {platformDetail.icon} {platformDetail.label.toUpperCase()}
            </span>
          ) : (
            <span className="rounded-full border border-slate-700 bg-slate-800 px-2 py-1 text-[10px] font-semibold text-slate-300">UNSUPPORTED</span>
          )}
        </div>
      </header>

      {(!hostPermissionsGranted || permissionNotice) && (
        <div role="status" className="mb-3 rounded-md border border-amber-400/30 bg-amber-400/10 p-2.5 text-xs leading-5 text-amber-100">
          <p>
            {permissionNotice ??
              "Firefox requires permission to access ChatGPT, Claude, and asset CDNs before extracting or transferring files."}
          </p>
          <button
            type="button"
            className="mt-2 rounded border border-amber-300/40 bg-amber-400/20 px-2.5 py-1 text-[11px] font-semibold text-amber-50 hover:bg-amber-400/30"
            onClick={() => void requestHostPermissionsFromGesture()}
          >
            Grant site permissions
          </button>
        </div>
      )}

      {!isDetectingPlatform && !platform && (
        <p className="mb-3 rounded-md border border-amber-400/20 bg-amber-400/10 p-2.5 text-xs leading-5 text-amber-100">
          Open a supported AI platform to extract conversations.
        </p>
      )}

      <div className="mb-2.5 flex items-center justify-between rounded-md border border-slate-800 bg-slate-900/60 px-2.5 py-2">
        <label htmlFor="include-images-toggle" className="flex cursor-pointer items-center gap-2 text-xs text-slate-200">
          <input
            id="include-images-toggle"
            type="checkbox"
            checked={includeImages}
            onChange={(event) => void handleToggleIncludeImages(event.target.checked)}
            className="h-3.5 w-3.5 rounded border-slate-600 bg-slate-900 text-indigo-500 focus:ring-indigo-400"
          />
          <span className="font-medium">Include Images</span>
        </label>
        <span className="text-[10px] text-slate-400">
          {includeImages ? "Download & bundle images" : "Text & files only"}
        </span>
      </div>

      <button
        type="button"
        className="primary-button flex items-center justify-center gap-2 transition-all disabled:cursor-not-allowed"
        onClick={() => void extractActiveConversation()}
        disabled={!canExtract}
      >
        {status === "loading" && <span aria-hidden="true" className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-white/30 border-t-white" />}
        {status === "loading"
          ? "Extracting & staging assets…"
          : conversation
            ? `Re-extract ${platformDetail?.label ?? ""} conversation`.trim()
            : platformDetail
              ? `Extract ${platformDetail.label} conversation`
              : "Extract conversation"}
      </button>

      {externalImageNotice && !broadImagePermissionGranted && includeImages && (
        <div role="status" className="mt-2.5 rounded-md border border-amber-400/30 bg-amber-400/10 p-2 text-[11px] text-amber-100">
          <p>{externalImageNotice}</p>
          <button
            type="button"
            className="mt-1.5 rounded border border-amber-300/40 bg-amber-400/20 px-2 py-1 font-semibold text-amber-50 hover:bg-amber-400/30"
            onClick={() => void allowExternalImageCapture()}
          >
            Allow external image capture
          </button>
        </div>
      )}

      {error && (
        <div role="alert" className="mt-3 rounded-md border border-rose-500/20 bg-rose-500/10 p-2.5 text-xs text-rose-100">
          <p>{error}</p>
          {platform && <button type="button" className="mt-2 font-semibold text-rose-200 underline underline-offset-2" onClick={() => void extractActiveConversation()}>Retry extraction</button>}
        </div>
      )}

      {capturedImageCards.length > 0 && (
        <section className="mt-3 rounded-lg border border-slate-800 bg-slate-900/60 p-2.5">
          <div className="mb-2 flex items-center justify-between">
            <h2 className="text-xs font-semibold text-slate-200">
              Captured Images ({includedImageCount}/{capturedImageCards.length} included)
            </h2>
            {!includeImages && (
              <span className="text-[10px] text-amber-300">Images excluded by toggle</span>
            )}
          </div>
          <div className="grid max-h-48 grid-cols-2 gap-2 overflow-y-auto pr-0.5">
            {capturedImageCards.map((card) => {
              const previewUrl = card.assetId ? previewUrls[card.assetId] : undefined;
              return (
                <div
                  key={card.selectionKey}
                  className={`relative flex flex-col overflow-hidden rounded-md border p-1.5 text-[11px] transition ${
                    card.isIncluded
                      ? "border-slate-700 bg-slate-950/70 text-slate-200"
                      : "border-slate-800 bg-slate-950/30 text-slate-500 opacity-60"
                  }`}
                >
                  <div className="mb-1.5 flex items-center justify-between gap-1">
                    <label className="flex cursor-pointer items-center gap-1.5 truncate">
                      <input
                        type="checkbox"
                        checked={card.isIncluded}
                        disabled={card.origin === "conversation" && !includeImages}
                        onChange={() => void handleToggleImageSelection(card.selectionKey)}
                        className="h-3 w-3 rounded border-slate-600 bg-slate-900 text-indigo-500"
                      />
                      <span className="truncate font-medium" title={card.filename}>{card.filename}</span>
                    </label>
                    <button
                      type="button"
                      aria-label={`Remove ${card.filename}`}
                      onClick={() => void handleRemoveImage(card)}
                      className="shrink-0 rounded px-1 text-slate-400 hover:bg-rose-500/20 hover:text-rose-200"
                      title="Remove image"
                    >
                      ×
                    </button>
                  </div>
                  <div className="flex h-20 items-center justify-center overflow-hidden rounded bg-slate-900">
                    {previewUrl ? (
                      <img src={previewUrl} alt={card.filename} className="h-full w-full object-contain" />
                    ) : (
                      <span className="px-2 text-center text-[10px] text-slate-400">
                        {card.captureError ? "⚠ Capture failed" : "Preview unavailable"}
                      </span>
                    )}
                  </div>
                  <div className="mt-1 flex items-center justify-between gap-1 text-[10px] text-slate-400">
                    <span>{card.origin === "context-menu" ? "Right-click" : "Turn"}</span>
                    <span>{card.sizeBytes !== undefined ? formatBytes(card.sizeBytes) : "Unstaged"}</span>
                  </div>
                </div>
              );
            })}
          </div>
          {!conversation && (
            <div className="mt-2.5 border-t border-slate-800 pt-2.5">
              <button
                type="button"
                className="primary-button flex items-center justify-center gap-2"
                disabled={isExportingPdf}
                onClick={() => void downloadPdf()}
              >
                {isExportingPdf ? "Generating PDF…" : "Download PDF"}
              </button>
            </div>
          )}
        </section>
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

          {(nonImageAttachments.length > 0 || stagedAssets.length > 0 || hasFailedImages) && (
            <details className="mb-3 rounded-md border border-emerald-400/20 bg-emerald-400/5 p-2.5 text-xs" open>
              <summary className="cursor-pointer font-medium text-emerald-100">
                📎 {includedAssetIds.length} active staged · {includedAttachments.length} included
              </summary>
              <StagedAssetsList stagedAssets={stagedAssets} attachments={nonImageAttachments} />
              {hasFailedImages && !broadImagePermissionGranted && !externalImageNotice && (
                <div className="mt-2 rounded border border-amber-400/30 bg-amber-400/10 p-2 text-[11px] text-amber-100">
                  <p>Some external web images (NASA, Wikimedia, Bing, etc.) were blocked by CORS/permissions.</p>
                  <button
                    type="button"
                    className="mt-1.5 rounded border border-amber-300/40 bg-amber-400/20 px-2 py-1 font-semibold text-amber-50 hover:bg-amber-400/30"
                    onClick={() => void allowExternalImageCapture()}
                  >
                    Allow external image capture
                  </button>
                </div>
              )}
            </details>
          )}

          <div className="max-h-56 space-y-2 overflow-y-auto pr-1">
            {conversation.messages.slice(0, 5).map((message) => <MessagePreview key={message.id} message={message} />)}
            {conversation.messages.length > 5 && <p className="px-1 text-center text-[11px] text-slate-500">+ {conversation.messages.length - 5} more messages</p>}
          </div>

          <section className="mt-4 rounded-lg border border-slate-800 bg-slate-900/50 p-3">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-300">Bridge to</h3>
            <p className="mt-1 text-xs text-slate-400">Inject staged files, XML bundles, and context into another AI tab.</p>
            {chunks.length > 1 && (
              <div className="mt-3 rounded-md bg-slate-950/70 p-2">
                <p className="text-xs font-medium text-slate-200">This conversation is split into {chunks.length} segments</p>
                <label className="mt-2 block text-[11px] text-slate-400" htmlFor="chunk-selector">Segment to bridge</label>
                <select id="chunk-selector" value={selectedChunk.index} onChange={(event) => void handleChunkSelectionChange(Number(event.target.value))} className="mt-1 w-full rounded border border-slate-700 bg-slate-900 px-2 py-1.5 text-xs text-slate-100">
                  {chunks.map((chunk) => <option key={chunk.id} value={chunk.index}>Segment {chunk.index + 1} · ~{chunk.tokenEstimate.toLocaleString()} tokens</option>)}
                </select>
                {selectedChunk && <p className="mt-2 text-[11px] leading-4 text-slate-400">{selectedChunk.summary}</p>}
              </div>
            )}
            <div className="mt-3 grid grid-cols-2 gap-2">
              <button type="button" className="secondary-button" disabled={isBridging} onClick={() => void bridgeChunk("chatgpt")}>✦ ChatGPT</button>
              <button type="button" className="secondary-button" disabled={isBridging} onClick={() => void bridgeChunk("claude")}>✺ Claude</button>
            </div>
          </section>

          <div className="mt-3">
            <button
              type="button"
              className="primary-button flex items-center justify-center gap-2"
              disabled={isExportingPdf}
              onClick={() => void downloadPdf()}
            >
              {isExportingPdf && <span aria-hidden="true" className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-white/30 border-t-white" />}
              {isExportingPdf ? "Generating PDF…" : "Download PDF"}
            </button>
          </div>

          {bridgeStatus && <p role="status" className="mt-3 rounded-md bg-emerald-400/10 p-2 text-xs text-emerald-200">{isBridging && <span className="mr-2 inline-block h-3 w-3 animate-spin rounded-full border-2 border-emerald-100/30 border-t-emerald-100" />}{bridgeStatus}</p>}
        </section>
      )}

      {!conversation && standaloneImages.length === 0 && !error && !isDetectingPlatform && platform && (
        <p className="mt-4 text-xs leading-5 text-slate-400">
          The extraction reads only the conversation already visible in this tab, or right-click any image on the page to add it individually.
        </p>
      )}
    </main>
  );
}

function StagedAssetsList({
  stagedAssets,
  attachments
}: {
  stagedAssets: StagedAssetSummary[];
  attachments: Attachment[];
}): JSX.Element {
  const nonImageStaged = stagedAssets.filter((asset) => !asset.mimeType.toLowerCase().startsWith("image/"));
  const failed = attachments.filter((item) => Boolean(item.captureError));
  const uiOnly = attachments.filter(
    (item) => !item.assetId && !item.captureError && item.url === "downloadable via source UI"
  );
  if (nonImageStaged.length === 0 && uiOnly.length === 0 && failed.length === 0) {
    return <p className="mt-1.5 text-[11px] text-slate-400">All staged images are displayed in the preview grid above.</p>;
  }
  return (
    <div className="mt-2 max-h-28 space-y-1.5 overflow-auto text-slate-300">
      {nonImageStaged.length > 0 && (
        <ul className="space-y-1">
          {nonImageStaged.map((asset) => (
            <li key={asset.id} className="flex items-center justify-between gap-2 truncate">
              <span className="truncate">{asset.filename}</span>
              <span className="shrink-0 rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-emerald-300">
                {formatBytes(asset.sizeBytes)}
              </span>
            </li>
          ))}
        </ul>
      )}
      {uiOnly.length > 0 && (
        <ul className="space-y-1 border-t border-slate-800 pt-1 text-slate-400">
          {uiOnly.map((item) => (
            <li key={`ui-${item.filename}`} className="truncate">
              📎 {item.filename} — Download via source UI (no direct CDN URL exposed)
            </li>
          ))}
        </ul>
      )}
      {failed.length > 0 && (
        <ul className="space-y-1 border-t border-slate-800 pt-1 text-amber-200">
          {failed.map((item) => (
            <li key={`${item.filename}-${item.url}`} className="truncate">
              ⚠ {item.filename}: {item.captureError}
            </li>
          ))}
        </ul>
      )}
    </div>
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
  return platform === "chatgpt" ? "ChatGPT" : platform === "claude" ? "Claude" : "Unknown platform";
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

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function nextPaint(): Promise<void> {
  return new Promise((resolve) => window.requestAnimationFrame(() => resolve()));
}

export { defaultTabOptions };
