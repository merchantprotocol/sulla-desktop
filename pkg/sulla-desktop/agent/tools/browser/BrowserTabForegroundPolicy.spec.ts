// SPDX-License-Identifier: GPL-2.0-or-later
import fc from 'fast-check';
import { beforeEach, describe, expect, it } from 'vitest';

import { AgentForegroundTabLease } from '@pkg/agent/services/AgentForegroundTabLease';
import { BrowserTabIdleReaper, type BrowserTabIdleKind } from '@pkg/agent/services/BrowserTabIdleReaper';
import { TabCaller } from '@pkg/main/browserTabs/TabCaller';

import { BrowserTabForegroundPolicy } from './BrowserTabForegroundPolicy';

const MIN = 60 * 1000;
const quiet = { info: () => undefined };
const REASON = 'Site only renders in a focused tab';

function setup() {
  const clock = { t: 5_000_000, now() { return this.t } };
  const lease = new AgentForegroundTabLease(clock, quiet);
  const closer = { close: async(_id: string, _kind: BrowserTabIdleKind) => true };
  const reaper = new BrowserTabIdleReaper(closer, clock, null, quiet);
  const opened: string[] = [];
  let failOpen = false;
  const opener = {
    openInTab: async(sessionId: string) => {
      if (failOpen) return null;
      opened.push(sessionId);
      return { tabId: `desktop-${ sessionId }` };
    },
  };
  const policy = new BrowserTabForegroundPolicy(opener, () => lease, () => reaper);
  return { policy, lease, reaper, opened, setFailOpen: (v: boolean) => { failOpen = v } };
}

const job = (jobId: string) => new TabCaller(`thread-${ jobId }`, undefined, { jobId });
const directChat = new TabCaller('direct-chat');

