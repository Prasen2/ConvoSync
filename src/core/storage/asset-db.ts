export type AssetTransferMode = "file_upload" | "xml_inline";

export const ASSET_DB_NAME = "ConvoSyncAssetsDB";
export const ASSET_DB_VERSION = 1;
export const ASSET_STORE_NAME = "assets";
export const ASSET_TTL_MS = 24 * 60 * 60 * 1000;

export interface StagedAssetBase {
  id: string;
  convoId: string;
  turnIndex: number;
  filename: string;
  mimeType: string;
  transferMode: AssetTransferMode;
  createdAt: number;
  sizeBytes: number;
  sourceUrl?: string;
}

export interface FileUploadAssetRecord extends StagedAssetBase {
  transferMode: "file_upload";
  blob: Blob;
  xmlContent?: undefined;
}

export interface XmlInlineAssetRecord extends StagedAssetBase {
  transferMode: "xml_inline";
  blob?: undefined;
  xmlContent: string;
}

export type StagedAssetRecord = FileUploadAssetRecord | XmlInlineAssetRecord;

/** Lightweight metadata returned across runtime boundaries without copying binary blobs. */
export interface StagedAssetSummary {
  id: string;
  convoId: string;
  turnIndex: number;
  filename: string;
  mimeType: string;
  transferMode: AssetTransferMode;
  createdAt: number;
  sizeBytes: number;
  sourceUrl?: string;
}

export class AssetDbError extends Error {
  readonly code: "UNAVAILABLE" | "NOT_EXTENSION_ORIGIN" | "VALIDATION" | "TRANSACTION_FAILED";

  constructor(
    code: "UNAVAILABLE" | "NOT_EXTENSION_ORIGIN" | "VALIDATION" | "TRANSACTION_FAILED",
    message: string
  ) {
    super(message);
    this.name = "AssetDbError";
    this.code = code;
  }
}

/**
 * Typed IndexedDB binary staging store (`ConvoSyncAssetsDB`) for extension-origin contexts
 * (service worker, popup, or extension pages). Stores raw Blobs and XML package bundles
 * with a 24-hour TTL cleanup helper, avoiding `chrome.storage.local` quota and Base64 limits.
 */
export class ConvoSyncAssetsDB {
  private readonly dbName: string;
  private readonly dbVersion: number;
  private dbPromise: Promise<IDBDatabase> | null = null;

  constructor(dbName: string = ASSET_DB_NAME, dbVersion: number = ASSET_DB_VERSION) {
    this.dbName = dbName;
    this.dbVersion = dbVersion;
  }

  /** Opens (and initializes if needed) the IndexedDB database on the extension origin. */
  async open(): Promise<IDBDatabase> {
    assertExtensionOriginIndexedDb();
    if (this.dbPromise) return this.dbPromise;

    this.dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(this.dbName, this.dbVersion);

      request.onupgradeneeded = () => {
        const db = request.result;
        const store = db.objectStoreNames.contains(ASSET_STORE_NAME)
          ? request.transaction?.objectStore(ASSET_STORE_NAME)
          : db.createObjectStore(ASSET_STORE_NAME, { keyPath: "id" });

        if (!store) return;
        if (!store.indexNames.contains("by_convoId")) {
          store.createIndex("by_convoId", "convoId", { unique: false });
        }
        if (!store.indexNames.contains("by_createdAt")) {
          store.createIndex("by_createdAt", "createdAt", { unique: false });
        }
      };

      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => {
          db.close();
          this.dbPromise = null;
        };
        db.onclose = () => {
          this.dbPromise = null;
        };
        resolve(db);
      };

      request.onerror = () => {
        this.dbPromise = null;
        reject(new AssetDbError("TRANSACTION_FAILED", request.error?.message ?? "Failed to open ConvoSyncAssetsDB."));
      };

