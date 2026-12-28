// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { AgentTaskWaitRepository } from '../../../app/Repositories/AgentTaskWaitRepository';

function makeDbRow(overrides: Record<string, unknown> = {}) {
  return {
    wait_id:              'wait-1',
    job_id:               'job-1',
    task_index:           0,
    wake_at:              '2026-12-17T12:01:00.000Z',
    reason:               'poll status',
    state:                'scheduled',
    claimed_until:        null,
    db_now:               '2026-12-17T12:00:00.000Z',
    remaining_ms:         '60000',
    claimed_remaining_ms: null,
    ...overrides,
  };
}

describe('AgentTaskWaitRepository SQL clock-skew contract', () => {
  // Story: Scheduled waits anchor wake_at to PostgreSQL now() when delayMs is provided and project authoritative DB clock metadata
  // Asked: 2026-12-15 · Source: Projects/sulla-desktop/BUG-manager-double-resume.md (live acceptance failures on afec44f564)
  // Catches: schedule() writing host-clock wake_at instead of DB-anchored delayMs, or dropping dbNow/remainingMs/claimedRemainingMs
  it('passes normalized delayMs to schedule() SQL and maps dbNow, remainingMs, and claimedRemainingMs', async() => {
    const query = vi.fn<(_sql: string, _params?: unknown[]) => Promise<Record<string, unknown>[]>>(() => Promise.resolve([makeDbRow({
      remaining_ms:         '45123',
      claimed_until:        '2026-12-17T12:05:00.000Z',
      claimed_remaining_ms: '300000',
    })]));
    const repository = new AgentTaskWaitRepository({ query } as any, () => 'generated-wait-id');

    const result = await repository.schedule({
      jobId:     'job-1',
      taskIndex: 0,
      wakeAt:    new Date('2026-12-17T12:01:00.000Z'),
      reason:    'poll status',
      state:     'scheduled',
    }, { delayMs: 45_000 });

    expect(query).toHaveBeenCalledTimes(1);
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain("COALESCE(now() + ($6::double precision * interval '1 millisecond'), $4::timestamptz)");
    expect(sql).toContain('now() AS db_now');
    expect(sql).toContain('AS remaining_ms');
    expect(sql).toContain('AS claimed_remaining_ms');
    expect(params).toEqual([
      'generated-wait-id',
      'job-1',
      0,
      new Date('2026-12-17T12:01:00.000Z'),
      'poll status',
      45_000,
    ]);
    expect(result).toEqual({
      waitId:             'wait-1',
      jobId:              'job-1',
      taskIndex:          0,
      wakeAt:             new Date('2026-12-17T12:01:00.000Z'),
      reason:             'poll status',
      state:              'scheduled',
      claimedUntil:       new Date('2026-12-17T12:05:00.000Z'),
      dbNow:              new Date('2026-12-17T12:00:00.000Z'),
      remainingMs:        45_123,
      claimedRemainingMs: 300_000,
    });
  });

  // Story: Non-positive or non-finite delayMs falls back to wakeAt, while oversized delayMs is capped safely
  // Asked: 2026-12-15 · Source: Projects/sulla-desktop/BUG-manager-double-resume.md (live acceptance failures on afec44f564)
  // Catches: invalid or extreme delayMs breaking PostgreSQL interval arithmetic
  it('normalizes invalid delayMs to null and caps oversized delayMs at MAX_DELAY_MS', async() => {
    const query = vi.fn<(_sql: string, _params?: unknown[]) => Promise<Record<string, unknown>[]>>(() => Promise.resolve([makeDbRow({ remaining_ms: '-5' })]));
    const repository = new AgentTaskWaitRepository({ query } as any, () => 'wait-norm');
    const baseWait = {
      jobId:     'job-norm',
      taskIndex: 1,
      wakeAt:    new Date('2026-12-17T12:01:00.000Z'),
      reason:    'check',
      state:     'scheduled' as const,
    };

    for (const invalid of [undefined, 0, -100, Number.NaN, Number.POSITIVE_INFINITY]) {
      query.mockClear();
      const mapped = await repository.schedule(baseWait, invalid === undefined ? undefined : { delayMs: invalid });
      expect(query.mock.calls[0][1]?.[5]).toBeNull();
      expect(mapped.remainingMs).toBe(0);
      expect('claimedRemainingMs' in mapped).toBe(false);
    }

    query.mockClear();
    await repository.schedule(baseWait, { delayMs: AgentTaskWaitRepository.MAX_DELAY_MS * 5 });
    expect(query.mock.calls[0][1]?.[5]).toBe(AgentTaskWaitRepository.MAX_DELAY_MS);
  });

  // Story: Scheduler recovery inspects both scheduled and claimed rows via current() while pending() stays strictly scheduled-only
  // Asked: 2026-12-15 · Source: Projects/sulla-desktop/BUG-manager-double-resume.md (live acceptance failures on afec44f564)
  // Catches: current() missing claimed rows or pending() returning claimed rows
  it('queries scheduled+claimed in current(), scheduled-only in pending(), and removes deferScheduled', async() => {
    const query = vi.fn<(_sql: string, _params?: unknown[]) => Promise<Record<string, unknown>[]>>(() => Promise.resolve([makeDbRow({
      state:                'claimed',
      claimed_until:        '2026-12-17T12:05:00.000Z',
      claimed_remaining_ms: '12000',
    })]));
    const repository = new AgentTaskWaitRepository({ query } as any);

    const active = await repository.current('job-1', 0);
    expect(active).toMatchObject({
      state:              'claimed',
      dbNow:              new Date('2026-12-17T12:00:00.000Z'),
      remainingMs:        60_000,
      claimedRemainingMs: 12_000,
    });
    expect(query.mock.calls[0][0]).toContain("state IN ('scheduled', 'claimed')");

    query.mockResolvedValueOnce([makeDbRow({ state: 'scheduled' })]);
    const scheduled = await repository.pending('job-1', 0);
    expect(scheduled).toMatchObject({
      state:       'scheduled',
      remainingMs: 60_000,
    });
    expect(query.mock.calls[1][0]).toContain("WHERE job_id=$1 AND task_index=$2 AND state='scheduled'");
    expect(query.mock.calls[1][0]).not.toContain("'claimed'");

    expect('deferScheduled' in repository).toBe(false);
  });

  // Story: Releasing an undelivered claimed wake anchors retry wake_at to PostgreSQL now() when delayMs is provided
  // Asked: 2026-12-15 · Source: Projects/sulla-desktop/BUG-manager-double-resume.md (live acceptance failures on afec44f564)
  // Catches: release() ignoring delayMs and writing skewed host retry timestamps
  it('anchors release() wake_at in DB clock frame when delayMs is provided and falls back to wakeAt otherwise', async() => {
    const query = vi.fn<(_sql: string, _params?: unknown[]) => Promise<Record<string, unknown>[]>>(() => Promise.resolve([makeDbRow({
      state:        'scheduled',
      remaining_ms: '30000',
    })]));
    const repository = new AgentTaskWaitRepository({ query } as any);
    const retryAt = new Date('2026-12-17T12:00:30.000Z');
    const claimedUntil = new Date('2026-12-17T12:05:00.000Z');

    const withDelay = await repository.release('job-1', 0, retryAt, claimedUntil, 'wait-1', 30_000);
    expect(withDelay).toMatchObject({
      state:       'scheduled',
      remainingMs: 30_000,
    });
    const [sql, paramsWithDelay] = query.mock.calls[0];
    expect(sql).toContain("wake_at=COALESCE(now() + ($6::double precision * interval '1 millisecond'), $3::timestamptz)");
    expect(paramsWithDelay).toEqual(['job-1', 0, retryAt, claimedUntil, 'wait-1', 30_000]);

    await repository.release('job-1', 0, retryAt, claimedUntil, 'wait-1');
    expect(query.mock.calls[1][1]?.[5]).toBeNull();
  });
});

