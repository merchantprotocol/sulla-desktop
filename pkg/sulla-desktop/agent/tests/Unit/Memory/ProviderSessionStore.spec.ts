// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../database/RedisClient', () => ({ redisClient: { get: async () => null, set: async () => undefined, del: async () => undefined } }));

import { ProviderSessionStore } from '../../../languagemodels/providerSessionStore';

class SessionCacheFixture {
  readonly ttls: Record<string, number | undefined> = {};
  readonly deleted: string[] = [];
  async get(): Promise<string | null> { return null; }
  async set(key: string, _value: string, ttl?: number): Promise<void> { this.ttls[key] = ttl; }
  async del(key: string): Promise<void> { this.deleted.push(key); }
}

describe('provider session lifetimes', () => {
  it('uses short-lived sessions only for subconscious runs and preserves ordinary sessions', async () => {
    // risk: background agent sessions either accumulate indefinitely or user conversations expire prematurely
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'provider-session-test-'));
    try {
      const cache = new SessionCacheFixture();
      const store = new ProviderSessionStore({ filePath: path.join(directory, 'sessions.json'), cache, ttlSeconds: 7 * 24 * 60 * 60, ephemeralTtlSeconds: 60 * 60 });
      await store.set('openai_session:subconscious_run-1', 'ephemeral-session');
      await store.set('openai_session:conversation-1', 'ordinary-session');
      expect(cache.ttls).toEqual({
        'openai_session:subconscious_run-1': 60 * 60,
        'openai_session:conversation-1': 7 * 24 * 60 * 60,
      });
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  // Story: Clearing a thread's provider sessions removes every provider's session for that thread (including Claude Code and Codex's per-model keys) and no other thread's
  // Asked: 2026-12-16 · Source: FEATURE-memory-writers-unblock.md / PR #4057 (AC-3 & Break-It Charter, Jonathon)
  // Catches: a stale session surviving a reset (thread resumes a dead provider session), or a reset wiping a neighbouring thread with a shared prefix
  it('deleteForThread removes <provider>_session:<thread> and :<thread>@<model> for the matching thread only', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'provider-session-test-'));
    try {
      const cache = new SessionCacheFixture();
      const store = new ProviderSessionStore({ filePath: path.join(directory, 'sessions.json'), cache });
      const threadId = 'memory-writer:world:1';
      const matchingKeys = [
        `claude_code_session:${ threadId }`,
        `claude_session:${ threadId }`,
        `codex_session:${ threadId }`,
        `codex_session:${ threadId }@gpt-5`,
        `gemini_session:${ threadId }`,
        `openai_session:${ threadId }@other-model`,
      ];
      const untouchedKeys = [
        `claude_code_session:${ threadId }2`,
        `codex_session:${ threadId }2@gpt-5`,
        `claude_session:${ threadId }0`,
        `codex_session:${ threadId }0@gpt-5`,
        `claude_code_session:x${ threadId }`,
        `claude_session:x${ threadId }`,
        'claude_session:other',
      ];
      for (const key of [...matchingKeys, ...untouchedKeys]) await store.set(key, `id-${ key }`);

      const removed = await store.deleteForThread(threadId);

      expect(removed.sort()).toEqual([...matchingKeys].sort());
      expect(cache.deleted.sort()).toEqual([...matchingKeys].sort());
      for (const key of matchingKeys) expect(await store.get(key)).toBeUndefined();
      for (const key of untouchedKeys) expect(await store.get(key)).toBe(`id-${ key }`);
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });
});

describe('provider session durable checkpoint updates', () => {
  it('persists file-only values via updateDurable without touching cache and skips writes on undefined', async() => {
    // risk: durable accounting watermarks must never read stale Redis values or rewrite the file on replay/no-op.
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'provider-session-durable-'));
    try {
      const filePath = path.join(directory, 'sessions.json');
      const cache = new SessionCacheFixture();
      const now = 1_700_000_000_000;
      const store = new ProviderSessionStore({ filePath, cache, now: () => now });

      // No-op on missing file must not create the file.
      await store.updateDurable('codex_usage_checkpoint:conv-1/sess-1', (prev) => {
        expect(prev).toBeUndefined();
        return undefined;
      });
      await expect(fs.access(filePath)).rejects.toThrow();

      // Real durable write persists to disk and never writes to Redis cache.
      await store.updateDurable('codex_usage_checkpoint:conv-1/sess-1', (prev) => {
        expect(prev).toBeUndefined();
        return '{"input_tokens":100,"output_tokens":20}';
      });
      expect(cache.ttls).toEqual({});

      // Fresh instance reads the persisted durable value from disk and skips rewriting on undefined.
      const fixedTime = new Date(1_600_000_000_000);
      await fs.utimes(filePath, fixedTime, fixedTime);
      const beforeStat = await fs.stat(filePath);
      const beforeContents = await fs.readFile(filePath, 'utf8');
      const reloaded = new ProviderSessionStore({ filePath, cache, now: () => now });
      let seenPrevious: string | undefined;
      await reloaded.updateDurable('codex_usage_checkpoint:conv-1/sess-1', (prev) => {
        seenPrevious = prev;
        return undefined;
      });
      const afterStat = await fs.stat(filePath);
      expect(seenPrevious).toBe('{"input_tokens":100,"output_tokens":20}');
      expect(afterStat.ino).toBe(beforeStat.ino);
      expect(afterStat.mtimeMs).toBe(beforeStat.mtimeMs);
      expect(await fs.readFile(filePath, 'utf8')).toBe(beforeContents);
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('prunes expired durable entries before callback and applies ephemeral TTL to subconscious checkpoints', async() => {
    // risk: expired or subconscious usage checkpoints must age out cleanly rather than piling up or feeding stale baselines.
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'provider-session-ttl-'));
    try {
      const filePath = path.join(directory, 'sessions.json');
      const cache = new SessionCacheFixture();
      let now = 1_700_000_000_000;
      const store = new ProviderSessionStore({
        filePath,
        cache,
        ttlSeconds: 7 * 24 * 60 * 60,
        ephemeralTtlSeconds: 60 * 60,
        now: () => now,
      });

      const subKey = 'codex_usage_checkpoint:subconscious_run-42/sess-sub';
      const regularKey = 'codex_usage_checkpoint:conv-regular/sess-reg';
      await store.updateDurable(subKey, () => '{"input_tokens":50,"output_tokens":10}');
      await store.updateDurable(regularKey, () => '{"input_tokens":80,"output_tokens":15}');

      // Advance 1 hour + 1 ms: subconscious checkpoint expires while ordinary conversation checkpoint survives.
      now += 60 * 60 * 1_000 + 1;
      let subSeen: string | undefined = 'sentinel';
      let regSeen: string | undefined = 'sentinel';
      await store.updateDurable(subKey, (prev) => {
        subSeen = prev;
        return undefined;
      });
      await store.updateDurable(regularKey, (prev) => {
        regSeen = prev;
        return undefined;
      });
      expect(subSeen).toBeUndefined();
      expect(regSeen).toBe('{"input_tokens":80,"output_tokens":15}');

      // Advance past 7 days: ordinary checkpoint is also pruned before callback.
      now += 7 * 24 * 60 * 60 * 1_000;
      let regExpired: string | undefined = 'sentinel';
      await store.updateDurable(regularKey, (prev) => {
        regExpired = prev;
        return undefined;
      });
      expect(regExpired).toBeUndefined();
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });
});
