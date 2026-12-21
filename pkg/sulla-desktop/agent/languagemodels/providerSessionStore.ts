// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import * as fs from 'fs/promises';
import * as path from 'path';

import { redisClient } from '../database/RedisClient';

import paths from '@pkg/utils/paths';

const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;
/**
 * Subconscious runs (memory elephant/goldfish, summarizer, digester) get a fresh `subconscious_<ts>_<n>` conversation id per run and
 * are never resumed after it ends, so their provider sessions only need to
 * outlive one run. Keeping them for the 7-day default piled up hundreds of
 * dead keys in Redis and provider-sessions.json.
 */
const EPHEMERAL_SESSION_TTL_SECONDS = 60 * 60;
const MAX_ENTRIES = 2_000;

/** True for `<provider>_session:subconscious_…` keys. */
export function isEphemeralSessionKey(key: string): boolean {
  const separator = key.indexOf(':');
  return separator >= 0 && key.slice(separator + 1).startsWith('subconscious_');
}

interface SessionEntry {
  sessionId: string;
  expiresAt: number;
  updatedAt: number;
}

interface SessionFile {
  entries: Record<string, SessionEntry>;
}

export interface SessionCache {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds?: number): Promise<unknown>;
  del(key: string): Promise<unknown>;
}

export interface ProviderSessionStoreOptions {
  filePath?:   string;
  cache?:      SessionCache;
  ttlSeconds?: number;
  ephemeralTtlSeconds?: number;
  now?:        () => number;
}

// All instances in this process share the mutation queue because they write one file.
let mutationQueue = Promise.resolve();

export class ProviderSessionStore {
  private readonly filePath: string;
  private readonly cache: SessionCache;
  private readonly ttlSeconds: number;
  private readonly ephemeralTtlSeconds: number;
  private readonly now: () => number;

  constructor(options: ProviderSessionStoreOptions = {}) {
    this.filePath = options.filePath ?? path.join(paths.appHome, 'provider-sessions.json');
    this.cache = options.cache ?? redisClient;
    this.ttlSeconds = options.ttlSeconds ?? SESSION_TTL_SECONDS;
    this.ephemeralTtlSeconds = Math.min(this.ttlSeconds, options.ephemeralTtlSeconds ?? EPHEMERAL_SESSION_TTL_SECONDS);
    this.now = options.now ?? Date.now;
  }

  async get(key: string): Promise<string | undefined> {
    try {
      const cached = await this.cache.get(key);
      if (cached) return cached;
    } catch { /* Durable storage is the fallback when Redis is unavailable. */ }

    const file = await this.readFile();
    const entry = file.entries[key];
    if (!entry) return undefined;
    const now = this.now();
    if (typeof entry.sessionId !== 'string' || !Number.isFinite(entry.expiresAt) || entry.expiresAt <= now) {
      await this.mutate((entries) => {
        if (!entries[key] || entries[key].expiresAt <= now) delete entries[key];
      });
      return undefined;
    }

    const remainingSeconds = Math.max(1, Math.ceil((entry.expiresAt - now) / 1_000));
    try { await this.cache.set(key, entry.sessionId, remainingSeconds) } catch { /* non-fatal */ }
    return entry.sessionId;
  }

  async set(key: string, sessionId: string): Promise<void> {
    const now = this.now();
    const ttlSeconds = this.ttlFor(key);
    await Promise.all([
      this.mutate(entries => {
        entries[key] = { sessionId, updatedAt: now, expiresAt: now + ttlSeconds * 1_000 };
      }),
      this.cache.set(key, sessionId, ttlSeconds).catch(() => undefined),
    ]);
  }

  /**
   * Compare and update a file-only value under the provider session mutation
   * queue. Accounting watermarks must not read stale values from the cache.
   */
  async updateDurable(key: string, update: (previous: string | undefined) => string | undefined): Promise<void> {
    await this.mutate((entries, now) => {
      const value = update(entries[key]?.sessionId);
      if (value === undefined) return false;
      entries[key] = { sessionId: value, updatedAt: now, expiresAt: now + this.ttlFor(key) * 1_000 };
      return true;
    });
  }

  private ttlFor(key: string): number {
    return isEphemeralSessionKey(key) ? this.ephemeralTtlSeconds : this.ttlSeconds;
  }

  async delete(key: string): Promise<void> {
    await Promise.all([
      this.mutate(entries => delete entries[key]),
      this.cache.del(key).catch(() => undefined),
    ]);
  }

