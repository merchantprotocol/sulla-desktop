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
  async get(): Promise<string | null> { return null; }
  async set(key: string, _value: string, ttl?: number): Promise<void> { this.ttls[key] = ttl; }
  async del(): Promise<void> {}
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

  // Story: Clearing a thread's provider sessions removes every provider's session for that thread (including Codex's per-model key) and no other thread's
  // Asked: 2026-12-16 · Source: Product Owner chat, PR #4057
  // Catches: a stale session surviving a reset (thread resumes a dead provider session), or a reset wiping a neighbouring thread
  it('deleteForThread removes <provider>_session:<thread> and :<thread>@<model> for the matching thread only', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'provider-session-test-'));
    try {
      const cache = new SessionCacheFixture();
      const store = new ProviderSessionStore({ filePath: path.join(directory, 'sessions.json'), cache });
      const keys = [
        'claude_session:thread-1', 'codex_session:thread-1', 'codex_session:thread-1@gpt-5', 'openai_session:thread-1@other-model',
        'claude_session:thread-10', 'codex_session:thread-10@gpt-5', 'claude_session:other', 'claude_session:xthread-1',
      ];
      for (const key of keys) await store.set(key, `id-${ key }`);

      const removed = await store.deleteForThread('thread-1');

      expect(removed.sort()).toEqual(['claude_session:thread-1', 'codex_session:thread-1', 'codex_session:thread-1@gpt-5', 'openai_session:thread-1@other-model']);
      for (const key of removed) expect(await store.get(key)).toBeUndefined();
      for (const key of ['claude_session:thread-10', 'codex_session:thread-10@gpt-5', 'claude_session:other', 'claude_session:xthread-1']) {
        expect(await store.get(key)).toBe(`id-${ key }`);
      }
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });
});
