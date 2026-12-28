// SPDX-License-Identifier: GPL-2.0-or-later
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DesktopTabRendererBridge, type DesktopTabReplyListener } from '@pkg/main/desktopTabs/DesktopTabRendererBridge';

function harness(timeoutMs = 5000) {
  const strip = { send: vi.fn(), isDestroyed: () => false };
  const listeners = new Map<string, DesktopTabReplyListener>();
  const replies = {
    once: (c: string, l: DesktopTabReplyListener) => { listeners.set(c, l); },
    removeListener: (c: string) => { listeners.delete(c); },
  };
  const bridge = new DesktopTabRendererBridge({ tabStripContents: () => strip }, replies, undefined, () => 'req-1', timeoutMs);
  return { bridge, strip, listeners };
}

describe('desktop tab renderer bridge', () => {
  afterEach(() => vi.useRealTimers());

  // Story: tab commands reach the human's tab strip and its answer comes back
  // Asked: 2026-12-28 · Source: brief: Tabs T4 (desktop_tabs tools), epic #4703
  // Catches: replies matched to the wrong request or never delivered
  it('round-trips a reply by requestId', async () => {
    const { bridge, strip, listeners } = harness();
    const pending = bridge.list();
    expect(strip.send).toHaveBeenCalledWith('agent-command', expect.objectContaining({ requestId: 'req-1' }));
    listeners.get('agent-command-result:req-1')!({ sender: strip }, { activeTabId: 't1', tabs: [{ id: 't1' }] });
    await expect(pending).resolves.toEqual({ activeTabId: 't1', tabs: [{ id: 't1' }] });
    expect(listeners.size).toBe(0);
  });

  // Story: a web page can never answer for the tab strip
  // Asked: 2026-12-28 · Source: brief: Tabs T4 (desktop_tabs tools), epic #4703
  // Catches: accepting a reply from another webContents
  it('rejects a reply from an untrusted sender', async () => {
    const { bridge, listeners } = harness();
    const pending = bridge.focus('t1');
    listeners.get('agent-command-result:req-1')!({ sender: { other: true } }, { ok: true });
    await expect(pending).rejects.toThrow(/untrusted sender/);
  });

  // Story: a dead renderer cannot hang an agent forever
  // Asked: 2026-12-28 · Source: brief: Tabs T4 (desktop_tabs tools), epic #4703
  // Catches: no timeout when the renderer never answers
  it('times out when nobody answers', async () => {
    vi.useFakeTimers();
    const { bridge, listeners } = harness(1000);
    const pending = bridge.close('t1');
    const assertion = expect(pending).rejects.toThrow(/did not answer/);
    await vi.advanceTimersByTimeAsync(1000);
    await assertion;
    expect(listeners.size).toBe(0);
  });
});