      request.onblocked = () => {
        this.dbPromise = null;
        reject(new AssetDbError("TRANSACTION_FAILED", "ConvoSyncAssetsDB upgrade was blocked by another connection."));
      };
    });

    return this.dbPromise;
  }

  /** Stores or updates a single staged asset record. */
  async putAsset(record: StagedAssetRecord): Promise<void> {
    validateAssetRecord(record);
    const db = await this.open();
    await runTransaction<void>(db, "readwrite", (store, resolve, reject) => {
      const req = store.put(record);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(new AssetDbError("TRANSACTION_FAILED", req.error?.message ?? "Failed to store asset."));
    });
  }

  /** Stores or updates multiple staged asset records inside a single transaction. */
  async putAssets(records: ReadonlyArray<StagedAssetRecord>): Promise<void> {
    if (records.length === 0) return;
    records.forEach(validateAssetRecord);
    const db = await this.open();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(ASSET_STORE_NAME, "readwrite");
      const store = tx.objectStore(ASSET_STORE_NAME);
      for (const record of records) {
        store.put(record);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(new AssetDbError("TRANSACTION_FAILED", tx.error?.message ?? "Batch asset insert failed."));
      tx.onabort = () => reject(new AssetDbError("TRANSACTION_FAILED", tx.error?.message ?? "Batch asset insert aborted."));
    });
  }

  /** Retrieves a single staged asset by its unique ID. */
  async getAsset(id: string): Promise<StagedAssetRecord | null> {
    const db = await this.open();
    return runTransaction<StagedAssetRecord | null>(db, "readonly", (store, resolve, reject) => {
      const req = store.get(id);
      req.onsuccess = () => resolve((req.result as StagedAssetRecord | undefined) ?? null);
      req.onerror = () => reject(new AssetDbError("TRANSACTION_FAILED", req.error?.message ?? "Failed to read asset."));
    });
  }

  /** Retrieves all staged assets for a conversation, ordered by `turnIndex` then `createdAt`. */
  async getAssetsByConvo(convoId: string): Promise<StagedAssetRecord[]> {
    const db = await this.open();
    const records = await runTransaction<StagedAssetRecord[]>(db, "readonly", (store, resolve, reject) => {
      const index = store.index("by_convoId");
      const req = index.getAll(IDBKeyRange.only(convoId));
      req.onsuccess = () => resolve((req.result as StagedAssetRecord[] | undefined) ?? []);
      req.onerror = () => reject(new AssetDbError("TRANSACTION_FAILED", req.error?.message ?? "Failed to query conversation assets."));
    });
    return records.sort((a, b) => a.turnIndex - b.turnIndex || a.createdAt - b.createdAt);
  }

  /** Retrieves staged assets matching an explicit list of IDs, preserving order where found. */
  async getAssetsByIds(ids: ReadonlyArray<string>): Promise<StagedAssetRecord[]> {
    if (ids.length === 0) return [];
    const results = await Promise.all(ids.map((id) => this.getAsset(id)));
    return results.filter((record): record is StagedAssetRecord => record !== null);
  }

  /** Returns lightweight summaries for all staged assets belonging to a conversation. */
  async getAssetSummariesByConvo(convoId: string): Promise<StagedAssetSummary[]> {
    const records = await this.getAssetsByConvo(convoId);
    return records.map(toAssetSummary);
  }

  /** Deletes one staged asset by ID. */
  async deleteAsset(id: string): Promise<void> {
    const db = await this.open();
    await runTransaction<void>(db, "readwrite", (store, resolve, reject) => {
      const req = store.delete(id);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(new AssetDbError("TRANSACTION_FAILED", req.error?.message ?? "Failed to delete asset."));
    });
  }

  /** Deletes all staged assets associated with a conversation and returns the count removed. */
  async deleteAssetsByConvo(convoId: string): Promise<number> {
    const db = await this.open();
    return new Promise<number>((resolve, reject) => {
      const tx = db.transaction(ASSET_STORE_NAME, "readwrite");
      const store = tx.objectStore(ASSET_STORE_NAME);
      const index = store.index("by_convoId");
      let deleted = 0;

      const cursorReq = index.openCursor(IDBKeyRange.only(convoId));
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (!cursor) return;
        cursor.delete();
        deleted += 1;
        cursor.continue();
      };
      cursorReq.onerror = () => {
        reject(new AssetDbError("TRANSACTION_FAILED", cursorReq.error?.message ?? "Failed to delete conversation assets."));
      };

      tx.oncomplete = () => resolve(deleted);
      tx.onerror = () => reject(new AssetDbError("TRANSACTION_FAILED", tx.error?.message ?? "Delete conversation assets transaction failed."));
    });
  }

  /**
   * Automatic TTL cleanup helper: purges staged records older than `maxAgeMs` (default 24 hours).
   * Returns the number of expired records purged.
   */
  async purgeExpiredAssets(maxAgeMs: number = ASSET_TTL_MS): Promise<number> {
    if (!Number.isFinite(maxAgeMs) || maxAgeMs < 0) {
      throw new AssetDbError("VALIDATION", "maxAgeMs must be a non-negative finite number.");
    }
    const db = await this.open();
    const cutoff = Date.now() - maxAgeMs;

    return new Promise<number>((resolve, reject) => {
      const tx = db.transaction(ASSET_STORE_NAME, "readwrite");
      const store = tx.objectStore(ASSET_STORE_NAME);
      const index = store.index("by_createdAt");
      let purged = 0;

      const cursorReq = index.openCursor(IDBKeyRange.upperBound(cutoff, true));
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (!cursor) return;
        cursor.delete();
        purged += 1;
        cursor.continue();
      };
      cursorReq.onerror = () => {
        reject(new AssetDbError("TRANSACTION_FAILED", cursorReq.error?.message ?? "Failed to purge expired assets."));
      };

      tx.oncomplete = () => resolve(purged);
      tx.onerror = () => reject(new AssetDbError("TRANSACTION_FAILED", tx.error?.message ?? "Purge expired assets transaction failed."));
    });
  }

  /** Clears every record from the staged asset store. */
  async clearAll(): Promise<void> {
    const db = await this.open();
    await runTransaction<void>(db, "readwrite", (store, resolve, reject) => {
      const req = store.clear();
      req.onsuccess = () => resolve();
      req.onerror = () => reject(new AssetDbError("TRANSACTION_FAILED", req.error?.message ?? "Failed to clear ConvoSyncAssetsDB."));
    });
  }

  /** Reports total staged asset count and byte footprint across the database. */
  async getStorageStats(): Promise<{ count: number; totalBytes: number }> {
    const db = await this.open();
    const records = await runTransaction<StagedAssetRecord[]>(db, "readonly", (store, resolve, reject) => {
      const req = store.getAll();
      req.onsuccess = () => resolve((req.result as StagedAssetRecord[] | undefined) ?? []);
      req.onerror = () => reject(new AssetDbError("TRANSACTION_FAILED", req.error?.message ?? "Failed to inspect storage stats."));
    });
    return {
      count: records.length,
      totalBytes: records.reduce((sum, item) => sum + item.sizeBytes, 0)
    };
  }
}

