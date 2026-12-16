// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from 'vitest';

import { AgentEventCoalescer } from '@pkg/pages/chat/composables/AgentEventCoalescer';
import { TransientEventBaseline } from '@pkg/pages/chat/composables/TransientEventBaseline';
import type { AgentStateSnapshot } from '@pkg/shared/agentState/AgentStateSnapshot';

const snapshot = (version: number, generatedAt: number): AgentStateSnapshot => ({
  version,
  generatedAt: new Date(generatedAt).toISOString(),
  rows: [],
});

describe('TransientEventBaseline', () => {
  // Story: Jonathon can open or recreate a large chat without historical status floats or avatar blinks
  // Asked: 2026-12-10 · Source: wake-load epic PO request, story 1
  // Catches: first-load history being classified as live transient activity
  it('treats the first real snapshot and every event already in its backlog as history', () => {
    const baseline = new TransientEventBaseline();
    const openedAt = 1_000_000;
    const first = snapshot(7, openedAt);

    expect(baseline.covers(first)).toBe(true);
    baseline.establish(first, openedAt);
    const historicalBacklog = Array.from({ length: 50 * 100 }, (_, index) => openedAt - index);

    expect(historicalBacklog.filter(at => baseline.admitsBacklog(at))).toEqual([]);
    expect(baseline.admitsBacklog(openedAt)).toBe(false);
    expect(baseline.admitsBacklog(openedAt + 1)).toBe(true);
  });

  // Story: Jonathon can wake the machine without slept-through events animating, while genuinely new events still animate
  // Asked: 2026-12-10 · Source: wake-load epic PO request, story 2
  // Catches: a wake baseline moving backward to a stale snapshot timestamp
  it('uses the wake time as a floor and admits only strictly newer backlog events', () => {
    const baseline = new TransientEventBaseline();
    baseline.establish(snapshot(1, 1_000), 1_000);
    baseline.establish(snapshot(2, 2_000), 2_000, 10_000);

    expect(baseline.at).toBe(10_000);
    expect(baseline.admitsBacklog(9_999)).toBe(false);
    expect(baseline.admitsBacklog(10_000)).toBe(false);
    expect(baseline.admitsBacklog(10_001)).toBe(true);
  });
});

describe('AgentEventCoalescer', () => {
  // Story: Jonathon sees genuinely new live activity after wake, with at most one avatar change per agent per 250 ms
  // Asked: 2026-12-10 · Source: wake-load epic PO request, story 2
  // Catches: a burst causing repeated avatar animation inside the coalescing window
  it('admits one avatar change per agent in 250 ms without suppressing another agent', () => {
    let now = 20_000;
    const coalescer = new AgentEventCoalescer(() => now);

    expect(coalescer.admit('agent-a', 'event-1')).toBe(true);
    now += 249;
    expect(coalescer.admit('agent-a', 'event-2')).toBe(false);
    expect(coalescer.admit('agent-b', 'event-3')).toBe(true);
    now += 1;
    expect(coalescer.admit('agent-a', 'event-4')).toBe(true);
  });

  // Story: Jonathon sees each new check-in once while a chat is open
  // Asked: 2026-12-10 · Source: wake-load epic PO request, story 4
  // Catches: duplicate delivery of one event id producing a second avatar change
  it('deduplicates the same live event id even after its rate-limit window passes', () => {
    let now = 30_000;
    const coalescer = new AgentEventCoalescer(() => now);

    expect(coalescer.admit('agent-a', 'checkin-1')).toBe(true);
    now += 1_000;
    expect(coalescer.admit('agent-a', 'checkin-1')).toBe(false);
    expect(coalescer.admit('agent-a', 'checkin-2')).toBe(true);
  });
});
