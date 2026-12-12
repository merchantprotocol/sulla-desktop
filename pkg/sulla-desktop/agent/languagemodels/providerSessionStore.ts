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
  generations?: Record<string, number>;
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
      await this.mutate(file => {
        if (!file.entries[key] || file.entries[key].expiresAt <= now) delete file.entries[key];
      });
      return undefined;
    }

    const remainingSeconds = Math.max(1, Math.ceil((entry.expiresAt - now) / 1_000));
    try { await this.cache.set(key, entry.sessionId, remainingSeconds) } catch { /* non-fatal */ }
    return entry.sessionId;
  }

  /**
   * Strict lookup for a caller that must prove no retained provider session
   * exists before sending request-local context. Redis failure is not treated
   * as proof that the session is absent.
   */
  async getStrict(key: string): Promise<string | undefined> {
    const file = await this.readFileStrict();

    const cached = await this.cache.get(key);
    if (cached) return cached;

    const entry = file.entries[key];
    if (!entry) return undefined;
    const now = this.now();
    if (typeof entry.sessionId !== 'string' || !Number.isFinite(entry.expiresAt) || entry.expiresAt <= now) {
      return undefined;
    }
    return entry.sessionId;
  }

  async getGeneration(scopeKey: string): Promise<number> {
    const file = await this.readFile();
    const fileGeneration = this.fileGeneration(file, scopeKey);
    try {
      const cached = await this.cache.get(this.generationCacheKey(scopeKey));
      return Math.max(fileGeneration, this.cacheGeneration(cached));
    } catch { return fileGeneration }
  }

  async getGenerationStrict(scopeKey: string): Promise<number> {
    const file = await this.readFileStrict();
    const cached = await this.cache.get(this.generationCacheKey(scopeKey));
    return Math.max(this.fileGeneration(file, scopeKey), this.cacheGeneration(cached));
  }

  async set(key: string, sessionId: string): Promise<void> {
    const now = this.now();
    const ttlSeconds = this.ttlFor(key);
    await Promise.all([
      this.mutate(file => {
        file.entries[key] = { sessionId, updatedAt: now, expiresAt: now + ttlSeconds * 1_000 };
      }),
      this.cache.set(key, sessionId, ttlSeconds).catch(() => undefined),
    ]);
  }

  private ttlFor(key: string): number {
    return isEphemeralSessionKey(key) ? this.ephemeralTtlSeconds : this.ttlSeconds;
  }

  async delete(key: string): Promise<void> {
    await Promise.all([
      this.mutate(file => delete file.entries[key]),
      this.cache.del(key).catch(() => undefined),
    ]);
  }

  /** Advances a durable conversation-wide epoch so old model/account mappings cannot be resumed. */
  async revokeScope(scopeKey: string): Promise<number> {
    const cachedGeneration = await this.getGenerationStrict(scopeKey);
    return this.mutate(file => {
      file.generations ??= {};
      const nextGeneration = Math.max(this.fileGeneration(file, scopeKey), cachedGeneration) + 1;
      file.generations[scopeKey] = nextGeneration;
      return nextGeneration;
    }, async(nextGeneration) => {
      const cacheKey = this.generationCacheKey(scopeKey);
      await this.cache.set(cacheKey, String(nextGeneration));
      if (await this.cache.get(cacheKey) !== String(nextGeneration)) {
        throw new Error('Provider session scope revocation could not be verified.');
      }
    }, true);
  }

  private generationCacheKey(scopeKey: string): string {
    return `sulla_provider_session_generation:${ scopeKey }`;
  }

  private fileGeneration(file: SessionFile, scopeKey: string): number {
    const generation = file.generations?.[scopeKey] ?? 0;
    if (!Number.isSafeInteger(generation) || generation < 0) throw new Error('Provider session generation is invalid.');
    return generation;
  }

  private cacheGeneration(value: string | null): number {
    if (value === null) return 0;
    const generation = Number(value);
    if (!Number.isSafeInteger(generation) || generation < 0) throw new Error('Provider session generation cache is invalid.');
    return generation;
  }

  private async readFile(): Promise<SessionFile> {
    try {
      return await this.readFileStrict();
    } catch {
      return { entries: {}, generations: {} };
    }
  }

  private async readFileStrict(): Promise<SessionFile> {
    try {
      const parsed = JSON.parse(await fs.readFile(this.filePath, 'utf8')) as Partial<SessionFile>;
      if (parsed.generations !== undefined && (!parsed.generations || typeof parsed.generations !== 'object' || Array.isArray(parsed.generations))) {
        throw new Error('Provider session generation data is invalid.');
      }
      return {
        entries: parsed.entries && typeof parsed.entries === 'object' && !Array.isArray(parsed.entries) ? parsed.entries : {},
        generations: parsed.generations ?? {},
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { entries: {}, generations: {} };
      throw error;
    }
  }

  private async mutate<T>(
    change: (file: SessionFile) => T,
    afterPersist?: (result: T) => Promise<void>,
    strictRead = false,
  ): Promise<T> {
    const operation = mutationQueue.then(async() => {
      const file = strictRead ? await this.readFileStrict() : await this.readFile();
      file.generations ??= {};
      const now = this.now();
      for (const [key, entry] of Object.entries(file.entries)) {
        if (!entry || typeof entry.sessionId !== 'string' || !Number.isFinite(entry.expiresAt) ||
          !Number.isFinite(entry.updatedAt) || entry.expiresAt <= now) delete file.entries[key];
        // Entries written before the short subconscious TTL still carry a
        // 7-day expiry; age them out by their last update instead.
        else if (isEphemeralSessionKey(key) && entry.updatedAt + this.ephemeralTtlSeconds * 1_000 <= now) delete file.entries[key];
      }
      const result = change(file);

      const newest = Object.entries(file.entries)
        .sort(([, a], [, b]) => b.updatedAt - a.updatedAt)
        .slice(0, MAX_ENTRIES);
      const contents = JSON.stringify({ entries: Object.fromEntries(newest), generations: file.generations });
      await fs.mkdir(path.dirname(this.filePath), { recursive: true });
      const temporaryPath = `${ this.filePath }.${ process.pid }.tmp`;
      await fs.writeFile(temporaryPath, contents, { mode: 0o600 });
      await fs.chmod(temporaryPath, 0o600);
      await fs.rename(temporaryPath, this.filePath);
      await fs.chmod(this.filePath, 0o600);
      await afterPersist?.(result);
      return result;
    });
    mutationQueue = operation.then(() => undefined, () => undefined);
    return operation;
  }
}

export const providerSessionStore = new ProviderSessionStore();
