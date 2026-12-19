// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import path from 'node:path';

export interface FilesPreviewFolderRow {
  id?:         string | number | null;
  path?:       string | null;
  deleted?:    boolean | null;
  deleted_at?: string | null;
  deletedAt?:  string | null;
}

export interface FilesPreviewFolderEntry {
  id:   string;
  path: string;
}

export interface FilesPreviewFolderIndexCacheOptions {
  ttlMs?:            number;
  maxFolders?:       number;
  maxRowsPerFolder?: number;
  maxEpochEntries?:  number;
  now?:              () => number;
}

interface CachedFolderIndex {
  collectionId: string;
  folder:       string;
  files:        Map<string, FilesPreviewFolderEntry>;
  expiresAt:    number;
  epoch:        number;
}

type FolderLoadResult =
  | { complete: true; files: Map<string, FilesPreviewFolderEntry> }
  | { complete: false; primaryMatch: FilesPreviewFolderEntry | undefined };

/**
 * Bounded, short-lived, in-flight-deduped folder index cache for HTML preview
 * asset resolution. Uses a unified monotonic epoch counter across global,
 * collection, and folder scopes so invalidations are never forgotten or raced.
 */
export class FilesPreviewFolderIndexCache {
  static readonly DEFAULT_TTL_MS = 10_000;
  static readonly DEFAULT_MAX_FOLDERS = 64;
  static readonly DEFAULT_MAX_ROWS_PER_FOLDER = 5_000;
  static readonly DEFAULT_MAX_EPOCH_ENTRIES = 256;

  private readonly ttlMs: number;
  private readonly maxFolders: number;
  private readonly maxRowsPerFolder: number;
  private readonly maxEpochEntries: number;
  private readonly now: () => number;

  private version = 0;
  private globalVersion = 0;
  private readonly collectionVersions = new Map<string, number>();
  private readonly folderVersions = new Map<string, number>();
  private readonly subtreeVersions = new Map<string, number>();
  private readonly entries = new Map<string, CachedFolderIndex>();
  private readonly inflight = new Map<string, Promise<FolderLoadResult>>();

  constructor(options: FilesPreviewFolderIndexCacheOptions = {}) {
    this.ttlMs = Math.max(0, options.ttlMs ?? FilesPreviewFolderIndexCache.DEFAULT_TTL_MS);
    this.maxFolders = Math.max(1, options.maxFolders ?? FilesPreviewFolderIndexCache.DEFAULT_MAX_FOLDERS);
    this.maxRowsPerFolder = Math.max(1, options.maxRowsPerFolder ?? FilesPreviewFolderIndexCache.DEFAULT_MAX_ROWS_PER_FOLDER);
    this.maxEpochEntries = Math.max(1, options.maxEpochEntries ?? FilesPreviewFolderIndexCache.DEFAULT_MAX_EPOCH_ENTRIES);
    this.now = options.now ?? (() => Date.now());
  }

  static normalizeFolder(folder: string): string {
    const trimmed = folder.replaceAll('\\', '/').replace(/^\/+|\/+$/g, '');
    if (!trimmed || trimmed === '.') return '';
    const normalized = path.posix.normalize(trimmed);
    return normalized === '.' ? '' : normalized;
  }

  static parentFolder(filePath: string): string {
    const normalized = FilesPreviewFolderIndexCache.normalizeFolder(filePath);
    if (!normalized) return '';
    const dir = path.posix.dirname(normalized);
    return dir === '.' ? '' : dir;
  }

  currentEpoch(collectionId: string, folder: string): number {
    const normalizedFolder = FilesPreviewFolderIndexCache.normalizeFolder(folder);
    const key = this.folderKey(collectionId, normalizedFolder);
    let epoch = Math.max(
      this.globalVersion,
      this.collectionVersions.get(collectionId) ?? 0,
      this.folderVersions.get(key) ?? 0,
    );
    if (normalizedFolder && this.subtreeVersions.size > 0) {
      let prefix = normalizedFolder;
      while (prefix) {
        const subtreeEpoch = this.subtreeVersions.get(this.folderKey(collectionId, prefix));
        if (subtreeEpoch !== undefined && subtreeEpoch > epoch) {
          epoch = subtreeEpoch;
        }
        const slash = prefix.lastIndexOf('/');
        prefix = slash >= 0 ? prefix.slice(0, slash) : '';
      }
    }
    return epoch;
  }