  /** Removes every durable and cached entry whose key starts with `prefix`; returns the removed keys. */
  async deleteByPrefix(prefix: string): Promise<string[]> {
    if (!prefix) throw new Error('Provider session prefix must not be empty');
    const removed: string[] = [];
    await this.mutate(entries => {
      for (const key of Object.keys(entries)) {
        if (!key.startsWith(prefix)) continue;
        removed.push(key);
        delete entries[key];
      }
    });
    await Promise.all(removed.map(key => this.cache.del(key).catch(() => undefined)));
    return removed;
  }

  private static readonly UUID_SEGMENT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  /**
   * Removes every provider's stored session for one conversation/thread id,
   * whatever provider ran it: `<provider>_session:<threadId>` (Claude Code and
   * generic CLI agents), `<provider>_session:<threadId>@<model>` (Codex), and
   * anchored Antigravity keys (`container:<threadId>`, `<uuid>:<threadId>`,
   * `container:<uuid>:<threadId>`, with optional `@<model>` suffix).
   * Returns the removed keys.
   */
  async deleteForThread(threadId: string): Promise<string[]> {
    if (!threadId) throw new Error('Provider session thread id must not be empty');
    const removed: string[] = [];
    await this.mutate(entries => {
      for (const key of Object.keys(entries)) {
        if (!this.keyBelongsToThread(key, threadId)) continue;
        removed.push(key);
        delete entries[key];
      }
    });
    await Promise.all(removed.map(key => this.cache.del(key).catch(() => undefined)));
    return removed;
  }

  private keyBelongsToThread(key: string, threadId: string): boolean {
    const separator = key.indexOf('_session:');
    if (separator < 0) return false;
    let conversation = key.slice(separator + '_session:'.length);
    if (this.conversationMatchesThread(conversation, threadId)) return true;
    if (conversation.startsWith('container:')) {
      conversation = conversation.slice('container:'.length);
      if (this.conversationMatchesThread(conversation, threadId)) return true;
    }
    const colon = conversation.indexOf(':');
    if (colon > 0) {
      const profileSegment = conversation.slice(0, colon);
      if (ProviderSessionStore.UUID_SEGMENT.test(profileSegment)) {
        return this.conversationMatchesThread(conversation.slice(colon + 1), threadId);
      }
    }
    return false;
  }

  private conversationMatchesThread(conversation: string, threadId: string): boolean {
    return conversation === threadId || conversation.startsWith(`${ threadId }@`);
  }

  private async readFile(): Promise<SessionFile> {
    try {
      const parsed = JSON.parse(await fs.readFile(this.filePath, 'utf8')) as Partial<SessionFile>;
      return { entries: parsed.entries && typeof parsed.entries === 'object' ? parsed.entries : {} };
    } catch {
      return { entries: {} };
    }
  }

  private async mutate(change: (entries: Record<string, SessionEntry>, now: number) => void | boolean): Promise<void> {
    const operation = mutationQueue.then(async() => {
      const file = await this.readFile();
      const now = this.now();
      for (const [key, entry] of Object.entries(file.entries)) {
        if (!entry || typeof entry.sessionId !== 'string' || !Number.isFinite(entry.expiresAt) ||
          !Number.isFinite(entry.updatedAt) || entry.expiresAt <= now) delete file.entries[key];
        // Entries written before the short subconscious TTL still carry a
        // 7-day expiry; age them out by their last update instead.
        else if (isEphemeralSessionKey(key) && entry.updatedAt + this.ephemeralTtlSeconds * 1_000 <= now) delete file.entries[key];
      }
      if (change(file.entries, now) === false) return;

      const newest = Object.entries(file.entries)
        .sort(([, a], [, b]) => b.updatedAt - a.updatedAt)
        .slice(0, MAX_ENTRIES);
      const contents = JSON.stringify({ entries: Object.fromEntries(newest) });
      await fs.mkdir(path.dirname(this.filePath), { recursive: true });
      const temporaryPath = `${ this.filePath }.${ process.pid }.tmp`;
      await fs.writeFile(temporaryPath, contents, { mode: 0o600 });
      await fs.chmod(temporaryPath, 0o600);
      await fs.rename(temporaryPath, this.filePath);
      await fs.chmod(this.filePath, 0o600);
    });
    mutationQueue = operation.catch(() => undefined);
    await operation;
  }
}

export const providerSessionStore = new ProviderSessionStore();
