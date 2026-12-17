// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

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
