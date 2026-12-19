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