  invalidateAll(): void {
    this.promoteGlobalVersion();
  }

  invalidateCollection(collectionId: string): void {
    if (!collectionId) {
      this.promoteGlobalVersion();
      return;
    }
    if (!this.collectionVersions.has(collectionId) && this.collectionVersions.size >= this.maxEpochEntries) {
      this.promoteGlobalVersion();
      return;
    }
    const next = ++this.version;
    this.collectionVersions.set(collectionId, next);
    const prefix = `${ collectionId }\0`;
    this.deleteByPrefix(this.folderVersions, prefix);
    this.deleteByPrefix(this.subtreeVersions, prefix);
    this.deleteByPrefix(this.entries, prefix);
    this.deleteByPrefix(this.inflight, prefix);
  }

  invalidateFolder(collectionId: string, folder: string): void {
    if (!collectionId) {
      this.promoteGlobalVersion();
      return;
    }
    const normalizedFolder = FilesPreviewFolderIndexCache.normalizeFolder(folder);
    const key = this.folderKey(collectionId, normalizedFolder);
    if (!this.folderVersions.has(key) && this.folderVersions.size >= this.maxEpochEntries) {
      this.promoteGlobalVersion();
      return;
    }
    const next = ++this.version;
    this.folderVersions.set(key, next);
    this.entries.delete(key);
    this.inflight.delete(key);
  }

  invalidateSubtree(collectionId: string, rootFolder: string): void {
    if (!collectionId) {
      this.promoteGlobalVersion();
      return;
    }
    const normalizedRoot = FilesPreviewFolderIndexCache.normalizeFolder(rootFolder);
    if (!normalizedRoot) {
      this.invalidateCollection(collectionId);
      return;
    }
    const rootKey = this.folderKey(collectionId, normalizedRoot);
    if (!this.subtreeVersions.has(rootKey) && this.subtreeVersions.size >= this.maxEpochEntries) {
      this.promoteGlobalVersion();
      return;
    }
    const next = ++this.version;
    this.subtreeVersions.set(rootKey, next);
    this.deleteSubtreeKeys(this.subtreeVersions, rootKey, false);
    this.deleteSubtreeKeys(this.folderVersions, rootKey, true);
    this.deleteSubtreeKeys(this.entries, rootKey, true);
    this.deleteSubtreeKeys(this.inflight, rootKey, true);
  }

  invalidatePaths(collectionId: string, paths: readonly string[]): void {
    if (!paths.length) return;
    if (!collectionId) {
      this.promoteGlobalVersion();
      return;
    }
    const folders = new Set<string>();
    for (const rawPath of paths) {
      if (typeof rawPath !== 'string' || !rawPath) continue;
      const normalized = FilesPreviewFolderIndexCache.normalizeFolder(rawPath);
      folders.add(FilesPreviewFolderIndexCache.parentFolder(normalized));
      if (normalized) folders.add(normalized);
      if (folders.size > this.maxFolders) {
        this.invalidateCollection(collectionId);
        return;
      }
    }
    for (const folder of folders) {
      this.invalidateFolder(collectionId, folder);
    }
  }

  async lookup(
    collectionId: string,
    folder: string,
    targetPath: string,
    fetchPages: () => AsyncIterable<readonly FilesPreviewFolderRow[]>,
  ): Promise<FilesPreviewFolderEntry | undefined> {
    const normalizedFolder = FilesPreviewFolderIndexCache.normalizeFolder(folder);
    const normalizedTarget = FilesPreviewFolderIndexCache.normalizeFolder(targetPath);
    if (!normalizedTarget) return undefined;

    const key = this.folderKey(collectionId, normalizedFolder);
    const epoch = this.currentEpoch(collectionId, normalizedFolder);
    const now = this.now();

    const cached = this.entries.get(key);
    if (cached) {
      if (cached.expiresAt > now && cached.epoch === epoch) {
        this.entries.delete(key);
        this.entries.set(key, cached);
        return cached.files.get(normalizedTarget);
      }
      this.entries.delete(key);
    }

    const existing = this.inflight.get(key);
    if (existing) {
      const result = await existing;
      if (result.complete) {
        return result.files.get(normalizedTarget);
      }
      return this.scanUncached(fetchPages, normalizedTarget);
    }

    const startEpoch = epoch;
    const loadPromise = this.loadFolder(
      collectionId,
      normalizedFolder,
      key,
      startEpoch,
      normalizedTarget,
      fetchPages,
    );
    this.inflight.set(key, loadPromise);

    try {
      const result = await loadPromise;
      if (result.complete) {
        return result.files.get(normalizedTarget);
      }
      return result.primaryMatch;
    } finally {
      if (this.inflight.get(key) === loadPromise) {
        this.inflight.delete(key);
      }
    }
  }

