// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

import { WakeClockSkewPolicy } from '../../../services/WakeClockSkewPolicy';

import type { AgentTaskWait } from '../../../app/Repositories/AgentTaskWaitRepository';

function makeWait(overrides: Partial<AgentTaskWait> = {}): AgentTaskWait {
  return {
    waitId:    'wait-skew-policy',
    jobId:     'job-skew-policy',
    taskIndex: 0,
    wakeAt:    new Date(100_000),
    reason:    'scheduled check',
    state:     'scheduled',
    ...overrides,
  };
}

describe('WakeClockSkewPolicy', () => {
  // Story: A parked manager wakes at the true PostgreSQL deadline even when host and database clocks disagree
  // Asked: 2026-12-15 · Source: Projects/sulla-desktop/BUG-manager-double-resume.md (live acceptance failures on afec44f564)
  // Catches: host-vs-DB clock offset causing premature wake timers or stale DB clock metadata leaking onto host-computed retries
  it('computes wake delay in the DB clock frame from remainingMs or dbNow with a +25ms cushion only when remaining > 0', () => {
    const policy = new WakeClockSkewPolicy();
    const hostAheadMs = 150_000;
    const hostBehindMs = 50_000;

    // Explicit remainingMs takes precedence over wakeAt/dbNow and host clock skew.
    const withRemaining = makeWait({
      wakeAt:      new Date(100_000),
      dbNow:       new Date(95_000),
      remainingMs: 3_000,
    });
    expect(policy.wakeDbRemainingMs(withRemaining)).toBe(3_000);
    expect(policy.wakeDelayMs(withRemaining, hostAheadMs)).toBe(3_025);
    expect(policy.wakeDelayMs(withRemaining, hostBehindMs)).toBe(3_025);

    // Negative remainingMs clamps to 0 with no skew cushion.
    const negativeRemaining = makeWait({ remainingMs: -500 });
    expect(policy.wakeDbRemainingMs(negativeRemaining)).toBe(0);
    expect(policy.wakeDelayMs(negativeRemaining, hostBehindMs)).toBe(0);

    // Due DB wait (remainingMs === 0) adds zero cushion.
    const dueNow = makeWait({ remainingMs: 0 });
    expect(policy.wakeDelayMs(dueNow, hostBehindMs)).toBe(0);

    // Falls back to wakeAt - dbNow when remainingMs is absent.
    const dbNowOnly = makeWait({
      wakeAt: new Date(110_000),
      dbNow:  new Date(104_000),
    });
    expect(policy.wakeDbRemainingMs(dbNowOnly)).toBe(6_000);
    expect(policy.wakeDelayMs(dbNowOnly, hostAheadMs)).toBe(6_025);

    const dbNowPastDue = makeWait({
      wakeAt: new Date(100_000),
      dbNow:  new Date(102_000),
    });
    expect(policy.wakeDbRemainingMs(dbNowPastDue)).toBe(0);
    expect(policy.wakeDelayMs(dbNowPastDue, hostBehindMs)).toBe(0);
  });

  // Story: A parked manager wakes at the true PostgreSQL deadline even when host and database clocks disagree
  // Asked: 2026-12-15 · Source: Projects/sulla-desktop/BUG-manager-double-resume.md (live acceptance failures on afec44f564)
  // Catches: non-DB synthetic waits gaining unexpected skew cushion or losing exact host-clock timing
  it('falls back to exact 0-cushion host-clock delays when DB clock metadata is absent', () => {
    const policy = new WakeClockSkewPolicy();
    const wait = makeWait({ wakeAt: new Date(105_000) });

    expect(policy.wakeDbRemainingMs(wait)).toBeNull();
    expect(policy.wakeDelayMs(wait, 100_000)).toBe(5_000);
    expect(policy.wakeDelayMs(wait, 105_000)).toBe(0);
    expect(policy.wakeDelayMs(wait, 110_000)).toBe(0);

    const invalidDbNow = makeWait({
      wakeAt: new Date(105_000),
      dbNow:  new Date(Number.NaN),
    });
    expect(policy.wakeDbRemainingMs(invalidDbNow)).toBeNull();
    expect(policy.wakeDelayMs(invalidDbNow, 100_000)).toBe(5_000);
  });

  // Story: Claimed wake leases are watched in the PostgreSQL clock frame so expired leases reclaim promptly under clock skew
  // Asked: 2026-12-15 · Source: Projects/sulla-desktop/BUG-manager-double-resume.md (live acceptance failures on afec44f564)
  // Catches: host-clock skew arming lease expiry timers too early or too late
  it('computes lease delays from claimedRemainingMs or claimedUntil - dbNow, with 0-cushion host fallback', () => {
    const policy = new WakeClockSkewPolicy();

    const withClaimedRemaining = makeWait({
      state:              'claimed',
      claimedUntil:       new Date(200_000),
      dbNow:              new Date(190_000),
      claimedRemainingMs: 4_500,
    });
    expect(policy.claimedDbRemainingMs(withClaimedRemaining)).toBe(4_500);
    expect(policy.leaseDelayMs(withClaimedRemaining, 500_000)).toBe(4_525);

    const expiredClaimedRemaining = makeWait({
      state:              'claimed',
      claimedUntil:       new Date(200_000),
      claimedRemainingMs: 0,
    });
    expect(policy.leaseDelayMs(expiredClaimedRemaining, 100_000)).toBe(0);

    const dbNowFallback = makeWait({
      state:        'claimed',
      claimedUntil: new Date(200_000),
      dbNow:        new Date(192_500),
    });
    expect(policy.claimedDbRemainingMs(dbNowFallback)).toBe(7_500);
    expect(policy.leaseDelayMs(dbNowFallback, 500_000)).toBe(7_525);

    const hostFallback = makeWait({
      state:        'claimed',
      claimedUntil: new Date(200_000),
    });
    expect(policy.claimedDbRemainingMs(hostFallback)).toBeNull();
    expect(policy.leaseDelayMs(hostFallback, 195_000)).toBe(5_000);
    expect(policy.leaseDelayMs(hostFallback, 210_000)).toBe(0);

    const noLease = makeWait({
      state:        'claimed',
      claimedUntil: null,
    });
    expect(policy.claimedDbRemainingMs(noLease)).toBeNull();
    expect(policy.leaseDelayMs(noLease, 100_000)).toBe(0);
  });

  // Story: Early claims that encounter sub-millisecond clock boundaries retry with bounded local backoff instead of tight spinning or +30s deferral
  // Asked: 2026-12-15 · Source: Projects/sulla-desktop/BUG-manager-double-resume.md (live acceptance failures on afec44f564)
  // Catches: unbounded exponential growth, NaN delays, or tight 0ms retry loops on early claim misses
  it('bounds early-claim exponential backoff from 250ms up to 30_000ms', () => {
    const policy = new WakeClockSkewPolicy();

    expect(policy.earlyClaimBackoffMs(0)).toBe(250);
    expect(policy.earlyClaimBackoffMs(-3)).toBe(250);
    expect(policy.earlyClaimBackoffMs(1)).toBe(250);
    expect(policy.earlyClaimBackoffMs(2)).toBe(500);
    expect(policy.earlyClaimBackoffMs(3)).toBe(1_000);
    expect(policy.earlyClaimBackoffMs(4)).toBe(2_000);
    expect(policy.earlyClaimBackoffMs(5)).toBe(4_000);
    expect(policy.earlyClaimBackoffMs(6)).toBe(8_000);
    expect(policy.earlyClaimBackoffMs(7)).toBe(16_000);
    expect(policy.earlyClaimBackoffMs(8)).toBe(30_000);
    expect(policy.earlyClaimBackoffMs(50)).toBe(30_000);
    expect(policy.earlyClaimBackoffMs(10_000)).toBe(30_000);
  });

  // Story: Local retry copies never pair stale DB clock metadata with host-computed retry timestamps
  // Asked: 2026-12-15 · Source: Projects/sulla-desktop/BUG-manager-double-resume.md (live acceptance failures on afec44f564)
  // Catches: stale dbNow/remainingMs/claimedRemainingMs surviving onto a local retry wait
  it('strips DB clock metadata in withoutDbClock without mutating the source wait', () => {
    const policy = new WakeClockSkewPolicy();
    const original = makeWait({
      claimedUntil:       new Date(200_000),
      dbNow:              new Date(95_000),
      remainingMs:        5_000,
      claimedRemainingMs: 105_000,
    });

    const stripped = policy.withoutDbClock(original);

    expect(stripped).toEqual({
      waitId:       original.waitId,
      jobId:        original.jobId,
      taskIndex:    original.taskIndex,
      wakeAt:       original.wakeAt,
      reason:       original.reason,
      state:        original.state,
      claimedUntil: original.claimedUntil,
    });
    expect('dbNow' in stripped).toBe(false);
    expect('remainingMs' in stripped).toBe(false);
    expect('claimedRemainingMs' in stripped).toBe(false);
    expect(original.dbNow).toEqual(new Date(95_000));
    expect(original.remainingMs).toBe(5_000);
    expect(original.claimedRemainingMs).toBe(105_000);
  });
});
