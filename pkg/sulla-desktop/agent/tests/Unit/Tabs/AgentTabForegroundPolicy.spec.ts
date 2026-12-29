// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from 'vitest';

import { AgentForegroundTabLease } from '@pkg/agent/services/AgentForegroundTabLease';
import { AgentTabForegroundPolicy } from '@pkg/agent/services/AgentTabForegroundPolicy';

const quiet = { info: () => undefined };
const makeLease = () => new AgentForegroundTabLease({ now: () => 5_000 }, quiet);
const REASON = 'the human must watch this demo now';

// Story: An agent tab only comes to the front when the agent gives a reason, and only one agent tab can be in front at a time
// Asked: 2026-12-28 09:22 · Source: Jonathon chat, agent tabs epic brief
// Catches: foreground granted without a reason, a second foreground tab, a slot that never frees
describe('agent foreground tab policy', () => {
  it.each([
    ['nothing', undefined, undefined],
    ['empty object', { foreground: {} }, 'reason_required'],
    ['legacy focus:true', { focus: true }, 'reason_required'],
    ['blank reason', { foreground: { reason: '   ' } }, 'reason_required'],
    ['short reason', { foreground: { reason: 'demo' } }, 'reason_required'],
    ['short shorthand', { foregroundReason: 'now' }, 'reason_required'],
    ['empty shorthand', { foregroundReason: '' }, 'reason_required'],
    ['blank shorthand', { foregroundReason: ' ' }, 'reason_required'],
  ])('%s never takes the foreground', (_name, input, refusal) => {
    const policy = new AgentTabForegroundPolicy(makeLease);
    const placement = policy.place({ holderId: 'job-1', tabId: 'job-1', foreground: AgentTabForegroundPolicy.fromToolInput(input as any) });
    expect(placement.focus).toBe(false);
    expect(placement.foreground?.refusal).toBe(refusal);
    if (refusal) expect(placement.foreground?.granted).toBe(false);
  });

  it('grants a reasoned request (canonical and shorthand) with focus', () => {
    for (const input of [{ foreground: { reason: REASON } }, { foregroundReason: REASON }]) {
      const policy = new AgentTabForegroundPolicy(makeLease);
      const placement = policy.place({ holderId: 'job-1', tabId: 'job-1', foreground: AgentTabForegroundPolicy.fromToolInput(input) });
      expect(placement).toMatchObject({ focus: true, foreground: { granted: true, reason: REASON } });
    }
  });

  it('a second job is refused with cap_reached while the first holds the slot, and release frees it', () => {
    const lease = makeLease();
    const policy = new AgentTabForegroundPolicy(() => lease);
    const ask = (id: string) => policy.place({ holderId: id, tabId: id, foreground: { reason: REASON } });
    expect(ask('job-1').focus).toBe(true);
    expect(ask('job-2')).toMatchObject({ focus: false, foreground: { granted: false, refusal: 'cap_reached' } });
    policy.release('job-1');
    expect(ask('job-2').focus).toBe(true);
  });

  it('100 concurrent reasoned foreground requests produce exactly one focus', async() => {
    const lease = makeLease();
    const policy = new AgentTabForegroundPolicy(() => lease);
    const results = await Promise.all(Array.from({ length: 100 }, (_, i) => Promise.resolve().then(() =>
      policy.place({ holderId: `job-${ i }`, tabId: `job-${ i }`, foreground: { reason: `${ REASON } #${ i }` } }))));
    expect(results.filter(r => r.focus)).toHaveLength(1);
    expect(results.filter(r => r.foreground?.refusal === 'cap_reached')).toHaveLength(99);
  });

  it('100 parallel requests with no foreground never focus and never take the slot', async() => {
    const lease = makeLease();
    const policy = new AgentTabForegroundPolicy(() => lease);
    const results = await Promise.all(Array.from({ length: 100 }, (_, i) => Promise.resolve().then(() =>
      policy.place({ holderId: `job-${ i }`, tabId: `job-${ i }`, foreground: AgentTabForegroundPolicy.fromToolInput({}) }))));
    expect(results.some(r => r.focus)).toBe(false);
    expect(lease.active()).toBeNull();
  });
});
