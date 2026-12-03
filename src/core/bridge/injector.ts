import { blobToBase64 } from "../attachments";
import { formatResearchPackage } from "../engine/formatter";
import type { TargetPlatform } from "../messages";
import type { Attachment } from "../models";
import { assetDb, type FileUploadAssetRecord, type StagedAssetRecord } from "../storage/asset-db";

export type BridgeTarget = TargetPlatform;

/** Result of attempting to inject files and prompt context into a target LLM tab. */
export interface InjectionResult {
  success: boolean;
  method: "injected" | "clipboard";
  error?: string;
  uploadedFiles: string[];
  downloaded: string[];
  failed: string[];
  injectionStrategy?: "file_input" | "clipboard_paste" | "text_only";
  uploadWaitTimedOut?: boolean;
}

/** Data needed to build and inject a staged Research Package into a target AI platform. */
export interface ResearchPackageInput {
  conversationContent: string;
  sourcePlatform: string;
  conversationTitle: string;
  conversationId: string;
  attachments: Attachment[];
  assetIds?: string[];
}

interface SerializedFilePayload {
  filename: string;
  mimeType: string;
  base64: string;
}

interface PageInjectionOutcome {
  promptInjected: boolean;
  strategyUsed: "file_input" | "clipboard_paste" | "text_only";
  uploadedFiles: string[];
  failedFiles: string[];
  uploadTimedOut: boolean;
  error?: string;
}

/** Returns whether a URL belongs to the requested bridge target (`chatgpt` or `claude`). */
export function isTargetPageSupported(url: string, target: BridgeTarget): boolean {
  try {
    const parsed = new URL(url);
    if (target === "chatgpt") {
      return parsed.hostname === "chatgpt.com" || parsed.hostname === "chat.openai.com";
    }
    return parsed.hostname === "claude.ai" || parsed.hostname.endsWith(".claude.ai");
  } catch {
    return false;
  }
}

/**
 * Stage 3: Retrieves staged assets from `ConvoSyncAssetsDB`, injects `file_upload` Files into
 * the target platform (`<input type="file">` primary strategy + `ClipboardEvent('paste')` fallback),
 * waits via `MutationObserver` until uploads finish, and injects the conversation prompt text.
 */
export async function injectIntoTarget(
  tabId: number,
  researchPackage: ResearchPackageInput,
  target: BridgeTarget
): Promise<InjectionResult> {
  if (!researchPackage.conversationContent.trim()) {
    return {
      success: false,
      method: "clipboard",
      error: "There is no bridge content to send.",
      uploadedFiles: [],
      downloaded: [],
      failed: []
    };
  }

  // Enforce 24h TTL cleanup before retrieving staged assets.
  await assetDb.purgeExpiredAssets().catch((error: unknown) => {
    console.warn("[ConvoSync] Asset TTL cleanup warning before injection", error);
  });

  const stagedAssets: StagedAssetRecord[] =
    researchPackage.assetIds && researchPackage.assetIds.length > 0
      ? await assetDb.getAssetsByIds(researchPackage.assetIds)
      : await assetDb.getAssetsByConvo(researchPackage.conversationId);

  const fileAssets = stagedAssets.filter(
    (asset): asset is FileUploadAssetRecord => asset.transferMode === "file_upload"
  );

  const serializedFiles: SerializedFilePayload[] = [];
  const failed: string[] = [];

  for (const asset of fileAssets) {
    try {
      const base64 = await blobToBase64(asset.blob);
      serializedFiles.push({
        filename: asset.filename,
        mimeType: asset.mimeType,
        base64
      });
    } catch (error) {
      console.warn("[ConvoSync] Failed to serialize staged Blob for injection", {
        filename: asset.filename,
        error
      });
      failed.push(asset.filename);
    }
  }

  // Record any attachments that reported capture failures during Stage 1.
  for (const attachment of researchPackage.attachments) {
    if (attachment.captureError && !failed.includes(attachment.filename)) {
      failed.push(attachment.filename);
    }
  }

  const packageFolder = `~/Downloads/ConvoSync/${researchPackage.conversationId}`;
  const content = formatResearchPackage(researchPackage.conversationContent, {
    sourcePlatform: researchPackage.sourcePlatform,
    conversationTitle: researchPackage.conversationTitle,
    targetPlatform: target,
    packageFolder,
    attachments: researchPackage.attachments,
    downloaded: [],
    failed,
    uploadedFiles: serializedFiles.map((item) => item.filename)
  });

  try {
    const [execution] = await chrome.scripting.executeScript({
      target: { tabId },
      args: [content, target, serializedFiles],
      func: injectAssetsAndPromptInPage
    });

    const outcome = execution?.result as PageInjectionOutcome | undefined;
    if (outcome?.promptInjected) {
      return {
        success: true,
        method: "injected",
        uploadedFiles: outcome.uploadedFiles,
        downloaded: [],
        failed: [...failed, ...outcome.failedFiles],
        injectionStrategy: outcome.strategyUsed,
        uploadWaitTimedOut: outcome.uploadTimedOut,
        ...(outcome.error ? { error: outcome.error } : {})
      };
    }

    if (outcome?.error) {
      console.warn("[ConvoSync] Target page reported injection error", outcome.error);
    }
  } catch (error) {
    console.warn("[ConvoSync] Target scripting injection failed", error);
  }

  // Fallback: copy prompt text to clipboard if the composer DOM selector was missing.
  try {
    const [copied] = await chrome.scripting.executeScript({
      target: { tabId },
      args: [content],
      func: async (value: string): Promise<boolean> => {
        try {
          await navigator.clipboard.writeText(value);
          return true;
        } catch {
          const textarea = document.createElement("textarea");
          textarea.value = value;
          textarea.style.position = "fixed";
          textarea.style.opacity = "0";
          document.body.append(textarea);
          textarea.select();
          const success = document.execCommand("copy");
          textarea.remove();
          return success;
        }
      }
    });

    if (copied?.result) {
      return {
        success: true,
        method: "clipboard",
        uploadedFiles: [],
        downloaded: [],
        failed: [...failed, ...serializedFiles.map((item) => item.filename)],
        injectionStrategy: "text_only"
      };
    }

    return {
      success: false,
      method: "clipboard",
      error: "Could not locate a target composer or copy the bridge content.",
      uploadedFiles: [],
      downloaded: [],
      failed: [...failed, ...serializedFiles.map((item) => item.filename)]
    };
  } catch (error) {
    return {
      success: false,
      method: "clipboard",
      error: error instanceof Error ? error.message : "Target injection and clipboard fallback failed.",
      uploadedFiles: [],
      downloaded: [],
      failed: [...failed, ...serializedFiles.map((item) => item.filename)]
    };
  }
}

