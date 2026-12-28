// SPDX-License-Identifier: GPL-2.0-or-later
import { beforeEach, describe, expect, it, vi } from 'vitest';

const ports = vi.hoisted(() => {
  const sessions = new Map<string, { sessionId: string; assetId: string }>();
  const bridge = {
    getPageTitle: vi.fn(async() => 'Example'),
    getPageUrl: vi.fn(async() => 'https://example.test/'),
    getDehydratedSnapshot: vi.fn(async() => ({ tree: 'Page snapshot', stats: {} })),
    getPageText: vi.fn(async() => 'Example body'),
  };
  return {
    sessions,
    bridge,
    openInTab: vi.fn(async(sessionId: string) => ({ tabId: `desktop-${ sessionId }` })),
    openOrNavigate: vi.fn(async({ caller, assetId }: any) => {
      const key = `${ caller.key }|${ assetId }`;
      let session = sessions.get(key);
      if (!session) {
        session = { sessionId: `inline-${ sessions.size + 1 }`, assetId };
        sessions.set(key, session);
      }
      return { snapshot: { sessionId: session.sessionId, status: 'loading' }, assetId };
    }),
    bridgeForAgent: vi.fn(async(assetId?: string) => {
      const match = [...sessions.values()].find(s => !assetId || s.assetId === assetId || s.sessionId === assetId);
      return match ? { bridge, sessionId: match.sessionId, assetId: match.assetId } : { error: 'No inline browser session is available.' };
    }),
    findForAgent: vi.fn((assetId: string) => {
      const match = [...sessions.values()].find(s => s.assetId === assetId);
      return match ? { snapshot: { sessionId: match.sessionId } } : undefined;
    }),
    runAction: vi.fn(async(_id: string, _a: string, op: () => Promise<unknown>) => op()),
    closeForAgent: vi.fn(async() => ({ closed: true, response: 'Closed browser session.' })),
    needsHuman: vi.fn(async() => ({ success: true, message: 'ok' })),
  };
});

vi.mock('@pkg/main/browserTabs/InlineBrowserSessionService', () => ({
  HUMAN_CLOSED_BROWSER_MESSAGE: 'The human closed the browser card.',
  inlineBrowserSessionService: ports,
}));
vi.mock('@pkg/window/browserTabViewManager', () => ({ BrowserTabViewManager: { getInstance: () => ({
  createView: vi.fn(), destroyView: vi.fn(), getOwnerWindow: () => null,
}) } }));

import { AgentForegroundTabLease, AgentForegroundTabLeaseRegistry } from '@pkg/agent/services/AgentForegroundTabLease';
import { BrowserTabIdleReaper, BrowserTabIdleReaperRegistry } from '@pkg/agent/services/BrowserTabIdleReaper';
import { tabRegistry } from '@pkg/main/browserTabs/TabRegistry';
import { BrowserTabWorker } from './tab';

class TabProbe extends BrowserTabWorker {
  run(input: unknown) { return this._validatedCall(input) }
}

const MIN = 60 * 1000;
const quiet = { info: () => undefined };
const REASON = 'Site only renders in a focused tab';

function probe(metadata: Record<string, unknown>) {
  const worker = new TabProbe();
  worker.setState({ metadata });
  return worker;
}

