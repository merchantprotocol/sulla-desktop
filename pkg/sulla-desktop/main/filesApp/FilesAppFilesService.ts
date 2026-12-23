// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import path from 'node:path';

import { FilesListingPager } from '../../agent/files/FilesListingPager';
import type { FilesPreviewFolderIndexCache } from '../FilesPreviewFolderIndexCache';
import { FilesChangeFeed } from '../sullaFilesChangeFeed';
import { SULLA_FILES_UUID, type SullaFilesIpcApi } from '../SullaFilesIpcSupport';
import { FilesAppPathPolicy } from './FilesAppPathPolicy';
import { FilesAppRateLimiter } from './FilesAppRateLimiter';

import type { FilesAppSessionRecord } from './FilesAppSessionRegistry';
import type {
  FilesAppErrorCode,
  FilesAppFileChangedEvent,
  FilesAppFileEntry,
  FilesAppListResponse,
  FilesAppReadResponse,
  FilesAppResult,
  FilesAppWatchResponse,
  FilesAppWriteResponse,
} from '@pkg/shared/filesAppBridge';

export interface FilesAppChangeFeedHandle {
  start(): void;
  stop(): void;
}

export type FilesAppChangeFeedFactory = (
  read: (after: string, head: boolean, signal?:AbortSignal) => Promise<{ seq: string; paths: string[]; fileIds?:string[]; more: boolean }>,
  changed: (seq: string, paths: string[], fileIds?:string[]) => void | Promise<void>,
) => FilesAppChangeFeedHandle;

export type FilesAppFileChangedCallback = (event: FilesAppFileChangedEvent) => void;

interface FilesRow {
  id?:                 string;
  path?:               string;
  size?:               number;
  mime?:               string;
  current_version_id?: string | null;
  updated_at?:         string | null;
}

interface WatchSubscriber {
  session:   FilesAppSessionRecord;
  onChanged: FilesAppFileChangedCallback;
}

interface CollectionWatchEntry {
  collectionId:    string;
  feed:            FilesAppChangeFeedHandle;
  initialTickSeen: boolean;
  subscribers:     Map<string, WatchSubscriber>;
}

const DATA_EXTENSION_MIME: Readonly<Record<string, string>> = Object.freeze({
  '.json': 'application/json; charset=utf-8',
  '.md':   'text/markdown; charset=utf-8',
  '.txt':  'text/plain; charset=utf-8',
  '.csv':  'text/csv; charset=utf-8',
  '.yaml': 'application/yaml; charset=utf-8',
  '.yml':  'application/yaml; charset=utf-8',
});

/**
 * Folder-confined Sulla Files data access and dedicated change watcher for
 * Files Apps. Enforces extension allowlists, byte caps, optimistic
 * concurrency via PUT /v1/files/upload, and isolated per-collection feeds.
 */
export class FilesAppFilesService {
  private readonly collectionWatches = new Map<string, CollectionWatchEntry>();
  private readonly sessionToCollection = new Map<string, string>();

  constructor(
    private readonly api: SullaFilesIpcApi,
    private readonly pathPolicy: FilesAppPathPolicy = new FilesAppPathPolicy(),
    private readonly rateLimiter: FilesAppRateLimiter = new FilesAppRateLimiter(),
    private readonly changeFeedFactory: FilesAppChangeFeedFactory = (read, changed) => new FilesChangeFeed(read, changed),
    private readonly now: () => number = () => Date.now(),
    private readonly previewFolderCache?: FilesPreviewFolderIndexCache,
  ) {}

  async read(
    session: FilesAppSessionRecord,
    relativePath: string,
  ): Promise<FilesAppResult<FilesAppReadResponse>> {
    try {
      if (!session.manifest.files.enabled) {
        return this.fail('FORBIDDEN', 'Files access is disabled for this Files App.');
      }

      const pathCheck = this.pathPolicy.resolveDataPath(
        session.rootFolder,
        relativePath,
        'read',
        session.manifest.files.read,
      );

      if (!pathCheck.ok) {
        return this.fail('PATH_DENIED', pathCheck.error);
      }

      const folder = this.parentFolder(pathCheck.fullPath);
      const file = await this.findFileInFolder(session.collectionId, folder, pathCheck.fullPath);

      if (!file?.id) {
        return this.fail('NOT_FOUND', `File not found: ${ pathCheck.relativePath }`);
      }

      const maxBytes = session.manifest.files.maxFileBytes;

      if (typeof file.size === 'number' && Number.isFinite(file.size) && file.size > maxBytes) {
        return this.fail('TOO_LARGE', `File exceeds maximum allowed size of ${ maxBytes } bytes.`);
      }

      const versionId = typeof file.current_version_id === 'string' && file.current_version_id
        ? file.current_version_id
        : null;
      const query = versionId ? `?versionId=${ encodeURIComponent(versionId) }` : '';
      const response = await this.api.client.stream(
        `/v1/files/${ encodeURIComponent(String(file.id)) }/preview${ query }`,
      );

      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);

        return this.fail(
          response.status === 404 ? 'NOT_FOUND' : response.status === 403 ? 'FORBIDDEN' : 'INTERNAL_ERROR',
          `Failed to read file (${ response.status }).`,
        );
      }