// Story: Foreground browser tabs are opt-in with a reason and capped at one across all agents, so a fleet of agents never steals the human's screen
// Asked: 2026-12-28 · Source: Jonathon chat, 100 sub-agents opened tabs that stole his active tab (epic agent-tabs-background)
// Catches: a tab activated without a reason, a second foreground tab, or a slot that never frees
describe('foreground browser tab policy', () => {
  let ctx: ReturnType<typeof setup>;
  beforeEach(() => { ctx = setup() });

  it('opens in the background with no activation when foreground is not requested', async() => {
    const out = await ctx.policy.apply({ action: 'upsert', url: 'https://x.test' }, job('j1'), 'asset-1', 'sess-1');
    expect(out.kind).toBe('background');
    expect(ctx.opened).toEqual([]);
    expect(ctx.lease.active()).toBeNull();
  });

  it.each([
    ['active:true alone', { active: true }],
    ['foreground:true alone', { foreground: true }],
    ['blank reason', { foreground: { reason: '   ' } }],
    ['too-short reason', { foreground: { reason: 'ok' } }],
  ])('refuses %s, stays in the background and says why', async(_name, input) => {
    const out = await ctx.policy.apply(input, job('j1'), 'asset-1', 'sess-1');
    expect(out.kind).toBe('refused');
    expect(out.kind === 'refused' && out.message).toMatch(/reason/i);
    expect(ctx.opened).toEqual([]);
    expect(ctx.lease.active()).toBeNull();
  });

  it('grants a reasoned request and opens the Desktop tab exactly once', async() => {
    const out = await ctx.policy.apply({ foreground: { reason: REASON } }, job('j1'), 'asset-1', 'sess-1');
    expect(out).toMatchObject({ kind: 'granted', tabId: 'desktop-sess-1', renewed: false });
    expect(ctx.opened).toEqual(['sess-1']);

    // Same holder asking again renews without opening a second tab.
    const again = await ctx.policy.apply({ foregroundReason: REASON }, job('j1'), 'asset-1', 'sess-1');
    expect(again).toMatchObject({ kind: 'granted', renewed: true });
    expect(ctx.opened).toEqual(['sess-1']);
  });

  it('refuses a second holder with the cap message and keeps it in the background', async() => {
    await ctx.policy.apply({ foreground: { reason: REASON } }, job('j1'), 'asset-1', 'sess-1');
    const out = await ctx.policy.apply({ foreground: { reason: REASON } }, job('j2'), 'asset-2', 'sess-2');
    expect(out.kind).toBe('refused');
    expect(out.kind === 'refused' && out.message).toMatch(/already holds the one foreground tab/);
    expect(ctx.opened).toEqual(['sess-1']);
    expect(ctx.lease.active()?.holderId).toBe('j1');
  });

  it('removing the foreground tab frees the slot for the next request', async() => {
    await ctx.policy.apply({ foreground: { reason: REASON } }, job('j1'), 'asset-1', 'sess-1');
    ctx.policy.released('asset-1', 'sess-1');
    const out = await ctx.policy.apply({ foreground: { reason: REASON } }, job('j2'), 'asset-2', 'sess-2');
    expect(out.kind).toBe('granted');
    expect(ctx.opened).toEqual(['sess-1', 'sess-2']);
  });

  it('gives the slot back when the Desktop tab fails to open', async() => {
    ctx.setFailOpen(true);
    const out = await ctx.policy.apply({ foreground: { reason: REASON } }, job('j1'), 'asset-1', 'sess-1');
    expect(out.kind).toBe('refused');
    expect(ctx.lease.active()).toBeNull();
  });

  it('a granted foreground tab is never idle-closed, a refused one still is', async() => {
    // sub-agent session goes foreground: human's tab now
    await ctx.policy.apply({ foreground: { reason: REASON } }, job('j1'), 'asset-1', 'sess-1');
    expect(ctx.reaper.isTracked('sess-1')).toBe(false);
    // second holder refused: invisible background session, tracked for idle close
    await ctx.policy.apply({ foreground: { reason: REASON } }, job('j2'), 'asset-2', 'sess-2');
    expect(ctx.reaper.isTracked('sess-2')).toBe(true);
  });

  it('tracks sub-agent job sessions for idle close but never a direct chat session', async() => {
    await ctx.policy.apply({}, job('j1'), 'asset-1', 'sess-job');
    await ctx.policy.apply({}, directChat, 'asset-2', 'sess-chat');
    expect(ctx.reaper.isTracked('sess-job')).toBe(true);
    expect(ctx.reaper.isTracked('sess-chat')).toBe(false);
  });

  it('never has more than one foreground tab open, whatever the interleaving of requests and removes', async() => {
    const op = fc.record({
      holder: fc.integer({ min: 0, max: 7 }),
      kind: fc.constantFrom('request', 'remove', 'request-no-reason'),
    });
    await fc.assert(fc.asyncProperty(fc.array(op, { minLength: 1, maxLength: 60 }), async(ops) => {
      const c = setup();
      const foregroundOpen = new Set<string>(); // Desktop tabs opened and not yet removed
      for (const { holder, kind } of ops) {
        const id = `job-${ holder }`;
        const asset = `asset-${ holder }`;
        if (kind === 'remove') {
          c.policy.released(asset, `sess-${ holder }`);
          // Only the lease owner's tab is a foreground tab; removing any other is a no-op for the slot.
          foregroundOpen.delete(asset);
        } else {
          const input = kind === 'request' ? { foreground: { reason: REASON } } : { active: true };
          const out = await c.policy.apply(input, job(id), asset, `sess-${ holder }`);
          if (out.kind === 'granted' && !out.renewed) foregroundOpen.add(asset);
          if (kind === 'request-no-reason') expect(out.kind).toBe('refused');
        }
        expect(foregroundOpen.size).toBeLessThanOrEqual(1);
        expect(c.lease.active() === null || foregroundOpen.has(c.lease.active()!.tabId)).toBe(true);
      }
    }), { numRuns: 100 });
  });
});
