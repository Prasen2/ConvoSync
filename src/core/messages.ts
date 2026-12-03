import type { Attachment, Conversation, ParsedConversation } from "./models";
import type { AssetTransferMode, StagedAssetSummary } from "./storage/asset-db";
import type { TabPersistedState, TabStandaloneImage } from "./storage/tab-state";

export type TargetPlatform = "chatgpt" | "claude";

export interface StageBinaryAssetPayload {
  id: string;
  convoId: string;
  turnIndex: number;
  filename: string;
  mimeType: string;
  transferMode: "file_upload";
  base64: string;
  sourceUrl?: string;
}

export type StageAssetPayload = StageBinaryAssetPayload;

export type ExtensionRequest =
  | {
    type: "CONVOSYNC_EXTRACT_ACTIVE_CONVERSATION";
    includeImages?: boolean;
  }
  | {
    type: "CONVOSYNC_CAPTURE_SINGLE_IMAGE";
    srcUrl: string;
    convoId: string;
  }
  | { type: "CONVOSYNC_GET_LAST_CONVERSATION" }
  | {
    type: "CONVOSYNC_GET_TAB_STATE";
    tabId: number;
  }
  | {
    type: "CONVOSYNC_CLEAR_TAB_STATE";
    tabId: number;
    preserveOptions?: boolean;
  }
  | {
    type: "CONVOSYNC_FETCH_REMOTE_ASSET";
    url: string;
    expectedMimePrefix?: string;
  }
  | {
    type: "CONVOSYNC_STAGE_ASSET";
    asset: StageAssetPayload;
  }
  | {
    type: "CONVOSYNC_GET_STAGED_ASSETS";
    convoId: string;
  }
  | {
    type: "CONVOSYNC_CLEAR_CONVO_ASSETS";
    convoId: string;
  }
  | {
    type: "CONVOSYNC_PURGE_EXPIRED_ASSETS";
  }
  | {
    type: "CONVOSYNC_BRIDGE_INJECT";
    target: TargetPlatform;
    content: string;
    sourcePlatform: string;
    conversationTitle: string;
    conversationId: string;
    attachments: Attachment[];
    assetIds?: string[];
  }
  | {
    type: "CONVOSYNC_DOWNLOAD_FILE";
    filename: string;
    mimeType: string;
    base64: string;
  }
  | {
    type: "CONVOSYNC_TAB_URL_UPDATED";
    url: string;
    platform: TargetPlatform;
  };

/** A best-effort page-presence signal sent when a supported content script loads. */
export interface PlatformDetectedNotification {
  type: "CONVOSYNC_PLATFORM_DETECTED";
  platform: TargetPlatform;
  url: string;
}

/** Sent by the content script whenever the SPA navigates to a new chat route. */
export interface RouteChangedNotification {
  type: "CONVOSYNC_ROUTE_CHANGED";
  platform: TargetPlatform;
  url: string;
  conversationId: string | null;
}

/** Syncs a Tier 1 / Tier 2 network-parsed conversation into background session storage. */
export interface CacheUpdatedNotification {
  type: "CONVOSYNC_CACHE_UPDATED";
  conversation: ParsedConversation;
}

export type RuntimeMessage =
  | ExtensionRequest
  | PlatformDetectedNotification
  | RouteChangedNotification
  | CacheUpdatedNotification;

export type ExtensionResponse =
  | { ok: true; conversation: Conversation }
  | { ok: false; error: string };

export type FetchRemoteAssetResponse =
  | {
    ok: true;
    base64: string;
    mimeType: string;
    filename?: string;
    sizeBytes: number;
  }
  | {
    ok: false;
    error: string;
    status?: number;
    expired?: boolean;
    needsPermission?: boolean;
  };

export type StageAssetResponse =
  | { ok: true; assetId: string; transferMode: AssetTransferMode; sizeBytes: number }
  | { ok: false; error: string };

export type GetStagedAssetsResponse =
  | { ok: true; assets: StagedAssetSummary[] }
  | { ok: false; error: string };

export type ClearAssetsResponse =
  | { ok: true; count: number }
  | { ok: false; error: string };

/** Response returned after the service worker locates and bridges into a target tab. */
export interface BridgeInjectionResponse {
  success: boolean;
  method: "injected" | "clipboard";
  error?: string;
  targetFound: boolean;
  uploadedFiles: string[];
  downloaded: string[];
  failed: string[];
  injectionStrategy?: "file_input" | "clipboard_paste" | "text_only";
  uploadWaitTimedOut?: boolean;
}

export type CaptureSingleImageResponse =
  | { ok: true; image: TabStandaloneImage }
  | { ok: false; error: string };

export type GetTabStateResponse =
  | { ok: true; state: TabPersistedState | null }
  | { ok: false; error: string };

export type DownloadFileResponse =
  | { ok: true; downloadId: number }
  | { ok: false; error: string };

export type RuntimeResponse =
  | ExtensionResponse
  | CaptureSingleImageResponse
  | GetTabStateResponse
  | DownloadFileResponse
  | FetchRemoteAssetResponse
  | StageAssetResponse
  | GetStagedAssetsResponse
  | ClearAssetsResponse
  | BridgeInjectionResponse;
