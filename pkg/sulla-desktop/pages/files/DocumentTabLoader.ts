// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { ipcRenderer } from '@pkg/utils/ipcRenderer';

import {
  filesItem,
  type FilesApiCollection,
  type FilesApiFile,
} from '../../../../services/sulla-files/web-src/filesApiModels';
import type { FilesItem } from './types';

export interface DocumentTabIpc {
  invoke(channel: string, ...args: unknown[]): Promise<unknown>;
}

export interface DocumentLoadTarget {
  fileId: string;
  collectionId?: string;
}

export interface ResolvedDocumentTab {
  item: FilesItem;
  collectionId: string;
}

type FilesMetadataRecord = FilesApiFile & {
  collection_id?: string;
  collectionId?: string;
};

/**
 * Resolves a single document tab directly via `sulla-files:collections` and
 * `sulla-files:metadata` without cold-booting the File Manager snapshot, enforces
 * fail-closed collection membership, classifies transient Files startup errors,
 * and sanitizes IPC wrapper noise from user-facing messages.
 */
export class DocumentTabLoader {
  private static readonly DEFAULT_STARTUP_RETRY_DELAYS_MS: readonly number[] = [500, 1_000, 2_000, 3_000];
  private static readonly NO_COLLECTION_ERROR =
    'No Files collection is available yet. Wait for Files to finish starting, then try again.';
  private static readonly TRANSIENT_CODES: ReadonlySet<string> = new Set([
    'ECONNREFUSED',
    'ECONNRESET',
    'ETIMEDOUT',
    'EPIPE',
  ]);
  private static readonly PERMANENT_AUTH_OR_MISSING_RE =
    /\b(?:401|403|404)\b|do not have access|permission denied|forbidden|unauthorized/i;
  private static readonly TRANSIENT_STARTUP_RE = new RegExp(
    [
      'Files unlock was superseded',
      'Files is shutting down',
      'Files is locked(?: with the application)?',
      'FILES_LOCKED',
      'No Files collection is available yet',
      'Files service is unavailable',
      'Files service identity unavailable',
      'Files temporarily unavailable',
      'Files secure bootstrap failed',
      'service unavailable',
      'ECONNREFUSED',
      'ECONNRESET',
      'ETIMEDOUT',
      'EPIPE',
      'fetch failed',
      'socket hang up',
      '\\b503\\b',
      '\\bstarting\\b',
      '\\brestarting\\b',
      '\\bnot ready\\b',
      '\\bunlocking\\b',
    ].join('|'),
    'i',
  );

  private readonly startupRetryDelaysMs: readonly number[];

  constructor(
    private readonly ipc: DocumentTabIpc = ipcRenderer,
    startupRetryDelaysMs: readonly number[] = DocumentTabLoader.DEFAULT_STARTUP_RETRY_DELAYS_MS,
  ) {
    this.startupRetryDelaysMs =
      startupRetryDelaysMs.length > 0 ? startupRetryDelaysMs : DocumentTabLoader.DEFAULT_STARTUP_RETRY_DELAYS_MS;
  }

