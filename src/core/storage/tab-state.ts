import { conversationAttachments } from "../attachments";
import type { Attachment, Conversation } from "../models";
import { assetDb } from "./asset-db";

export interface TabExtractedOptions {
  includeImages: boolean;
  copyFormat: "claude" | "markdown";
  selectedChunkIndex: number;
}

export interface TabStandaloneImage {
  id: string;
  filename: string;
  mimeType: string;
  url: string;
  sourceUrl?: string;
  assetId?: string;
  sizeBytes?: number;
  captureError?: string;
  addedAt: string;
}

export interface TabPersistedState {
  tabId: number;
  url?: string;
  conversation: Conversation | null;
  standaloneImages: TabStandaloneImage[];
  excludedImageIds: string[];
  options: TabExtractedOptions;
  updatedAt: string;
}

const TAB_STATE_PREFIX = "tabState:";

export function tabStateKey(tabId: number): string {
  return `${TAB_STATE_PREFIX}${tabId}`;
}

export function defaultTabOptions(): TabExtractedOptions {
  return {
    includeImages: true,
    copyFormat: "markdown",
    selectedChunkIndex: 0
  };
}

export function createEmptyTabState(tabId: number, url?: string): TabPersistedState {
  return {
    tabId,
    ...(url ? { url } : {}),
    conversation: null,
    standaloneImages: [],
    excludedImageIds: [],
    options: defaultTabOptions(),
    updatedAt: new Date().toISOString()
  };
}

export function getAttachmentSelectionKey(attachment: Attachment, fallbackIndex: number = 0): string {
  if (attachment.assetId) return attachment.assetId;
  return `att:${attachment.turnIndex ?? fallbackIndex}:${attachment.filename}:${attachment.url}`;
}

export function getStandaloneImageSelectionKey(image: TabStandaloneImage): string {
  return image.assetId ?? image.id;
}

function getStorageArea(): chrome.storage.StorageArea {
  return chrome.storage.session ?? chrome.storage.local;
}

export async function getTabState(tabId: number): Promise<TabPersistedState | null> {
  const key = tabStateKey(tabId);
  const stored = await getStorageArea().get(key).catch(() => ({} as Record<string, unknown>));
  const raw = stored[key] as Partial<TabPersistedState> | undefined;
  if (!raw || typeof raw !== "object") return null;

  return {
    tabId,
    ...(typeof raw.url === "string" ? { url: raw.url } : {}),
    conversation: raw.conversation ?? null,
    standaloneImages: Array.isArray(raw.standaloneImages) ? raw.standaloneImages : [],
    excludedImageIds: Array.isArray(raw.excludedImageIds) ? raw.excludedImageIds : [],
    options: {
      ...defaultTabOptions(),
      ...(raw.options ?? {})
    },
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date().toISOString()
  };
}

export async function getAllTabStates(): Promise<TabPersistedState[]> {
  const all = await getStorageArea().get(null).catch(() => ({} as Record<string, unknown>));
  const results: TabPersistedState[] = [];
  for (const [key, value] of Object.entries(all)) {
    if (!key.startsWith(TAB_STATE_PREFIX) || !value || typeof value !== "object") continue;
    const raw = value as Partial<TabPersistedState>;
    if (typeof raw.tabId !== "number") continue;
    results.push({
      tabId: raw.tabId,
      ...(typeof raw.url === "string" ? { url: raw.url } : {}),
      conversation: raw.conversation ?? null,
      standaloneImages: Array.isArray(raw.standaloneImages) ? raw.standaloneImages : [],
      excludedImageIds: Array.isArray(raw.excludedImageIds) ? raw.excludedImageIds : [],
      options: {
        ...defaultTabOptions(),
        ...(raw.options ?? {})
      },
      updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date().toISOString()
    });
  }
  return results;
}

export async function setTabState(state: TabPersistedState): Promise<void> {
  const normalized: TabPersistedState = {
    ...state,
    updatedAt: new Date().toISOString()
  };
  await getStorageArea().set({ [tabStateKey(state.tabId)]: normalized });
}

export async function updateTabState(
  tabId: number,
  updater: (current: TabPersistedState) => TabPersistedState
): Promise<TabPersistedState> {
  const current = (await getTabState(tabId)) ?? createEmptyTabState(tabId);
  const next = updater(current);
  await setTabState({ ...next, tabId, updatedAt: new Date().toISOString() });
  return next;
}

export function collectTabAssetIds(state: TabPersistedState | null): string[] {
  if (!state) return [];
  const ids = new Set<string>();
  if (state.conversation) {
    for (const att of conversationAttachments(state.conversation.messages)) {
      if (att.assetId) ids.add(att.assetId);
    }
  }
  for (const img of state.standaloneImages) {
    if (img.assetId) ids.add(img.assetId);
  }
  return [...ids];
}

export async function deleteUnsharedAssets(assetIds: ReadonlyArray<string>, excludeTabId: number): Promise<void> {
  if (assetIds.length === 0) return;
  const allTabs = await getAllTabStates();
  const sharedIds = new Set<string>();
  for (const tab of allTabs) {
    if (tab.tabId === excludeTabId) continue;
    for (const id of collectTabAssetIds(tab)) {
      sharedIds.add(id);
    }
  }
  const toDelete = assetIds.filter((id) => !sharedIds.has(id));
  await Promise.all(toDelete.map((id) => assetDb.deleteAsset(id).catch(() => {})));
}

export async function clearTabState(
  tabId: number,
  options: { preserveOptions?: boolean } = {}
): Promise<TabPersistedState | null> {
  const existing = await getTabState(tabId);
  const ownedAssetIds = collectTabAssetIds(existing);
  const storage = getStorageArea();

  if (options.preserveOptions && existing) {
    const reset: TabPersistedState = {
      tabId,
      ...(existing.url ? { url: existing.url } : {}),
      conversation: null,
      standaloneImages: [],
      excludedImageIds: [],
      options: {
        ...existing.options,
        selectedChunkIndex: 0
      },
      updatedAt: new Date().toISOString()
    };
    await storage.set({ [tabStateKey(tabId)]: reset });
    await deleteUnsharedAssets(ownedAssetIds, tabId);
    await assetDb.deleteAssetsByConvo(`tab-${tabId}-images`).catch(() => 0);
    return reset;
  }

  await storage.remove([tabStateKey(tabId), `tabConvo:${tabId}`, `tabRoute:${tabId}`]).catch(() => {});
  await deleteUnsharedAssets(ownedAssetIds, tabId);
  await assetDb.deleteAssetsByConvo(`tab-${tabId}-images`).catch(() => 0);
  return null;
}
