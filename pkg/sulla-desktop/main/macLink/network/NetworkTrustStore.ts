// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { NetworkTrustDecision } from '../../../shared/macLinkNetworkTrust';

export type { NetworkTrustDecision } from '../../../shared/macLinkNetworkTrust';

export interface NetworkTrustRecord {
  key: string;
  decision: NetworkTrustDecision;
  displayName: string | null;
}

export interface NetworkTrustFileSystem {
  readFile(filePath: string, encoding: 'utf8'): Promise<string>;
  mkdir(directoryPath: string, options: { recursive: true }): Promise<unknown>;
  writeFile(filePath: string, data: string, options: { encoding: 'utf8'; mode: number }): Promise<void>;
  rename(oldPath: string, newPath: string): Promise<void>;
  unlink(filePath: string): Promise<void>;
}

export class NodeNetworkTrustFileSystem implements NetworkTrustFileSystem {
  readFile(filePath: string, encoding: 'utf8'): Promise<string> { return readFile(filePath, encoding) }
  mkdir(directoryPath: string, options: { recursive: true }): Promise<unknown> { return mkdir(directoryPath, options) }
  writeFile(filePath: string, data: string, options: { encoding: 'utf8'; mode: number }): Promise<void> { return writeFile(filePath, data, options) }
  rename(oldPath: string, newPath: string): Promise<void> { return rename(oldPath, newPath) }
  unlink(filePath: string): Promise<void> { return unlink(filePath) }
}

/** Stores exactly one current decision and optional display label per gateway+subnet identity. */
export class NetworkTrustStore {
  private readonly records = new Map<string, NetworkTrustRecord>();
  private loaded = false;
  private loading: Promise<void> | null = null;
  private mutationQueue: Promise<void> = Promise.resolve();
  private tempSequence = 0;

  constructor(private readonly filePath: string, private readonly files: NetworkTrustFileSystem) {}

  async load(): Promise<void> {
    await this.ensureLoaded();
  }

  async get(key: string): Promise<NetworkTrustRecord | null> {
    await this.ensureLoaded();
    await this.mutationQueue.catch(() => undefined);
    const record = this.records.get(key);
    return record ? { ...record } : null;
  }

  async set(key: string, decision: NetworkTrustDecision, displayName: string | null): Promise<void> {
    await this.enqueueMutation(async() => {
      this.requireKey(key);
      const normalizedName = typeof displayName === 'string' ? displayName.trim() || null : null;
      this.records.set(key, { key, decision, displayName: normalizedName });
      await this.persist();
    });
  }

  async list(): Promise<NetworkTrustRecord[]> {
    await this.ensureLoaded();
    await this.mutationQueue.catch(() => undefined);
    return [...this.records.values()].map(record => ({ ...record })).sort((left, right) => left.key.localeCompare(right.key));
  }

  async forget(key: string): Promise<void> {
    await this.enqueueMutation(async() => {
      this.requireKey(key);
      if (!this.records.delete(key)) return;
      await this.persist();
    });
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    if (!this.loading) {
      this.loading = this.readRecords().finally(() => { this.loading = null; });
    }
    await this.loading;
  }

  private async readRecords(): Promise<void> {
    try {
      const source = await this.files.readFile(this.filePath, 'utf8');
      const parsed: unknown = JSON.parse(source);
      if (parsed && typeof parsed === 'object' && Array.isArray((parsed as { networks?: unknown }).networks)) {
        for (const candidate of (parsed as { networks: unknown[] }).networks) {
          const record = this.parseRecord(candidate);
          if (record) this.records.set(record.key, record);
        }
      }
      this.loaded = true;
    } catch (error) {
      if (this.isMissingFile(error)) {
        this.loaded = true;
        return;
      }
      if (error instanceof SyntaxError) {
        this.records.clear();
        this.loaded = true;
        return;
      }
      throw error;
    }
  }

  private parseRecord(value: unknown): NetworkTrustRecord | null {
    if (!value || typeof value !== 'object') return null;
    const candidate = value as Record<string, unknown>;
    if (typeof candidate.key !== 'string' || !candidate.key.trim()) return null;
    if (candidate.decision !== 'trusted' && candidate.decision !== 'not-now' && candidate.decision !== 'public') return null;
    const displayName = typeof candidate.displayName === 'string' ? candidate.displayName.trim() || null : null;
    return { key: candidate.key, decision: candidate.decision, displayName };
  }

  private async enqueueMutation(mutation: () => Promise<void>): Promise<void> {
    const queued = this.mutationQueue.catch(() => undefined).then(async() => {
      await this.ensureLoaded();
      await mutation();
    });
    this.mutationQueue = queued;
    await queued;
  }

  private async persist(): Promise<void> {
    await this.files.mkdir(dirname(this.filePath), { recursive: true });
    const tempPath = `${this.filePath}.tmp-${process.pid}-${++this.tempSequence}`;
    const content = `${JSON.stringify({ version: 1, networks: [...this.records.values()] }, null, 2)}\n`;
    try {
      await this.files.writeFile(tempPath, content, { encoding: 'utf8', mode: 0o600 });
      await this.files.rename(tempPath, this.filePath);
    } catch (error) {
      await this.files.unlink(tempPath).catch(() => undefined);
      throw error;
    }
  }

  private requireKey(key: string): void {
    if (typeof key !== 'string' || !key.trim()) throw new Error('A network identity key is required.');
  }

  private isMissingFile(error: unknown): boolean {
    return !!error && typeof error === 'object' && (error as { code?: string }).code === 'ENOENT';
  }
}
