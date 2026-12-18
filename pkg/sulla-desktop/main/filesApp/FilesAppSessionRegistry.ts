// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { randomBytes, randomUUID } from 'node:crypto';

import {
  FILES_APP_MAX_SESSIONS_PER_WEBCONTENTS,
  type FilesAppManifest,
} from '@pkg/shared/filesAppBridge';

export interface FilesAppSessionRecord {
  sessionId:          string;
  ownerWebContentsId: number;
  authorityId:        string;
  grantId:            string;
  collectionId:       string;
  rootFolder:         string;
  manifestSha256:     string;
  manifest:           FilesAppManifest;
  activePage:         string;
  resolvedFileId:     string;
  previewToken:       string;
  nonce:              string;
  createdAt:          number;
}

export interface FilesAppCreateSessionInput {
  ownerWebContentsId: number;
  authorityId:        string;
  grantId:            string;
  collectionId:       string;
  rootFolder:         string;
  manifestSha256:     string;
  manifest:           FilesAppManifest;
  activePage:         string;
  resolvedFileId:     string;
  previewToken:       string;
  replaceSessionId?:  string;
}

interface InternalSessionEntry {
  record:   FilesAppSessionRecord;
  cleanups: (() => void)[];
}

/**
 * Tracks active main-process Sulla Files App sessions, enforces per-WebContents
 * session caps and ownership checks, indexes sessions by preview token, and
 * guarantees safe teardown of attached cleanup hooks on close or revocation.
 */
export class FilesAppSessionRegistry {
  private readonly sessions = new Map<string, InternalSessionEntry>();
  private readonly previewTokenIndex = new Map<string, string>();

  constructor(
    private readonly now: () => number = () => Date.now(),
    private readonly maxPerWebContents: number = FILES_APP_MAX_SESSIONS_PER_WEBCONTENTS,
  ) {}

  create(input: FilesAppCreateSessionInput): FilesAppSessionRecord {
    const existingForOwner = this.listByWebContents(input.ownerWebContentsId);
    const replacesOwnedSession = Boolean(
      input.replaceSessionId &&
      existingForOwner.some((record) => record.sessionId === input.replaceSessionId),
    );
    const effectiveActiveCount = replacesOwnedSession
      ? existingForOwner.length - 1
      : existingForOwner.length;

    if (effectiveActiveCount >= this.maxPerWebContents) {
      throw new Error(
        `Maximum active Files App sessions (${ this.maxPerWebContents }) reached for this window`,
      );
    }

    if (!input.previewToken) {
      throw new Error('previewToken is required to register a Files App session');
    }

    if (this.previewTokenIndex.has(input.previewToken)) {
      throw new Error('previewToken is already bound to an active Files App session');
    }

    const sessionId = randomUUID();
    const nonce = randomBytes(32).toString('hex');
    const record: FilesAppSessionRecord = {
      sessionId,
      ownerWebContentsId: input.ownerWebContentsId,
      authorityId:        input.authorityId,
      grantId:            input.grantId,
      collectionId:       input.collectionId,
      rootFolder:         input.rootFolder,
      manifestSha256:     input.manifestSha256,
      manifest:           input.manifest,
      activePage:         input.activePage,
      resolvedFileId:     input.resolvedFileId,
      previewToken:       input.previewToken,
      nonce,
      createdAt:          this.now(),
    };

    this.sessions.set(sessionId, { record, cleanups: [] });
    this.previewTokenIndex.set(input.previewToken, sessionId);

    return record;
  }

  getOwned(sessionId: string, ownerWebContentsId: number): FilesAppSessionRecord | null {
    const entry = this.sessions.get(sessionId);

    if (!entry || entry.record.ownerWebContentsId !== ownerWebContentsId) {
      return null;
    }

    return entry.record;
  }

  getByPreviewToken(previewToken: string): FilesAppSessionRecord | null {
    const sessionId = this.previewTokenIndex.get(previewToken);

    if (!sessionId) {
      return null;
    }

    return this.sessions.get(sessionId)?.record ?? null;
  }

  listByWebContents(webContentsId: number): FilesAppSessionRecord[] {
    const results: FilesAppSessionRecord[] = [];

    for (const entry of this.sessions.values()) {
      if (entry.record.ownerWebContentsId === webContentsId) {
        results.push(entry.record);
      }
    }

    return results;
  }

  listAll(): FilesAppSessionRecord[] {
    return Array.from(this.sessions.values(), (entry) => entry.record);
  }

  addCleanup(sessionId: string, fn: () => void): boolean {
    const entry = this.sessions.get(sessionId);

    if (!entry) {
      return false;
    }

    entry.cleanups.push(fn);

    return true;
  }

  close(sessionId: string): FilesAppSessionRecord | null {
    return this.removeSession(sessionId);
  }

  revokeByWebContents(webContentsId: number): FilesAppSessionRecord[] {
    return this.revokeMatching((record) => record.ownerWebContentsId === webContentsId);
  }

  revokeByGrant(authorityId: string, collectionId: string, rootFolder: string): FilesAppSessionRecord[] {
    return this.revokeMatching(
      (record) =>
        record.authorityId === authorityId &&
        record.collectionId === collectionId &&
        record.rootFolder === rootFolder,
    );
  }

  revokeByGrantWithMismatchedManifest(
    authorityId: string,
    collectionId: string,
    rootFolder: string,
    manifestSha256: string,
  ): FilesAppSessionRecord[] {
    return this.revokeMatching(
      (record) =>
        record.authorityId === authorityId &&
        record.collectionId === collectionId &&
        record.rootFolder === rootFolder &&
        record.manifestSha256 !== manifestSha256,
    );
  }

  revokeByAuthority(authorityId: string): FilesAppSessionRecord[] {
    return this.revokeMatching((record) => record.authorityId === authorityId);
  }

  revokeAll(): FilesAppSessionRecord[] {
    return this.revokeMatching(() => true);
  }

  private revokeMatching(predicate: (record: FilesAppSessionRecord) => boolean): FilesAppSessionRecord[] {
    const matchingIds: string[] = [];

    for (const [sessionId, entry] of this.sessions.entries()) {
      if (predicate(entry.record)) {
        matchingIds.push(sessionId);
      }
    }

    const revoked: FilesAppSessionRecord[] = [];

    for (const sessionId of matchingIds) {
      const removed = this.removeSession(sessionId);

      if (removed) {
        revoked.push(removed);
      }
    }

    return revoked;
  }

  private removeSession(sessionId: string): FilesAppSessionRecord | null {
    const entry = this.sessions.get(sessionId);

    if (!entry) {
      return null;
    }

    this.sessions.delete(sessionId);

    if (this.previewTokenIndex.get(entry.record.previewToken) === sessionId) {
      this.previewTokenIndex.delete(entry.record.previewToken);
    }

    for (const cleanup of entry.cleanups) {
      try {
        cleanup();
      } catch {
        // Cleanup hooks must never prevent remaining sessions or hooks from running.
      }
    }

    return entry.record;
  }
}
