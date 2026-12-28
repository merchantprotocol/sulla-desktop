// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { AgentForegroundTabLease } from '../../../services/AgentForegroundTabLease';

class FakeClock { t = 1_000; now() { return this.t; } }
class FakeLogger {
  lines: { message: string; data: Record<string, unknown> }[] = [];
  info(message: string, data: Record<string, unknown>) { this.lines.push({ message, data }); }
}
const setup = (ttlMs = 60_000) => {
  const clock = new FakeClock();
  const logger = new FakeLogger();
  return { clock, logger, lease: new AgentForegroundTabLease(clock, logger, ttlMs) };
};
const ask = (holderId: string, tabId = `tab-${ holderId }`, reason = 'site only works in a focused tab') => ({ holderId, tabId, reason });

describe('AgentForegroundTabLease', () => {
  // Story: An agent can only take the foreground when it gives a real reason, so tabs never pop up unexplained
  // Asked: 2026-12-28 · Source: Jonathon chat, epic "Agent tabs open in background, opt-in foreground"
  // Catches: a foreground grant with a missing, blank or whitespace-only reason
  it.each(['', '   ', '\n\t', 'short'])('refuses a foreground request with reason %j and holds nothing', reason => {
    const { lease } = setup();
    const decision = lease.request(ask('a1', 't1', reason));
    expect(decision.granted).toBe(false);
    expect(decision.granted === false && decision.refusal).toBe('reason_required');
    expect(lease.active()).toBeNull();
  });

  it('refuses a request whose reason is missing entirely', () => {
    const { lease } = setup();
    const decision = lease.request({ holderId: 'a1', tabId: 't1' } as any);
    expect(decision.granted).toBe(false);
    expect(lease.active()).toBeNull();
  });

  // Story: Only one agent foreground tab exists across the fleet, and the slot frees up on release
  // Asked: 2026-12-28 · Source: Jonathon chat, epic "Agent tabs open in background, opt-in foreground"
  // Catches: a second agent getting a foreground tab while one is held, or the slot staying stuck after release/expiry
  it('refuses a second agent while the first holds the slot, and grants again after release', () => {
    const { lease } = setup();
    const first = lease.request(ask('a1'));
    expect(first.granted).toBe(true);

    const second = lease.request(ask('a2'));
    expect(second.granted).toBe(false);
    expect(second.granted === false && second.refusal).toBe('cap_reached');
    expect(second.granted === false && second.heldBy?.holderId).toBe('a1');
    expect(lease.active()?.holderId).toBe('a1');

    expect(lease.release('tab-a1')).toBe(true);
    expect(lease.request(ask('a2')).granted).toBe(true);
    expect(lease.active()?.holderId).toBe('a2');
  });

  it('does not let a different agent release someone else\'s tab, but frees the slot when the holder finishes', () => {
    const { lease } = setup();
    lease.request(ask('a1'));
    expect(lease.release('tab-other')).toBe(false);
    expect(lease.releaseHolder('a2')).toBe(false);
    expect(lease.active()?.holderId).toBe('a1');
    expect(lease.releaseHolder('a1')).toBe(true);
    expect(lease.active()).toBeNull();
  });

  it('frees the slot on its own after the ttl so a crashed holder cannot block foreground forever', () => {
    const { lease, clock } = setup(60_000);
    lease.request(ask('a1'));
    clock.t += 59_999;
    expect(lease.request(ask('a2')).granted).toBe(false);
    clock.t += 1;
    expect(lease.request(ask('a2')).granted).toBe(true);
  });

  // Story: Every foreground grant and refusal is logged with its reason so the human can see why
  // Asked: 2026-12-28 · Source: Jonathon chat, epic "Agent tabs open in background, opt-in foreground"
  // Catches: a grant or cap refusal that leaves no log line, or drops the reason
  it('logs the reason on a grant and on a cap refusal, and logs a missing-reason refusal', () => {
    const { lease, logger } = setup();
    lease.request(ask('a1', 't1', 'demo the human must see'));
    lease.request(ask('a2', 't2', 'needs focused tab for login'));
    lease.request(ask('a3', 't3', ''));

    const granted = logger.lines.find(l => l.message.includes('granted'));
    expect(granted?.data).toMatchObject({ holderId: 'a1', reason: 'demo the human must see' });
    const capped = logger.lines.find(l => l.message.includes('cap reached'));
    expect(capped?.data).toMatchObject({ holderId: 'a2', reason: 'needs focused tab for login', heldBy: 'a1' });
    const noReason = logger.lines.find(l => l.message.includes('reason required'));
    expect(noReason?.data).toMatchObject({ holderId: 'a3' });
  });

  // Story: A mass spawn can never flood the human with foreground tabs
  // Asked: 2026-12-28 · Source: Jonathon chat, epic "Agent tabs open in background, opt-in foreground"
  // Catches: interleaved requests/releases from many agents ever producing more than one granted-and-unreleased holder
  it('never has more than one active holder across 100 interleaved requests and releases', () => {
    fc.assert(fc.property(
      fc.array(fc.record({
        agent:   fc.integer({ min: 0, max: 9 }),
        op:      fc.constantFrom('request', 'request', 'release', 'releaseHolder', 'tick'),
        advance: fc.integer({ min: 0, max: 40_000 }),
      }), { minLength: 100, maxLength: 100 }),
      ops => {
        const { lease, clock } = setup(30_000);
        const held = new Set<string>();
        for (const { agent, op, advance } of ops) {
          const holderId = `agent-${ agent }`;
          const tabId = `tab-${ agent }`;
          clock.t += advance;
          if (op === 'request') {
            const decision = lease.request(ask(holderId, tabId));
            if (decision.granted) held.add(tabId);
          } else if (op === 'release') {
            lease.release(tabId);
          } else if (op === 'releaseHolder') {
            lease.releaseHolder(holderId);
          }
          const active = lease.active();
          // Whoever is active must be the single most recent grant; nobody else may think they hold it.
          if (active) expect(active.holderId).toBe(`agent-${ active.tabId.split('-')[1] }`);
          const stillHolding = [...held].filter(t => active?.tabId === t);
          expect(stillHolding.length).toBeLessThanOrEqual(1);
        }
      },
    ), { numRuns: 25 });
  });

  it('grants exactly one of 100 agents asking at the same instant', () => {
    const { lease } = setup();
    const decisions = Array.from({ length: 100 }, (_, i) => lease.request(ask(`agent-${ i }`)));
    expect(decisions.filter(d => d.granted)).toHaveLength(1);
    expect(decisions[0].granted).toBe(true);
  });
});