// Real SQL (in-process PGlite, no server) for the wait-row races fixed in PR #4729.
describe('AgentTaskWaitRepository restart-recovery races (PR #4729)', () => {
  let db: PGlite;
  let repo: AgentTaskWaitRepository;
  beforeAll(async() => {
    db = new PGlite();
    await db.exec(`CREATE TABLE agent_task_waits (
      job_id TEXT NOT NULL, task_index INTEGER NOT NULL CHECK (task_index >= 0), wake_at TIMESTAMPTZ NOT NULL, reason TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('scheduled', 'claimed', 'cancelled')), created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(), wait_id TEXT, claimed_until TIMESTAMPTZ(3), PRIMARY KEY (job_id, task_index))`);
    const database = { query: async(sql: string, params?: unknown[]) => (await db.query(sql, params as any[])).rows } as any;
    let n = 0;
    repo = new AgentTaskWaitRepository(database, () => `gen-${ ++n }`);
  });
  afterAll(async() => { await db.close() });
  beforeEach(async() => { await db.exec('DELETE FROM agent_task_waits') });

  const row = async(jobId = 'job-1') => (await db.query<any>('SELECT wait_id, reason, state FROM agent_task_waits WHERE job_id=$1 AND task_index=0', [jobId])).rows[0];
  const seed = (state: string, reason: string, waitId: string) => db.query(
    `INSERT INTO agent_task_waits (job_id, task_index, wake_at, reason, state, wait_id) VALUES ('job-1', 0, now() + interval '1 hour', $1, $2, $3)`, [reason, state, waitId]);
  const wait = (reason: string) => ({ jobId: 'job-1', taskIndex: 0, wakeAt: new Date(Date.now() + 60_000), reason, state: 'scheduled' as const });

  // Story: A manager's own agents/wait timer is never replaced by the restart-recovery wake that races it
  // Asked: 2026-12-28 · Source: PO brief to the bug sweep (bug 1, wake-audit races), review finding M3
  // Catches: the recovery upsert overwriting (or re-arming) a live 'scheduled' or 'claimed' wait row for the same task
  it('scheduleIfAbsent inserts when no wait exists and leaves an active wait untouched', async() => {
    const inserted = await repo.scheduleIfAbsent(wait('recovery'));
    expect(inserted?.waitId).toBe('gen-1');
    expect(await row()).toMatchObject({ reason: 'recovery', state: 'scheduled' });

    await db.exec('DELETE FROM agent_task_waits');
    for (const state of ['scheduled', 'claimed']) {
      await db.exec('DELETE FROM agent_task_waits');
      await seed(state, 'user timer', 'user-wait');
      expect(await repo.scheduleIfAbsent(wait('recovery')), state).toBeNull();
      expect(await row(), state).toEqual({ wait_id: 'user-wait', reason: 'user timer', state });
    }
  });

  // Catches: a finished (cancelled) wait row blocking a legitimate new wake forever
  it('scheduleIfAbsent re-arms a cancelled row', async() => {
    await seed('cancelled', 'old', 'old-wait');
    const rescheduled = await repo.scheduleIfAbsent(wait('recovery'));
    expect(rescheduled).not.toBeNull();
    expect(await row()).toMatchObject({ reason: 'recovery', state: 'scheduled' });
  });

  // Story: When a manager really wakes, a leftover restart-recovery timer is cancelled, but the manager's own agents/wait timer is not
  // Asked: 2026-12-28 · Source: PO brief to the bug sweep (bug 1), review finding M4
  // Catches: a stale recovery wait firing a spurious second wake, or a user-scheduled wait being cancelled by a real wake
  it('cancelIfReasonIn cancels only a matching active wait and honours excludeWaitId', async() => {
    await seed('scheduled', 'user timer', 'user-wait');
    expect(await repo.cancelIfReasonIn('job-1', 0, ['recovery'])).toBe(false);
    expect((await row()).state).toBe('scheduled');

    await db.exec('DELETE FROM agent_task_waits');
    await seed('scheduled', 'recovery', 'rec-wait');
    expect(await repo.cancelIfReasonIn('job-1', 0, ['recovery'], 'rec-wait')).toBe(false); // the timer wake delivering itself
    expect((await row()).state).toBe('scheduled');
    expect(await repo.cancelIfReasonIn('job-1', 0, ['other', 'recovery', 'recovery'], 'someone-else')).toBe(true);
    expect((await row()).state).toBe('cancelled');
    expect(await repo.cancelIfReasonIn('job-1', 0, ['recovery'])).toBe(false); // already cancelled
  });

  it('cancelIfReasonIn cancels a claimed matching wait and does nothing for an empty reason list', async() => {
    await seed('claimed', 'recovery', 'rec-wait');
    expect(await repo.cancelIfReasonIn('job-1', 0, [])).toBe(false);
    expect((await row()).state).toBe('claimed');
    expect(await repo.cancelIfReasonIn('job-1', 0, ['recovery'])).toBe(true);
  });
});