/**
 * Self-contained function serialized by MV3 `chrome.scripting.executeScript` into the target tab.
 * Cannot reference module-level imports.
 */
async function injectAssetsAndPromptInPage(
  promptText: string,
  platform: BridgeTarget,
  serializedFiles: SerializedFilePayload[]
): Promise<PageInjectionOutcome> {
  const UPLOAD_TIMEOUT_MS = 20_000;
  const INITIAL_SETTLE_MS = 350;
  const QUIET_SETTLE_MS = 900;

  const base64ToUint8Array = (base64: string): Uint8Array => {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  };

  const reconstructFile = (payload: SerializedFilePayload): File => {
    const bytes = base64ToUint8Array(payload.base64);
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const blob = new Blob([copy.buffer], { type: payload.mimeType || "application/octet-stream" });
    return new File([blob], payload.filename, {
      type: payload.mimeType || "application/octet-stream",
      lastModified: Date.now()
    });
  };

  const findPromptEditor = (): HTMLElement | null => {
    const selectorsByPlatform: Record<BridgeTarget, string[]> = {
      chatgpt: [
        "#prompt-textarea",
        "div.ProseMirror[contenteditable='true']",
        "[contenteditable='true'][role='textbox']",
        "textarea[data-id='root']",
        "textarea"
      ],
      claude: [
        "div.ProseMirror[contenteditable='true']",
        "[contenteditable='true'][role='textbox']",
        "textarea[data-testid='chat-input']",
        "textarea[placeholder]"
      ]
    };

    for (const selector of selectorsByPlatform[platform]) {
      const candidate = document.querySelector<HTMLElement>(selector);
      if (candidate && isVisibleOrFocusable(candidate)) return candidate;
    }
    return null;
  };

  const isVisibleOrFocusable = (el: HTMLElement): boolean => {
    const style = window.getComputedStyle(el);
    return style.display !== "none" && style.visibility !== "hidden";
  };

  const findComposerContainer = (editor: HTMLElement | null): HTMLElement => {
    if (editor) {
      const form = editor.closest<HTMLElement>("form");
      if (form) return form;
      const main = editor.closest<HTMLElement>("main");
      if (main) return main;
    }
    return document.body;
  };

  const findTargetFileInput = (files: File[], container: HTMLElement): HTMLInputElement | null => {
    const allImages = files.every((file) => file.type.startsWith("image/"));
    const candidates = [
      ...Array.from(container.querySelectorAll<HTMLInputElement>("input[type='file']")),
      ...Array.from(document.querySelectorAll<HTMLInputElement>("input[type='file']"))
    ];
    const unique = [...new Set(candidates)].filter((input) => !input.disabled);
    if (unique.length === 0) return null;

    const scored = unique
      .filter((input) => !input.closest("[role='dialog']"))
      .map((input) => {
        let score = 0;
        const accept = (input.getAttribute("accept") ?? "").toLowerCase();
        if (container.contains(input)) score += 10;
        if (input.multiple || files.length === 1) score += 5;
        if (!accept || accept === "*/*") {
          score += 4;
        } else if (allImages && accept.includes("image")) {
          score += 6;
        } else if (!allImages && accept.includes("image") && !accept.includes(".pdf") && !accept.includes("*")) {
          score -= 10;
        }
        return { input, score };
      })
      .sort((a, b) => b.score - a.score);

    return scored[0]?.score !== undefined && scored[0].score >= 0 ? scored[0].input : unique[0] ?? null;
  };

  const injectViaFileInput = (input: HTMLInputElement, files: File[]): boolean => {
    const batches = input.multiple || files.length === 1 ? [files] : files.map((file) => [file]);
    for (const batch of batches) {
      const dataTransfer = new DataTransfer();
      for (const file of batch) {
        dataTransfer.items.add(file);
      }
      input.files = dataTransfer.files;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
    }
    return true;
  };

  const injectViaClipboardPaste = (
    editor: HTMLElement,
    files: File[]
  ): { ok: boolean; reason?: string } => {
    try {
      if (typeof DataTransfer === "undefined" || typeof ClipboardEvent === "undefined") {
        return {
          ok: false,
          reason: "Synthetic ClipboardEvent paste is unsupported in this browser; please attach files manually."
        };
      }

      editor.focus();
      const dataTransfer = new DataTransfer();
      for (const file of files) {
        dataTransfer.items.add(file);
      }

      const pasteEvent = new ClipboardEvent("paste", {
        bubbles: true,
        cancelable: true,
        clipboardData: dataTransfer
      });

      // Chrome and Firefox handle synthetic ClipboardEvent.clipboardData differently;
      // patch via defineProperty if empty, and detect if the browser still blocks file transfer.
      if (!pasteEvent.clipboardData || pasteEvent.clipboardData.files.length === 0) {
        try {
          Object.defineProperty(pasteEvent, "clipboardData", {
            value: dataTransfer,
            configurable: true
          });
        } catch {
          return {
            ok: false,
            reason:
              "Browser blocked attaching files via synthetic clipboard paste (no mounted <input type=\"file\"> found). Please upload the staged files manually."
          };
        }
      }

      if (!pasteEvent.clipboardData || pasteEvent.clipboardData.files.length === 0) {
        return {
          ok: false,
          reason:
            "Browser stripped file data from synthetic clipboard paste (no mounted <input type=\"file\"> found). Please upload the staged files manually."
        };
      }

      editor.dispatchEvent(pasteEvent);
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        reason:
          error instanceof Error
            ? `Synthetic clipboard paste failed (${error.message}). Please upload the staged files manually.`
            : "Synthetic clipboard paste failed. Please upload the staged files manually."
      };
    }
  };

  const findSendButton = (container: HTMLElement): HTMLButtonElement | null => {
    const selectors = [
      "button[data-testid='send-button']",
      "button[data-testid*='send']",
      "button[aria-label*='Send' i]",
      "button.send-button",
      "button[mattooltip*='Send' i]",
      "button[type='submit']"
    ];
    for (const selector of selectors) {
      const btn = container.querySelector<HTMLButtonElement>(selector) ?? document.querySelector<HTMLButtonElement>(selector);
      if (btn) return btn;
    }
    return null;
  };

  const countActiveUploadIndicators = (container: HTMLElement): number => {
    const indicatorSelectors = [
      "[role='progressbar']",
      "progress",
      "[aria-busy='true']",
      "[data-testid*='upload-progress']",
      "[data-testid*='spinner']",
      ".animate-spin",
      "[class*='uploading']",
      "[class*='upload-progress']"
    ];
    return container.querySelectorAll(indicatorSelectors.join(", ")).length;
  };

  const hasAttachmentPreviewNodes = (container: HTMLElement): boolean => {
    const previewSelectors = [
      "[data-testid*='attachment']",
      "[data-testid*='file']",
      "[class*='attachment']",
      "[class*='file-preview']",
      "[class*='image-preview']",
      "img[src^='blob:']",
      "img[src^='data:']"
    ];
    return container.querySelectorAll(previewSelectors.join(", ")).length > 0;
  };

  /**
   * Upload Synchronization Guard: observes composer DOM mutations until active upload
   * progress indicators clear and the Send button becomes enabled (or previews stabilize).
   */
  const waitForUploadsToFinish = (container: HTMLElement): Promise<{ timedOut: boolean }> => {
    return new Promise((resolve) => {
      let settled = false;
      let sawActiveUpload = countActiveUploadIndicators(container) > 0;
      let lastMutationAt = Date.now();
      const startedAt = Date.now();

      const finish = (timedOut: boolean): void => {
        if (settled) return;
        settled = true;
        observer.disconnect();
        window.clearInterval(pollTimer);
        window.clearTimeout(timeoutTimer);
        resolve({ timedOut });
      };

      const checkReady = (): void => {
        const elapsed = Date.now() - startedAt;
        const activeIndicators = countActiveUploadIndicators(container);
        if (activeIndicators > 0) {
          sawActiveUpload = true;
          return;
        }
        if (elapsed < INITIAL_SETTLE_MS) return;

        const sendBtn = findSendButton(container);
        const sendEnabled = Boolean(
          sendBtn && !sendBtn.disabled && sendBtn.getAttribute("aria-disabled") !== "true"
        );
        const previewsPresent = hasAttachmentPreviewNodes(container);
        const quietElapsed = Date.now() - lastMutationAt;

        if (sendEnabled && (sawActiveUpload || previewsPresent || quietElapsed >= QUIET_SETTLE_MS)) {
          finish(false);
          return;
        }

        if (previewsPresent && quietElapsed >= QUIET_SETTLE_MS * 2) {
          finish(false);
        }
      };

      const observer = new MutationObserver(() => {
        lastMutationAt = Date.now();
        if (countActiveUploadIndicators(container) > 0) {
          sawActiveUpload = true;
        }
        checkReady();
      });

      observer.observe(container, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["disabled", "aria-disabled", "aria-busy", "class", "style"]
      });

      const pollTimer = window.setInterval(checkReady, 200);
      const timeoutTimer = window.setTimeout(() => finish(true), UPLOAD_TIMEOUT_MS);
    });
  };

  const setEditorPromptText = (editor: HTMLElement, value: string): void => {
    editor.focus();
    if (editor instanceof HTMLTextAreaElement || editor instanceof HTMLInputElement) {
      const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(editor), "value");
      descriptor?.set?.call(editor, value);
    } else {
      editor.textContent = value;
    }
    editor.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: value }));
    editor.dispatchEvent(new Event("change", { bubbles: true }));
  };

  const editor = findPromptEditor();
  if (!editor) {
    return {
      promptInjected: false,
      strategyUsed: "text_only",
      uploadedFiles: [],
      failedFiles: serializedFiles.map((file) => file.filename),
      uploadTimedOut: false,
      error: `Could not locate the ${platform} prompt editor.`
    };
  }

  const composerContainer = findComposerContainer(editor);
  const files = serializedFiles.map(reconstructFile);
  let strategyUsed: PageInjectionOutcome["strategyUsed"] = "text_only";
  const uploadedFiles: string[] = [];
  const failedFiles: string[] = [];
  let uploadTimedOut = false;
  let fallbackError: string | undefined;

  if (files.length > 0) {
    const fileInput = findTargetFileInput(files, composerContainer);
    if (fileInput) {
      injectViaFileInput(fileInput, files);
      strategyUsed = "file_input";
      uploadedFiles.push(...files.map((file) => file.name));

      const waitResult = await waitForUploadsToFinish(composerContainer);
      uploadTimedOut = waitResult.timedOut;
    } else {
      const pasteResult = injectViaClipboardPaste(editor, files);
      if (pasteResult.ok) {
        strategyUsed = "clipboard_paste";
        uploadedFiles.push(...files.map((file) => file.name));

        const waitResult = await waitForUploadsToFinish(composerContainer);
        uploadTimedOut = waitResult.timedOut;
      } else {
        strategyUsed = "text_only";
        failedFiles.push(...files.map((file) => file.name));
        fallbackError = pasteResult.reason;
      }
    }
  }

  setEditorPromptText(editor, promptText);

  return {
    promptInjected: true,
    strategyUsed,
    uploadedFiles,
    failedFiles,
    uploadTimedOut,
    ...(fallbackError ? { error: fallbackError } : {})
  };
}