      const bounded = await this.readBoundedStream(response, maxBytes);

      if (!bounded.ok) {
        return bounded;
      }

      return {
        ok:   true,
        data: {
          path:      pathCheck.relativePath,
          content:   bounded.buffer.toString('utf8'),
          versionId,
          size:      bounded.buffer.byteLength,
          mime:      typeof file.mime === 'string' && file.mime ? file.mime : this.mimeForExtension(pathCheck.extension),
          updatedAt: typeof file.updated_at === 'string' ? file.updated_at : null,
        },
      };
    } catch (error: unknown) {
      return this.fail('INTERNAL_ERROR', this.errorMessage(error, 'Failed to read file.'));
    }
  }

  async write(
    session: FilesAppSessionRecord,
    relativePath: string,
    content: string,
    expectedVersionId: string | null,
  ): Promise<FilesAppResult<FilesAppWriteResponse>> {
    try {
      if (!session.manifest.files.enabled) {
        return this.fail('FORBIDDEN', 'Files access is disabled for this Files App.');
      }

      if (typeof content !== 'string') {
        return this.fail('INVALID_REQUEST', 'File content must be a UTF-8 string.');
      }

      if (expectedVersionId !== null) {
        if (typeof expectedVersionId !== 'string' || !SULLA_FILES_UUID.test(expectedVersionId)) {
          return this.fail('INVALID_REQUEST', 'expectedVersionId must be a valid UUID or null.');
        }
      }

      const pathCheck = this.pathPolicy.resolveDataPath(
        session.rootFolder,
        relativePath,
        'write',
        session.manifest.files.write,
      );

      if (!pathCheck.ok) {
        return this.fail('PATH_DENIED', pathCheck.error);
      }

      const bytes = Buffer.from(content, 'utf8');
      const maxBytes = session.manifest.files.maxFileBytes;

      if (bytes.byteLength > maxBytes) {
        return this.fail('TOO_LARGE', `File content exceeds maximum allowed size of ${ maxBytes } bytes.`);
      }

      const rate = this.rateLimiter.checkWriteRate(session.scopeId);

      if (!rate.ok) {
        return {
          ok:           false,
          code:         'RATE_LIMITED',
          error:        rate.error,
          retryAfterMs: rate.retryAfterMs,
        };
      }

      if (expectedVersionId === null) {
        const folder = this.parentFolder(pathCheck.fullPath);
        const existing = await this.findFileInFolder(session.collectionId, folder, pathCheck.fullPath);

        if (existing?.id) {
          return {
            ok:               false,
            code:             'VERSION_CONFLICT',
            error:            'File already exists.',
            currentVersionId: typeof existing.current_version_id === 'string' ? existing.current_version_id : null,
          };
        }
      }

      const query = new URLSearchParams({
        collectionId: session.collectionId,
        path:         pathCheck.fullPath,
      });

      if (expectedVersionId !== null) {
        query.set('baseVersionId', expectedVersionId);
      }

      const response = await this.api.client.request(`/v1/files/upload?${ query.toString() }`, {
        method:  'PUT',
        headers: { 'content-type': this.mimeForExtension(pathCheck.extension) },
        body:    bytes as unknown as BodyInit,
      });

      if (response.status === 409) {
        this.previewFolderCache?.invalidateFolder(session.collectionId, this.parentFolder(pathCheck.fullPath));
        const body = await response.json().catch(() => ({})) as {
          error?:              string;
          message?:            string;
          currentVersionId?:   string | null;
          current_version_id?: string | null;
        };
        const currentVersionId = typeof body.currentVersionId === 'string'
          ? body.currentVersionId
          : typeof body.current_version_id === 'string'
            ? body.current_version_id
            : null;

        return {
          ok:               false,
          code:             'VERSION_CONFLICT',
          error:            body.error || body.message || 'File changed elsewhere; reload before saving.',
          currentVersionId,
        };
      }

      if (!response.ok) {
        const body = await response.json().catch(() => ({})) as { error?: string; message?: string };
        const code: FilesAppErrorCode = response.status === 404
          ? 'NOT_FOUND'
          : response.status === 413
            ? 'TOO_LARGE'
            : response.status === 403
              ? 'FORBIDDEN'
              : 'INTERNAL_ERROR';

        return this.fail(code, body.error || body.message || `Files upload failed (${ response.status }).`);
      }

      const saved = await response.json().catch(() => ({})) as {
        current_version_id?: string;
        versionId?:          string;
        version_id?:         string;
        size?:               number;
        updated_at?:         string | null;
        updatedAt?:          string | null;
      };
      const versionId = String(saved.current_version_id ?? saved.versionId ?? saved.version_id ?? '');
      const size = typeof saved.size === 'number' && Number.isFinite(saved.size) ? saved.size : bytes.byteLength;
      const updatedAt = typeof saved.updated_at === 'string'
        ? saved.updated_at
        : typeof saved.updatedAt === 'string'
          ? saved.updatedAt
          : null;

      this.previewFolderCache?.invalidateFolder(session.collectionId, this.parentFolder(pathCheck.fullPath));

      return {
        ok:   true,
        data: {
          path: pathCheck.relativePath,
          versionId,
          size,
          updatedAt,
        },
      };
    } catch (error: unknown) {
      return this.fail('INTERNAL_ERROR', this.errorMessage(error, 'Failed to write file.'));
    }
  }

  async list(
    session: FilesAppSessionRecord,
    subpath?: string,
  ): Promise<FilesAppResult<FilesAppListResponse>> {
    try {
      if (!session.manifest.files.enabled) {
        return this.fail('FORBIDDEN', 'Files access is disabled for this Files App.');
      }

      const subCheck = this.pathPolicy.resolveSubpath(session.rootFolder, subpath);

      if (!subCheck.ok) {
        return this.fail('PATH_DENIED', subCheck.error);
      }

      const files: FilesAppFileEntry[] = [];
      const prefix = `${ subCheck.fullPath }/`;

      for await (const page of FilesListingPager.pages<FilesRow>(
        (url) => this.api.listingRequest(url),
        '/v1/files',
        { collectionId: session.collectionId, path: subCheck.fullPath, trash: 'false' },
      )) {
        for (const row of page) {
          const fullPath = typeof row?.path === 'string' ? row.path : '';

          if (!fullPath.startsWith(prefix)) {
            continue;
          }

          const rel = this.pathPolicy.toRelativePath(session.rootFolder, fullPath);

          if (!rel || !this.pathPolicy.isSafeDataFilename(rel, session.manifest.files.read)) {
            continue;
          }

          files.push({
            path:      rel,
            name:      path.posix.basename(rel),
            size:      typeof row.size === 'number' && Number.isFinite(row.size) ? row.size : 0,
            mime:      typeof row.mime === 'string' && row.mime ? row.mime : 'application/octet-stream',
            versionId: typeof row.current_version_id === 'string' ? row.current_version_id : null,
            updatedAt: typeof row.updated_at === 'string' ? row.updated_at : null,
          });
        }
      }

      files.sort((a, b) => a.path.localeCompare(b.path));

      return {
        ok:   true,
        data: { files },
      };
    } catch (error: unknown) {
      return this.fail('INTERNAL_ERROR', this.errorMessage(error, 'Failed to list files.'));
    }
  }

  startWatch(
    session: FilesAppSessionRecord,
    onChanged: FilesAppFileChangedCallback,
  ): FilesAppResult<FilesAppWatchResponse> {
    if (!session.manifest.files.enabled) {
      return this.fail('FORBIDDEN', 'Files access is disabled for this Files App.');
    }

    const existingCollection = this.sessionToCollection.get(session.sessionId);

    if (existingCollection) {
      const existingEntry = this.collectionWatches.get(existingCollection);

      if (existingEntry) {
        existingEntry.subscribers.set(session.sessionId, { session, onChanged });

        return { ok: true, data: { watching: true } };
      }

      this.sessionToCollection.delete(session.sessionId);
    }

    let entry = this.collectionWatches.get(session.collectionId);

    if (!entry) {
      const collectionId = session.collectionId;
      const subscribers = new Map<string, WatchSubscriber>();
      const created: CollectionWatchEntry = {
        collectionId,
        subscribers,
        initialTickSeen: false,
        feed:            this.changeFeedFactory(
          async (after, head, signal) => {
            const wait = head ? '' : '&waitMs=25000';
            const endpoint = `/v1/collections/${ encodeURIComponent(collectionId) }/journal?after=${ encodeURIComponent(after) }&changesOnly=true${ head ? '&head=true' : wait }`;

            return this.api.json(endpoint, { signal });
          },
          (_seq, paths) => {
            this.handleFeedTick(created, paths);
          },
        ),
      };

      this.collectionWatches.set(collectionId, created);
      created.subscribers.set(session.sessionId, { session, onChanged });
      this.sessionToCollection.set(session.sessionId, collectionId);
      created.feed.start();
      entry = created;
    } else {
      entry.subscribers.set(session.sessionId, { session, onChanged });
      this.sessionToCollection.set(session.sessionId, session.collectionId);
    }

    return { ok: true, data: { watching: true } };
  }

  stopWatch(sessionId: string): FilesAppResult<FilesAppWatchResponse> {
    const collectionId = this.sessionToCollection.get(sessionId);

    if (!collectionId) {
      return { ok: true, data: { watching: false } };
    }

    this.sessionToCollection.delete(sessionId);
    const entry = this.collectionWatches.get(collectionId);

    if (entry) {
      entry.subscribers.delete(sessionId);

      if (entry.subscribers.size === 0) {
        this.collectionWatches.delete(collectionId);

        try {
          entry.feed.stop();
        } catch {
          // Stop errors must not disrupt teardown.
        }
      }
    }

    return { ok: true, data: { watching: false } };
  }

  dispose(): void {
    for (const entry of this.collectionWatches.values()) {
      try {
        entry.feed.stop();
      } catch {
        // Ignore feed stop errors on shutdown.
      }
    }

    this.collectionWatches.clear();
    this.sessionToCollection.clear();
  }

  async readBoundedStream(
    response: Response,
    maxBytes: number,
  ): Promise<{ ok: true; buffer: Buffer } | { ok: false; code: 'TOO_LARGE' | 'INTERNAL_ERROR'; error: string }> {
    const lengthHeader = response.headers.get('content-length');

    if (lengthHeader !== null) {
      const declared = Number(lengthHeader);

      if (Number.isFinite(declared) && declared > maxBytes) {
        await response.body?.cancel().catch(() => undefined);

        return this.fail('TOO_LARGE', `File exceeds maximum allowed size of ${ maxBytes } bytes.`);
      }
    }

    if (!response.body) {
      return { ok: true, buffer: Buffer.alloc(0) };
    }

    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;

    try {
      while (true) {
        const { done, value } = await reader.read();

        if (done) {
          break;
        }

        if (!value || value.byteLength === 0) {
          continue;
        }

        total += value.byteLength;

        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);

          return this.fail('TOO_LARGE', `File exceeds maximum allowed size of ${ maxBytes } bytes.`);
        }

        chunks.push(Buffer.from(value));
      }
    } catch (error: unknown) {
      await reader.cancel().catch(() => undefined);

      return this.fail('INTERNAL_ERROR', this.errorMessage(error, 'Failed while reading file stream.'));
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Ignore if reader already closed.
      }
    }

    return { ok: true, buffer: Buffer.concat(chunks, total) };
  }

  async findFileInFolder(
    collectionId: string,
    folder: string,
    fullPath: string,
  ): Promise<FilesRow | undefined> {
    for await (const page of FilesListingPager.pages<FilesRow>(
      (url) => this.api.listingRequest(url),
      '/v1/files',
      { collectionId, path: folder, trash: 'false' },
    )) {
      const match = page.find((candidate) => String(candidate?.path ?? '') === fullPath);

      if (match) {
        return match;
      }
    }

    return undefined;
  }

  private handleFeedTick(entry: CollectionWatchEntry, paths: string[]): void {
    if (!entry.initialTickSeen) {
      entry.initialTickSeen = true;

      if (!Array.isArray(paths) || paths.length === 0) {
        return;
      }
    }

    if (!Array.isArray(paths) || paths.length === 0) {
      return;
    }

    this.previewFolderCache?.invalidatePaths(entry.collectionId, paths);

    const timestamp = this.now();

    for (const subscriber of Array.from(entry.subscribers.values())) {
      const matched: string[] = [];
      const seen = new Set<string>();

      for (const rawPath of paths) {
        if (typeof rawPath !== 'string' || !rawPath) {
          continue;
        }

        const rel = this.pathPolicy.toRelativePath(subscriber.session.rootFolder, rawPath);

        if (!rel || seen.has(rel)) {
          continue;
        }

        if (!this.pathPolicy.isSafeDataFilename(rel, subscriber.session.manifest.files.read)) {
          continue;
        }

        seen.add(rel);
        matched.push(rel);
      }

      if (matched.length > 0) {
        try {
          subscriber.onChanged({
            sessionId: subscriber.session.sessionId,
            paths:     matched,
            timestamp,
          });
        } catch {
          // Subscriber callback errors must not interrupt other watchers.
        }
      }
    }
  }

  private parentFolder(fullPath: string): string {
    const dir = path.posix.dirname(fullPath);

    return dir === '.' ? '' : dir;
  }

  private mimeForExtension(extension: string): string {
    return DATA_EXTENSION_MIME[extension.toLowerCase()] ?? 'text/plain; charset=utf-8';
  }

  private errorMessage(error: unknown, fallback: string): string {
    return error instanceof Error && error.message ? error.message : fallback;
  }

  private fail<C extends FilesAppErrorCode>(code: C, error: string): { ok: false; code: C; error: string } {
    return { ok: false, code, error };
  }
}
