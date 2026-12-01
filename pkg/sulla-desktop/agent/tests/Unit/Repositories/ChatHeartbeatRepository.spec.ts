// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.


import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ChatHeartbeatRepository, type ChatHeartbeatRecord } from '@pkg/agent/app/Repositories/ChatHeartbeatRepository';
import { TestDatabase } from '../../Support/TestDatabase';

const dbDescribe = TestDatabase.available() ? describe : process.env.CI ? describe : describe.skip;

dbDescribe('authoritative chat heartbeat repository (real Postgres)', () => {
  const db = new TestDatabase();
  const repo = new ChatHeartbeatRepository({ query: async<T>(sql: string, values: unknown[] = []) => await db.query(sql, values) as T[] });
  beforeAll(async() => db.initialize(), 60_000);
  afterAll(async() => db.dispose());

  it('preserves OFF, deadline and actor and rejects a stale ON for the same backend thread', async() => {
    // risk: an older writer resurrects an active wake after the human turns it off.
    const state: ChatHeartbeatRecord = {
      threadId: 'heartbeat-repository-test', channel: 'sulla-desktop', revision: 1, actor: 'agent',
      changedAt: 1000, intervalMinutes: 10, enabled: true, pending: false, nextAt: 601_000,
      startedAt: 1000, expiresAt: 21_601_000, message: 'Check in.',
    };
    await repo.save(state);
    const off: ChatHeartbeatRecord = {
      ...state, intervalMinutes: null, enabled: false, nextAt: null, revision: 2, actor: 'human', changedAt: 5_000,
    };
    await repo.save(off);
    await expect(repo.save({ ...state, revision: 2 })).rejects.toThrow('Heartbeat changed');
    expect((await repo.all()).filter(row => row.threadId === state.threadId)).toEqual([off]);
  });
});
