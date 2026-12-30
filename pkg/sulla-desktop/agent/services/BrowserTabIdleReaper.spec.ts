// SPDX-License-Identifier: GPL-2.0-or-later
import { beforeEach, describe, expect, it } from 'vitest';

import {
  BrowserTabIdleReaper,
  BrowserTabIdleReaperRegistry,
  type BrowserTabIdleCloser,
  type BrowserTabIdleKind,
} from './BrowserTabIdleReaper';

const MIN = 60 * 1000;

class FakeClock {
  t = 1_000_000;
  now() { return this.t; }
  advance(ms: number) { this.t += ms; }
}

class FakeCloser implements BrowserTabIdleCloser {
  closed: Array<{ tabId: string; kind: BrowserTabIdleKind }> = [];
  decline = new Set<string>();
  explode = new Set<string>();
  async close(tabId: string, kind: BrowserTabIdleKind): Promise<boolean> {
    if (this.explode.has(tabId)) throw new Error('surface already gone');
    if (this.decline.has(tabId)) return false;
    this.closed.push({ tabId, kind });
    return true;
  }
}

const quietLogger = { info: () => undefined };

function setup() {
  const clock = new FakeClock();
  const closer = new FakeCloser();
  // scheduler null: tests drive sweeps by hand, no real timers.
  const reaper = new BrowserTabIdleReaper(closer, clock, null, quietLogger, 30 * MIN, MIN);
  return { clock, closer, reaper };
}

// Story: An agent's background browser tab is closed after 30 minutes unused so forgotten tabs never pile up on the human's machine
// Asked: 2026-12-28 · Source: Jonathon chat, "agent tabs open in background, close after 30 min unused" (epic agent-tabs-background)
// Catches: a tab closed early, never closed, or closed while still in use
describe('agent browser tabs close after 30 minutes unused', () => {
  let ctx: ReturnType<typeof setup>;
  beforeEach(() => { ctx = setup(); });

  it('keeps a hidden tab at 29:59 and closes it at 30:00', async() => {
    const { clock, closer, reaper } = ctx;
    reaper.track('tab-1', true, 'hidden');

    clock.advance(30 * MIN - 1000);
    expect(await reaper.sweep()).toEqual([]);
    expect(reaper.isTracked('tab-1')).toBe(true);

    clock.advance(1000);
    expect(await reaper.sweep()).toEqual(['tab-1']);
    expect(closer.closed).toEqual([{ tabId: 'tab-1', kind: 'hidden' }]);
    expect(reaper.isTracked('tab-1')).toBe(false);
  });

  it('a touch restarts the 30 minute clock', async() => {
    const { clock, closer, reaper } = ctx;
    reaper.track('tab-1', true);
    clock.advance(20 * MIN);
    reaper.touch('tab-1');
    clock.advance(20 * MIN);
    expect(await reaper.sweep()).toEqual([]);
    clock.advance(10 * MIN);
    expect(await reaper.sweep()).toEqual(['tab-1']);
    expect(closer.closed).toHaveLength(1);
  });

  it('routes inline sessions to the closer as inline', async() => {
    const { clock, closer, reaper } = ctx;
    reaper.track('session-1', true, 'inline');
    clock.advance(30 * MIN);
    await reaper.sweep();
    expect(closer.closed).toEqual([{ tabId: 'session-1', kind: 'inline' }]);
  });

  it('keeps a tab the closer declines (human took control) and restarts its clock', async() => {
    const { clock, closer, reaper } = ctx;
    reaper.track('tab-1', true, 'inline');
    closer.decline.add('tab-1');
    clock.advance(30 * MIN);

    expect(await reaper.sweep()).toEqual([]);
    expect(reaper.isTracked('tab-1')).toBe(true);

    // Declined close counted as use: not due again until another full 30 minutes.
    closer.decline.clear();
    clock.advance(29 * MIN);
    expect(await reaper.sweep()).toEqual([]);
    clock.advance(1 * MIN);
    expect(await reaper.sweep()).toEqual(['tab-1']);
  });

  it('forgets a tab whose close throws instead of retrying it forever', async() => {
    const { clock, closer, reaper } = ctx;
    reaper.track('dead-tab', true);
    reaper.track('live-tab', true);
    closer.explode.add('dead-tab');
    clock.advance(30 * MIN);

    const closed = await reaper.sweep();

    expect(reaper.isTracked('dead-tab')).toBe(false);
    expect(closed).toContain('live-tab');
    expect(await reaper.sweep()).toEqual([]);
  });

  it('never tracks (and so never closes) a tab the human opened', async() => {
    const { clock, closer, reaper } = ctx;
    reaper.track('human-tab', false);
    clock.advance(24 * 60 * MIN);
    expect(reaper.isTracked('human-tab')).toBe(false);
    expect(await reaper.sweep()).toEqual([]);
    expect(closer.closed).toEqual([]);
  });

  it('stops closing a tab once it is untracked (agent closed it or it went foreground)', async() => {
    const { clock, closer, reaper } = ctx;
    reaper.track('tab-1', true);
    reaper.untrack('tab-1');
    clock.advance(31 * MIN);
    expect(await reaper.sweep()).toEqual([]);
    expect(closer.closed).toEqual([]);
  });

  it('installs a test reaper into the process-wide registry', () => {
    const { reaper } = ctx;
    BrowserTabIdleReaperRegistry.install(reaper);
    expect(BrowserTabIdleReaperRegistry.get()).toBe(reaper);
    BrowserTabIdleReaperRegistry.install(null);
  });
});