// Story: Many sub-agents can browse in parallel without stealing the human's active tab, and their unused tabs go away; foreground needs a reason and is capped at one
// Asked: 2026-12-28 · Source: Jonathon chat, 100 sub-agents opened tabs that stole his active tab (epic agent-tabs-background)
// Catches: any browser/tab upsert activating a Desktop tab, a forgotten sub-agent tab never closing, a second foreground tab
describe('browser/tab with a fleet of sub-agents', () => {
  const clock = { t: 9_000_000, now() { return this.t } };
  let closed: string[];
  let reaper: BrowserTabIdleReaper;

  beforeEach(() => {
    ports.sessions.clear();
    ports.openInTab.mockClear();
    closed = [];
    clock.t = 9_000_000;
    reaper = new BrowserTabIdleReaper({ close: async(id: string) => { closed.push(id); return true } }, clock, null, quiet);
    BrowserTabIdleReaperRegistry.install(reaper);
    AgentForegroundTabLeaseRegistry.install(new AgentForegroundTabLease(clock, quiet));
    for (const tab of tabRegistry.list()) tabRegistry.close(tab.assetId);
    tabRegistry.open({ assetId: 'human-tab', url: 'https://human.example.test/', origin: 'user' });
  });

  it('100 parallel upserts from different sub-agents never activate a tab, even with active:true', async() => {
    const activation = vi.spyOn(tabRegistry, 'requestActivation');
    const selectedBefore = tabRegistry.getActiveAssetId();

    const results = await Promise.all(Array.from({ length: 100 }, (_, i) =>
      probe({ threadId: `thread-${ i }`, jobId: `job-${ i }`, agentId: 'worker' })
        .run({ action: 'upsert', url: `https://example.test/${ i }`, ...(i % 2 ? { active: true } : {}) })));

    expect(results.every(r => r.successBoolean)).toBe(true);
    expect(activation).not.toHaveBeenCalled();
    expect(ports.openInTab).not.toHaveBeenCalled();
    expect(tabRegistry.getActiveAssetId()).toBe(selectedBefore);
    expect(tabRegistry.list().filter(r => r.origin === 'agent')).toHaveLength(0);
    activation.mockRestore();
  });

  it('closes every sub-agent session after 30 minutes unused but never a direct chat session', async() => {
    await Promise.all([
      ...Array.from({ length: 100 }, (_, i) =>
        probe({ threadId: `thread-${ i }`, jobId: `job-${ i }` }).run({ action: 'upsert', url: `https://example.test/${ i }` })),
      probe({ threadId: 'direct-chat' }).run({ action: 'upsert', url: 'https://example.test/direct' }),
    ]);

    clock.t += 30 * MIN - 1000;
    expect(await reaper.sweep()).toEqual([]);
    clock.t += 1000;
    const swept = await reaper.sweep();

    expect(swept).toHaveLength(100);
    expect(closed).toHaveLength(100);
    // The direct-chat session (the 101st, last opened) is the human's card: never reaped.
    const chatSession = [...ports.sessions.entries()].find(([k]) => k.startsWith('thread:direct-chat'))![1].sessionId;
    expect(closed).not.toContain(chatSession);
  });

  it('refuses a foreground request with no reason but still opens the page in the background', async() => {
    const out = await probe({ threadId: 't1', jobId: 'job-1' }).run({ action: 'upsert', url: 'https://example.test/a', active: true });
    expect(out.successBoolean).toBe(true);
    expect(out.responseString).toContain('[foreground: refused]');
    expect(out.responseString).toContain('# Example');
    expect(ports.openInTab).not.toHaveBeenCalled();
  });

  it('grants one agent foreground, refuses a second, and frees the slot on remove', async() => {
    const first = probe({ threadId: 't1', jobId: 'job-1' });
    const second = probe({ threadId: 't2', jobId: 'job-2' });
    const input = (assetId: string) => ({ action: 'upsert', assetId, url: 'https://example.test/', foreground: { reason: REASON } });

    const a = await first.run(input('asset-a'));
    expect(a.responseString).toContain('[foreground: granted]');
    expect(ports.openInTab).toHaveBeenCalledTimes(1);

    const b = await second.run(input('asset-b'));
    expect(b.successBoolean).toBe(true);
    expect(b.responseString).toContain('[foreground: refused]');
    expect(b.responseString).toContain('already holds the one foreground tab');
    expect(ports.openInTab).toHaveBeenCalledTimes(1);

    await first.run({ action: 'remove', assetId: 'asset-a' });
    const c = await second.run(input('asset-b'));
    expect(c.responseString).toContain('[foreground: granted]');
    expect(ports.openInTab).toHaveBeenCalledTimes(2);
  });
});
