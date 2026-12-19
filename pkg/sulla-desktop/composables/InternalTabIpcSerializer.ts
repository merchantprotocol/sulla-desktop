// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { toRaw } from 'vue';

import type { WorkspaceDocumentFile } from '@pkg/shared/workspaceTabRequest';

import type { BrowserTab } from './useBrowserTabs';

/**
 * Recursively unwraps Vue reactive/readonly Proxies and produces deep plain,
 * structured-clone-safe payloads for Electron `internal-tab-view:*` IPC.
 */
export class InternalTabIpcSerializer {
  private static readonly MAX_UNWRAP_DEPTH = 16;

  /**
   * Produce a deep plain structured-clone-safe tab descriptor for IPC:
   * - Strips transient `openStartedAt`
   * - Omits `undefined` keys (preserving owner `customTitle` on non-chat tabs)
   * - Deeply clones nested objects (`documentFile`, `filesNavigation`,
   *   `agentChat`, `supportSession`, `transferState`, etc.) with zero Proxies
   */
  serializeTabDescriptor(tab: BrowserTab): BrowserTab {
    const raw = this.unwrap(tab) as unknown as Record<string, unknown>;
    if (!raw || typeof raw !== 'object') {
      return {} as BrowserTab;
    }
    const seen = new WeakSet<object>();
    seen.add(raw);

    const result: Record<string, unknown> = {};
    for (const key of Object.keys(raw)) {
      if (key === 'openStartedAt') continue;

      let value: unknown;
      try {
        value = raw[key];
      } catch {
        continue;
      }
      if (value === undefined) continue;

      if (key === 'documentFile' && value && typeof value === 'object') {
        result.documentFile = this.serializeDocumentFile(value as WorkspaceDocumentFile);
        continue;
      }

      const plain = this.cloneValue(value, seen);
      if (plain !== undefined) {
        result[key] = plain;
      }
    }

    return result as unknown as BrowserTab;
  }

  /**
   * Produce a plain structured-clone-safe `WorkspaceDocumentFile`, preserving
   * finite `reloadNonce` when present and omitting `undefined` keys.
   */
  serializeDocumentFile(doc: WorkspaceDocumentFile): WorkspaceDocumentFile {
    const raw = this.unwrap(doc) as unknown as Record<string, unknown>;
    const result: WorkspaceDocumentFile = {
      fileId: typeof raw?.fileId === 'string' ? raw.fileId : '',
      path:   typeof raw?.path === 'string' ? raw.path : '',
    };

    if (typeof raw?.collectionId === 'string') {
      result.collectionId = raw.collectionId;
    }
    if (typeof raw?.reloadNonce === 'number' && Number.isFinite(raw.reloadNonce)) {
      result.reloadNonce = raw.reloadNonce;
    }

    return result;
  }

  /**
   * Recursively unwrap Vue reactive Proxies and strip non-cloneable values
   * (functions, symbols, undefined object properties, circular references).
   */
  toPlainValue(value: unknown): unknown {
    return this.cloneValue(value, new WeakSet<object>());
  }

  private cloneValue(value: unknown, seen: WeakSet<object>): unknown {
    if (value === null) return null;

    const valueType = typeof value;
    if (valueType === 'string' || valueType === 'boolean' || valueType === 'number' || valueType === 'bigint') {
      return value;
    }
    if (valueType === 'undefined' || valueType === 'function' || valueType === 'symbol') {
      return undefined;
    }

    const raw = this.unwrap(value);
    if (!raw || typeof raw !== 'object') {
      return this.cloneValue(raw, seen);
    }
    if (raw instanceof Date) {
      return new Date(raw.getTime());
    }
    if (raw instanceof RegExp) {
      return new RegExp(raw.source, raw.flags);
    }
    if (seen.has(raw)) {
      return undefined;
    }

    seen.add(raw);
    try {
      if (Array.isArray(raw)) {
        const items: unknown[] = [];
        for (const entry of raw) {
          const cloned = this.cloneValue(entry, seen);
          if (cloned !== undefined) items.push(cloned);
        }
        return items;
      }

      const plain: Record<string, unknown> = {};
      for (const key of Object.keys(raw)) {
        let entryValue: unknown;
        try {
          entryValue = (raw as Record<string, unknown>)[key];
        } catch {
          continue;
        }
        const cloned = this.cloneValue(entryValue, seen);
        if (cloned !== undefined) {
          plain[key] = cloned;
        }
      }
      return plain;
    } finally {
      seen.delete(raw);
    }
  }

  private unwrap<T>(value: T): T {
    if (!value || typeof value !== 'object') return value;

    let current: unknown = value;
    let next: unknown = toRaw(current);
    let depth = 0;
    while (next && typeof next === 'object' && next !== current && depth < InternalTabIpcSerializer.MAX_UNWRAP_DEPTH) {
      current = next;
      next = toRaw(current);
      depth += 1;
    }
    return current as T;
  }
}
