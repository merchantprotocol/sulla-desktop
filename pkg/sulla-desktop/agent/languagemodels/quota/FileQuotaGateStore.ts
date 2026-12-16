// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

import { ProviderLimitSignal } from '../../../vault-broker/ProviderLimitSignal';

import type { QuotaGateStore } from './QuotaGateStore';
import type { QuotaGateEntry } from './QuotaGateTypes';

interface QuotaGateFile {
  version: number;
  savedAtMs?: number;
  entries: unknown[];
}

export interface QuotaGateStoreSnapshot {
  entries: QuotaGateEntry[];
  savedAtMs?: number;
}

/**
 * Writes the gate's entries to one small JSON file in the given directory,
 * atomically (temp file + rename) so a crash mid-write never leaves a torn
 * file. Reads drop anything malformed; only whitelisted, non-secret fields
 * are ever written.
 */
export class FileQuotaGateStore implements QuotaGateStore {
  static readonly FILE_NAME = 'provider-quota-gate.json';
  private static readonly VERSION = 1;
  private static readonly PROVIDER_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
  private static readonly ACCOUNT_REF = /^[a-f0-9]{8,64}$/;

  private readonly filePath: string;

  constructor(private readonly directory: string) {
    this.filePath = path.join(directory, FileQuotaGateStore.FILE_NAME);
  }

  async load(): Promise<QuotaGateEntry[]> {
    return (await this.loadSnapshot()).entries;
  }

  async loadSnapshot(): Promise<QuotaGateStoreSnapshot> {
    let raw: string;
    try {
      raw = await fs.readFile(this.filePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { entries: [] };
      throw error;
    }
    let parsed: Partial<QuotaGateFile>;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { entries: [] };
    }
    if (!parsed || !Array.isArray(parsed.entries)) return { entries: [] };
    const savedAtMs = typeof parsed.savedAtMs === 'number' && Number.isFinite(parsed.savedAtMs) && parsed.savedAtMs >= 0
      ? parsed.savedAtMs
      : undefined;
    return {
      entries: parsed.entries
        .map(entry => this.sanitize(entry))
        .filter((entry): entry is QuotaGateEntry => entry !== undefined),
      ...(savedAtMs !== undefined ? { savedAtMs } : {}),
    };
  }

  async save(entries: QuotaGateEntry[]): Promise<void> {
    await this.saveSnapshot(entries, Date.now());
  }

  async saveSnapshot(entries: QuotaGateEntry[], savedAtMs: number): Promise<void> {
    if (this.isRendererProcess()) {
      throw new Error('Provider quota waits can only be persisted from the Electron main process.');
    }
    const body: QuotaGateFile = {
      version: FileQuotaGateStore.VERSION,
      ...(Number.isFinite(savedAtMs) && savedAtMs >= 0 ? { savedAtMs } : {}),
      entries: entries
        .map(entry => this.sanitize(entry))
        .filter((entry): entry is QuotaGateEntry => entry !== undefined),
    };
    await fs.mkdir(this.directory, { recursive: true });
    const temp = `${ this.filePath }.${ process.pid }.${ randomBytes(4).toString('hex') }.tmp`;
    try {
      await fs.writeFile(temp, JSON.stringify(body), { encoding: 'utf8', mode: 0o600 });
      await fs.rename(temp, this.filePath);
    } catch (error) {
      await fs.rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  /** Copies only known, non-secret fields; undefined when the entry is unusable. */
  private sanitize(value: unknown): QuotaGateEntry | undefined {
    if (!value || typeof value !== 'object') return undefined;
    const entry = value as Record<string, unknown>;
    const providerId = typeof entry.providerId === 'string' ? entry.providerId : '';
    if (!FileQuotaGateStore.PROVIDER_ID.test(providerId)) return undefined;
    if (entry.kind !== 'quota' && entry.kind !== 'rate_limit') return undefined;
    const untilMs = Number(entry.untilMs);
    const sinceMs = Number(entry.sinceMs);
    const attempts = Number(entry.attempts);
    if (!Number.isFinite(untilMs) || untilMs <= 0 || !Number.isFinite(sinceMs) || sinceMs < 0) return undefined;
    const accountRef = typeof entry.accountRef === 'string' && FileQuotaGateStore.ACCOUNT_REF.test(entry.accountRef)
      ? entry.accountRef
      : undefined;
    if (entry.accountRef !== undefined && accountRef === undefined) return undefined;
    const code = ProviderLimitSignal.safeCode(entry.code);
    return {
      providerId,
      ...(accountRef ? { accountRef } : {}),
      kind:          entry.kind,
      ...(code ? { code } : {}),
      untilMs,
      attempts:      Number.isFinite(attempts) && attempts > 0 ? Math.min(Math.floor(attempts), 64) : 1,
      sinceMs,
      providerReset: entry.providerReset === true,
      ...(entry.notIncluded === true ? { notIncluded: true } : {}),
    };
  }

  private isRendererProcess(): boolean {
    try {
      return typeof process !== 'undefined' && process.type === 'renderer';
    } catch {
      return false;
    }
  }
}