  /**
   * Direct single-document resolution with fail-closed collection validation.
   *
   * Error evaluation order (MF-1):
   * 1. `collections` rejection always propagates first (so 404 metadata never masks 403/startup).
   * 2. Empty `collections` throws a transient startup error so boot polling continues.
   * 3. `metadata` rejection propagates only when transient; otherwise returns `null`.
   * 4. Record must match `target.fileId`, not be deleted, and belong to an accessible collection
   *    (never falling back to a default collection).
   */
  async resolveDocument(target: DocumentLoadTarget): Promise<ResolvedDocumentTab | null> {
    const [collectionsResult, metadataResult] = await Promise.allSettled([
      this.ipc.invoke('sulla-files:collections') as Promise<FilesApiCollection[]>,
      this.ipc.invoke('sulla-files:metadata', { fileId: target.fileId }) as Promise<FilesMetadataRecord | null | undefined>,
    ]);

    if (collectionsResult.status === 'rejected') {
      throw collectionsResult.reason;
    }

    const collections = Array.isArray(collectionsResult.value) ? collectionsResult.value : [];
    const accessibleCollectionIds = new Set(
      collections
        .map(collection => (collection && typeof collection.id === 'string' ? collection.id : ''))
        .filter(Boolean),
    );
    if (accessibleCollectionIds.size === 0) {
      throw new Error(DocumentTabLoader.NO_COLLECTION_ERROR);
    }

    if (metadataResult.status === 'rejected') {
      if (this.isTransientStartupError(metadataResult.reason)) {
        throw metadataResult.reason;
      }
      return null;
    }

    const record = metadataResult.value;
    if (!target.fileId || !record || record.id !== target.fileId) {
      return null;
    }

    const found = filesItem(record);
    if (found.deletedAt) {
      return null;
    }

    const rawCollectionId = record.collection_id ?? record.collectionId;
    const recordCollectionId = typeof rawCollectionId === 'string' ? rawCollectionId.trim() : '';
    if (!recordCollectionId) {
      return null;
    }

    if (target.collectionId) {
      if (!accessibleCollectionIds.has(target.collectionId) || recordCollectionId !== target.collectionId) {
        return null;
      }
      return { item: found, collectionId: target.collectionId };
    }

    if (!accessibleCollectionIds.has(recordCollectionId)) {
      return null;
    }

    return { item: found, collectionId: recordCollectionId };
  }

  /** Returns true when an error represents a transient Files startup, unlock, or container readiness failure. */
  isTransientStartupError(error: unknown): boolean {
    const status = this.extractStatusCode(error);
    if (status === 401 || status === 403 || status === 404) return false;
    if (status === 503) return true;

    const code = this.extractErrorCode(error);
    if (code && DocumentTabLoader.TRANSIENT_CODES.has(code.toUpperCase())) return true;

    const message = this.extractRawMessage(error);
    if (!message) return false;
    if (DocumentTabLoader.PERMANENT_AUTH_OR_MISSING_RE.test(message)) return false;
    return DocumentTabLoader.TRANSIENT_STARTUP_RE.test(message);
  }

  /** Strips Electron IPC invocation wrappers and nested error prefixes before surfacing copy in the UI. */
  sanitizeErrorMessage(error: unknown, fallback = 'This file is no longer available'): string {
    let message = this.extractRawMessage(error).trim();
    if (!message) return fallback;
    let previous = '';
    while (message !== previous) {
      previous = message;
      message = message
        .replace(/^Error invoking remote method ['"][^'"]*['"]:\s*/i, '')
        .replace(/^[A-Za-z0-9_]*Error:\s*/i, '')
        .trim();
    }
    message = message.replace(/^(?:401|403)\s+(?=\S)/, '').trim();
    return message || fallback;
  }

  /** Capped backoff schedule for continuous startup polling (repeating at the final delay). */
  retryDelayMs(attempt: number): number {
    const index = Math.min(Math.max(0, attempt), this.startupRetryDelaysMs.length - 1);
    return this.startupRetryDelaysMs[index];
  }

  private extractRawMessage(error: unknown): string {
    if (error instanceof Error) return error.message;
    if (typeof error === 'string') return error;
    if (error && typeof error === 'object' && 'message' in error && typeof (error as { message: unknown }).message === 'string') {
      return (error as { message: string }).message;
    }
    return '';
  }

  private extractStatusCode(error: unknown): number | undefined {
    if (error && typeof error === 'object' && 'status' in error && typeof (error as { status: unknown }).status === 'number') {
      return (error as { status: number }).status;
    }
    return undefined;
  }

  private extractErrorCode(error: unknown): string {
    if (error && typeof error === 'object' && 'code' in error && typeof (error as { code: unknown }).code === 'string') {
      return (error as { code: string }).code;
    }
    return '';
  }
}