  private async loadFolder(
    collectionId: string,
    normalizedFolder: string,
    key: string,
    startEpoch: number,
    primaryTarget: string,
    fetchPages: () => AsyncIterable<readonly FilesPreviewFolderRow[]>,
  ): Promise<FolderLoadResult> {
    const files = new Map<string, FilesPreviewFolderEntry>();
    let overflowed = false;
    let primaryMatch: FilesPreviewFolderEntry | undefined;

    for await (const page of fetchPages()) {
      if (!Array.isArray(page)) continue;
      for (const row of page) {
        const entry = this.toActiveEntry(row);
        if (!entry) continue;
        if (entry.path === primaryTarget) {
          primaryMatch = entry;
        }
        if (!overflowed) {
          if (!files.has(entry.path) && files.size >= this.maxRowsPerFolder) {
            overflowed = true;
            files.clear();
          } else {
            files.set(entry.path, entry);
          }
        }
      }
      if (overflowed && primaryMatch) {
        return { complete: false, primaryMatch };
      }
    }

    if (overflowed) {
      return { complete: false, primaryMatch };
    }

    if (this.ttlMs > 0 && this.currentEpoch(collectionId, normalizedFolder) === startEpoch) {
      this.storeEntry(key, {
        collectionId,
        folder:    normalizedFolder,
        files,
        expiresAt: this.now() + this.ttlMs,
        epoch:     startEpoch,
      });
    }

    return { complete: true, files };
  }

  private async scanUncached(
    fetchPages: () => AsyncIterable<readonly FilesPreviewFolderRow[]>,
    normalizedTarget: string,
  ): Promise<FilesPreviewFolderEntry | undefined> {
    for await (const page of fetchPages()) {
      if (!Array.isArray(page)) continue;
      for (const row of page) {
        const entry = this.toActiveEntry(row);
        if (entry && entry.path === normalizedTarget) {
          return entry;
        }
      }
    }
    return undefined;
  }

  private toActiveEntry(row: FilesPreviewFolderRow | null | undefined): FilesPreviewFolderEntry | undefined {
    if (!row || row.deleted === true || Boolean(row.deleted_at) || Boolean(row.deletedAt)) {
      return undefined;
    }
    const id = typeof row.id === 'string'
      ? row.id
      : row.id !== undefined && row.id !== null
        ? String(row.id)
        : '';
    const rawPath = typeof row.path === 'string' ? row.path : '';
    if (!id || !rawPath) return undefined;
    const normalizedPath = FilesPreviewFolderIndexCache.normalizeFolder(rawPath);
    if (!normalizedPath) return undefined;
    return { id, path: normalizedPath };
  }

  private storeEntry(key: string, entry: CachedFolderIndex): void {
    const now = this.now();
    for (const [existingKey, existingEntry] of this.entries) {
      if (
        existingEntry.expiresAt <= now
        || existingEntry.epoch !== this.currentEpoch(existingEntry.collectionId, existingEntry.folder)
      ) {
        this.entries.delete(existingKey);
      }
    }
    this.entries.delete(key);
    while (this.entries.size >= this.maxFolders) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
    }
    this.entries.set(key, entry);
  }

  private promoteGlobalVersion(): void {
    this.globalVersion = ++this.version;
    this.collectionVersions.clear();
    this.folderVersions.clear();
    this.subtreeVersions.clear();
    this.entries.clear();
    this.inflight.clear();
  }

  private folderKey(collectionId: string, normalizedFolder: string): string {
    return `${ collectionId }\0${ normalizedFolder }`;
  }

  private deleteSubtreeKeys(map: Map<string, unknown>, rootKey: string, includeRoot: boolean): void {
    if (includeRoot) {
      map.delete(rootKey);
    }
    this.deleteByPrefix(map, `${ rootKey }/`);
  }

  private deleteByPrefix(map: Map<string, unknown>, prefix: string): void {
    for (const key of map.keys()) {
      if (key.startsWith(prefix)) {
        map.delete(key);
      }
    }
  }
}
