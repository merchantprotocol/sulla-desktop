// SPDX-License-Identifier: GPL-2.0-or-later

import path from 'node:path';

import { ProviderLimitSignal } from '../../../vault-broker/ProviderLimitSignal';
import { SullaSettingsModel } from '../../database/models/SullaSettingsModel';
import { FileQuotaGateStore, type QuotaGateStoreSnapshot } from './FileQuotaGateStore';

import type { QuotaGateStore } from './QuotaGateStore';
import type { QuotaGateEntry } from './QuotaGateTypes';

interface QuotaWaitSettingsRepository {
  get(property: string, defaultValue?: unknown): Promise<unknown>;
  set(property: string, value: unknown, cast?: string): Promise<void>;
  getFallbackFilePath(): string;
}

/** Persists waits through SullaSettings and keeps an atomic file mirror for storage outages. */
export class SullaSettingsQuotaGateStore implements QuotaGateStore {
  static readonly SETTING_KEY = 'providerQuotaWaits';
  private fileStore?: FileQuotaGateStore;

  constructor(private readonly settings: QuotaWaitSettingsRepository = SullaSettingsModel) {}

  async load(): Promise<QuotaGateEntry[]> {
    let settingsSnapshot: QuotaGateStoreSnapshot | undefined;
    let fileSnapshot: QuotaGateStoreSnapshot | undefined;
    try {
      const saved = await this.settings.get(SullaSettingsQuotaGateStore.SETTING_KEY, null);
      if (Array.isArray(saved)) {
        settingsSnapshot = { entries: this.sanitizeEntries(saved) };
      } else if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
        const record = saved as Record<string, unknown>;
        if (Array.isArray(record.entries)) {
          const savedAtMs = typeof record.savedAtMs === 'number' && Number.isFinite(record.savedAtMs) && record.savedAtMs >= 0
            ? record.savedAtMs
            : undefined;
          settingsSnapshot = {
            entries: this.sanitizeEntries(record.entries),
            ...(savedAtMs !== undefined ? { savedAtMs } : {}),
          };
        }
      }
    } catch {
      // Database/Redis outages fall through to the atomic bootstrap-file mirror.
    }
    try {
      fileSnapshot = await this.fileStoreOrUndefined()?.loadSnapshot();
    } catch {
      // Keep whichever valid store was readable; gate startup must not fail on persistence trouble.
    }
    if (settingsSnapshot && fileSnapshot) {
      if (settingsSnapshot.savedAtMs !== undefined && fileSnapshot.savedAtMs !== undefined) {
        return settingsSnapshot.savedAtMs >= fileSnapshot.savedAtMs ? settingsSnapshot.entries : fileSnapshot.entries;
      }
      if (settingsSnapshot.savedAtMs !== undefined) return settingsSnapshot.entries;
      if (fileSnapshot.savedAtMs !== undefined) return fileSnapshot.entries;
      return this.merge(settingsSnapshot.entries, fileSnapshot.entries);
    }
    return settingsSnapshot?.entries ?? fileSnapshot?.entries ?? [];
  }

  async save(entries: QuotaGateEntry[]): Promise<void> {
    if (this.isRendererProcess()) {
      throw new Error('Provider quota waits can only be persisted from the Electron main process.');
    }
    const safeEntries = this.sanitizeEntries(entries);
    const fileStore = this.fileStoreOrUndefined();
    const savedAtMs = Date.now();
    const value = { version: 1, savedAtMs, entries: safeEntries };
    const results = await Promise.allSettled([
      this.settings.set(SullaSettingsQuotaGateStore.SETTING_KEY, value, 'json'),
      ...(fileStore ? [fileStore.saveSnapshot(safeEntries, savedAtMs)] : []),
    ]);
    if (results.some(result => result.status === 'fulfilled')) return;
    const firstFailure = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
    throw firstFailure?.reason ?? new Error('Could not persist provider quota waits.');
  }

  private fileStoreOrUndefined(): FileQuotaGateStore | undefined {
    if (this.fileStore) return this.fileStore;
    try {
      this.fileStore = new FileQuotaGateStore(path.dirname(this.settings.getFallbackFilePath()));
      return this.fileStore;
    } catch {
      return undefined;
    }
  }

  private isRendererProcess(): boolean {
    try {
      return typeof process !== 'undefined' && process.type === 'renderer';
    } catch {
      return false;
    }
  }

  private merge(...sets: QuotaGateEntry[][]): QuotaGateEntry[] {
    const entries = new Map<string, QuotaGateEntry>();
    for (const entry of sets.flat()) {
      const key = `${ entry.providerId.toLowerCase() }\u0000${ entry.accountRef ?? '' }`;
      const existing = entries.get(key);
      if (!existing || entry.untilMs > existing.untilMs) entries.set(key, entry);
    }
    return [...entries.values()];
  }

  /** Retain only fields safe for persistence; raw account ids and unknown provider text are discarded. */
  private sanitizeEntries(value: unknown): QuotaGateEntry[] {
    if (!Array.isArray(value)) return [];
    const entries: QuotaGateEntry[] = [];
    for (const row of value) {
      if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
      const candidate = row as Record<string, unknown>;
      const providerId = typeof candidate.providerId === 'string' ? candidate.providerId : '';
      if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/.test(providerId)) continue;
      if (candidate.kind !== 'quota' && candidate.kind !== 'rate_limit') continue;
      const untilMs = Number(candidate.untilMs);
      const sinceMs = Number(candidate.sinceMs);
      if (!Number.isFinite(untilMs) || untilMs <= 0 || !Number.isFinite(sinceMs) || sinceMs < 0) continue;
      const accountRef = typeof candidate.accountRef === 'string' && /^[a-f0-9]{8,64}$/.test(candidate.accountRef)
        ? candidate.accountRef : undefined;
      if (candidate.accountRef !== undefined && accountRef === undefined) continue;
      const code = ProviderLimitSignal.safeCode(candidate.code);
      const attempts = Number(candidate.attempts);
      entries.push({
        providerId,
        ...(accountRef ? { accountRef } : {}),
        kind: candidate.kind,
        ...(code ? { code } : {}),
        untilMs,
        attempts: Number.isFinite(attempts) && attempts > 0 ? Math.min(Math.floor(attempts), 64) : 1,
        sinceMs,
        providerReset: candidate.providerReset === true,
        ...(candidate.notIncluded === true ? { notIncluded: true } : {}),
      });
    }
    return entries;
  }
}