export const assetDb = new ConvoSyncAssetsDB();

export function toAssetSummary(record: StagedAssetRecord): StagedAssetSummary {
  return {
    id: record.id,
    convoId: record.convoId,
    turnIndex: record.turnIndex,
    filename: record.filename,
    mimeType: record.mimeType,
    transferMode: record.transferMode,
    createdAt: record.createdAt,
    sizeBytes: record.sizeBytes,
    ...(record.sourceUrl ? { sourceUrl: record.sourceUrl } : {})
  };
}

const ALLOWED_EXTENSION_PROTOCOLS = new Set([
  "chrome-extension:",
  "moz-extension:",
  "safari-web-extension:"
]);

function assertExtensionOriginIndexedDb(): void {
  if (typeof indexedDB === "undefined") {
    throw new AssetDbError("UNAVAILABLE", "IndexedDB is unavailable in this runtime context.");
  }
  const protocol = typeof globalThis.location !== "undefined" ? globalThis.location.protocol : undefined;
  const hasRuntimeId = typeof chrome !== "undefined" && Boolean(chrome.runtime?.id);
  if (!protocol || !ALLOWED_EXTENSION_PROTOCOLS.has(protocol) || !hasRuntimeId) {
    throw new AssetDbError(
      "NOT_EXTENSION_ORIGIN",
      `ConvoSyncAssetsDB must run inside an extension context, got: ${protocol ?? "unknown"}`
    );
  }
}

function validateAssetRecord(record: StagedAssetRecord): void {
  if (!record.id || !record.convoId || !record.filename) {
    throw new AssetDbError("VALIDATION", "Staged asset record requires non-empty id, convoId, and filename.");
  }
  const candidate: StagedAssetBase & { blob?: unknown; xmlContent?: unknown } = record;
  if (candidate.transferMode === "file_upload" && !(candidate.blob instanceof Blob)) {
    throw new AssetDbError("VALIDATION", `Asset "${candidate.filename}" with transferMode="file_upload" must include a Blob.`);
  }
  if (candidate.transferMode === "xml_inline" && typeof candidate.xmlContent !== "string") {
    throw new AssetDbError("VALIDATION", `Asset "${candidate.filename}" with transferMode="xml_inline" must include xmlContent.`);
  }
}

function runTransaction<T>(
  db: IDBDatabase,
  mode: IDBTransactionMode,
  executor: (
    store: IDBObjectStore,
    resolve: (value: T) => void,
    reject: (reason?: unknown) => void
  ) => void
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction(ASSET_STORE_NAME, mode);
    const store = tx.objectStore(ASSET_STORE_NAME);
    executor(store, resolve, reject);
    tx.onerror = () => reject(new AssetDbError("TRANSACTION_FAILED", tx.error?.message ?? "IndexedDB transaction error."));
    tx.onabort = () => reject(new AssetDbError("TRANSACTION_FAILED", tx.error?.message ?? "IndexedDB transaction aborted."));
  });
}
