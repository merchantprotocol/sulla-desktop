// SPDX-License-Identifier: GPL-2.0-or-later
// Renderer side of agent chat tabs: opening never steals focus, closing restores the previous tab,
// idle close at 30 minutes spares the active tab and tabs the human opened.
import { describe, expect, it, vi } from 'vitest';

import { ActiveTabHistory } from '@pkg/composables/ActiveTabHistory';
import { AgentChatTabCommandHandler, type AgentChatTabCommandPorts } from '@pkg/composables/AgentChatTabCommandHandler';
import { AgentTabForegroundPolicy } from '@pkg/agent/services/AgentTabForegroundPolicy';
import { AgentForegroundTabLease } from '@pkg/agent/services/AgentForegroundTabLease';
import { AGENT_TAB_IDLE_MS, AGENT_TAB_SWEEP_MS, AgentTabIdleReaper, type IdleReaperScheduler } from '@pkg/shared/AgentTabIdleReaper';

const MIN = 60_000;

class FakeClock {
  t = 1_000_000;
  now() { return this.t; }
  advance(ms: number) { this.t += ms; }
}

class FakeScheduler implements IdleReaperScheduler {
  tick: (() => void) | null = null;
  every(_ms: number, tick: () => void) { this.tick = tick; return () => { this.tick = null; }; }
}

/** In-memory tab bar standing in for useBrowserTabs + the router. */
function harness(initial: { id: string; human?: boolean }[] = [{ id: 'human-1' }], opts: { immutableUpdate?: boolean } = {}) {
  const clock = new FakeClock();
  const tabs: any[] = initial.map(t => ({ id: t.id, mode: 'chat', agentChat: undefined }));
  let active: string | undefined = initial[0]?.id;
  let seq = 0;
  const history = new ActiveTabHistory();
  const ports = {
    tabs:      () => tabs,
    createTab: vi.fn((_url: string, opts: any) => { const tab = { id: `agent-tab-${ ++seq }`, mode: 'chat', agentChat: opts.agentChat }; tabs.push(tab); return tab as any; }),
    closeTab:  vi.fn(async(id: string) => { const i = tabs.findIndex(t => t.id === id); if (i >= 0) tabs.splice(i, 1); return i >= 0; }),
    updateTab: vi.fn((id: string, patch: any) => {
      const i = tabs.findIndex(t => t.id === id);
      if (opts.immutableUpdate) tabs[i] = { ...tabs[i], ...patch }; else Object.assign(tabs[i], patch);
    }),
    activeTabId: () => active,
    activate:  vi.fn((id: string) => { active = id; }),
    switchTo:  vi.fn(async(id: string) => { active = id; }),
    bindThread: vi.fn(),
    tabClosed: vi.fn(),
  } satisfies AgentChatTabCommandPorts;
  let handler!: AgentChatTabCommandHandler;
  const reaper = new AgentTabIdleReaper((id) => handler.closeIdle(id), id => active === id, clock);
  handler = new AgentChatTabCommandHandler(ports, history, reaper);
  history.visit(active);
  const scheduler = new FakeScheduler();
  reaper.start(scheduler, AGENT_TAB_SWEEP_MS);
  const human = (id: string) => { tabs.push({ id, mode: 'chat' }); };
  const setActive = (id: string) => { const prev = active; active = id; handler.onActiveTabChanged(id, prev); };
  const sweepFor = async(ms: number) => { clock.advance(ms); scheduler.tick?.(); await Promise.resolve(); await Promise.resolve(); };
  return { handler, ports, tabs, clock, reaper, human, setActive, sweepFor, getActive: () => active };
}

const agentArgs = (n: number, extra: Record<string, unknown> = {}) => ({ threadId: `thread-${ n }`, agentId: 'worker', contractId: `job-${ n }`, ...extra });

// Story: An agent opening chat tabs never pulls me off the tab I'm working in, even with 100 agents at once
// Asked: 2026-12-28 09:22 · Source: Jonathon chat, agent tabs epic brief
// Catches: any agent tab open that activates itself and changes the active tab
describe('agent chat tab open', () => {
  it('100 parallel agent tab opens never activate anything or change the active tab', async() => {
    const h = harness();
    await Promise.all(Array.from({ length: 100 }, (_, i) => Promise.resolve().then(() => h.handler.open(agentArgs(i)))));
    expect(h.ports.activate).not.toHaveBeenCalled();
    expect(h.getActive()).toBe('human-1');
    expect(h.tabs).toHaveLength(101);
  });

  it('100 parallel opens routed through the policy with no foreground request never focus', async() => {
    const h = harness();
    const policy = new AgentTabForegroundPolicy(() => new AgentForegroundTabLease());
    await Promise.all(Array.from({ length: 100 }, (_, i) => Promise.resolve().then(() => {
      const placement = policy.place({ holderId: `job-${ i }`, tabId: `job-${ i }`, foreground: AgentTabForegroundPolicy.fromToolInput({}) });
      h.handler.open(agentArgs(i, { focus: placement.focus }));
    })));
    expect(h.ports.activate).not.toHaveBeenCalled();
    expect(h.getActive()).toBe('human-1');
  });

  it('only an explicit focus:true brings the tab to the front', () => {
    const h = harness();
    const tab = h.handler.open(agentArgs(1, { focus: true }))!;
    expect(h.getActive()).toBe(tab.id);
    h.handler.open(agentArgs(2, { focus: 'yes' }));
    expect(h.getActive()).toBe(tab.id);
  });
});

// Story: Agent tabs that I'm not using close by themselves after 30 minutes; my own tabs and the one I'm on never do
// Asked: 2026-12-28 09:22 · Source: Jonathon chat, agent tabs epic brief
// Catches: reaper closing a human tab / the active tab, closing early, not resetting on use
describe('idle close at 30 minutes', () => {
  it('closes an untouched agent tab at 30 minutes and keeps it at 29', async() => {
    const h = harness();
    const tab = h.handler.open(agentArgs(1))!;
    await h.sweepFor(29 * MIN);
    expect(h.ports.closeTab).not.toHaveBeenCalled();
    await h.sweepFor(1 * MIN);
    expect(h.ports.closeTab).toHaveBeenCalledWith(tab.id);
    expect(AGENT_TAB_IDLE_MS).toBe(30 * MIN);
  });

  it('a touch (human looked at the tab) restarts the 30 minutes', async() => {
    const h = harness();
    const tab = h.handler.open(agentArgs(1))!;
    await h.sweepFor(29 * MIN);
    h.setActive(tab.id); // human views it
    h.setActive('human-1'); // and leaves
    await h.sweepFor(29 * MIN);
    expect(h.ports.closeTab).not.toHaveBeenCalled();
    await h.sweepFor(1 * MIN);
    expect(h.ports.closeTab).toHaveBeenCalledWith(tab.id);
  });

  it('never closes the active tab, even an agent-opened one idle for hours', async() => {
    const h = harness();
    const tab = h.handler.open(agentArgs(1, { focus: true }))!;
    await h.sweepFor(180 * MIN);
    expect(h.ports.closeTab).not.toHaveBeenCalled();
    expect(h.getActive()).toBe(tab.id);
  });

  it('never closes a tab the human opened, and a human reopening an agent tab claims it', async() => {
    const h = harness();
    const humanOpened = h.handler.open(agentArgs(1, { openedBy: 'human' }))!;
    const claimed = h.handler.open(agentArgs(2))!;
    h.handler.open(agentArgs(2, { openedBy: 'human' }));
    h.human('plain-human');
    h.handler.onTabsChanged(h.tabs.map(t => t.id));
    await h.sweepFor(240 * MIN);
    expect(h.ports.closeTab).not.toHaveBeenCalled();
    expect(h.tabs.map(t => t.id)).toEqual(expect.arrayContaining([humanOpened.id, claimed.id, 'plain-human']));
  });

  // Story: when I open an agent's tab myself, it stays mine and never auto-closes, even when the tab list swaps objects instead of editing them
  // Asked: 2026-12-28 · Source: epic #4703 R1 review fixes (PR #4725), Jonathon chat Dec 28
  // Catches: a claimed tab still tracked as agent-owned (closed after 30 minutes under my hands)
  it('a human claiming an agent tab untracks it from idle close when updateTab replaces the tab object', async() => {
    const h = harness([{ id: 'human-1' }], { immutableUpdate: true });
    const opened = h.handler.open(agentArgs(1))!;
    expect(h.reaper.isTracked(opened.id)).toBe(true);
    h.handler.open(agentArgs(1, { openedBy: 'human' }));
    h.handler.onTabsChanged(h.tabs.map(t => t.id));
    await h.sweepFor(240 * MIN);
    expect(h.ports.closeTab).not.toHaveBeenCalled();
    expect(h.tabs.some(t => t.id === opened.id)).toBe(true);
  });

  it('closeIdle refuses the active tab directly', async() => {
    const h = harness();
    expect(await h.handler.closeIdle('human-1')).toBe(false);
    expect(h.ports.closeTab).not.toHaveBeenCalled();
  });
});

// Story: When a finished agent's tab closes while I'm on it, I land back on the tab I was on before, not a random one
// Asked: 2026-12-28 09:22 · Source: Jonathon chat, agent tabs epic brief
// Catches: closing the active agent tab without switching to the previously active tab; closing human-opened tabs on return
describe('closing the active agent tab', () => {
  it('switches to the previously active tab before closing', async() => {
    const h = harness([{ id: 'human-1' }]);
    h.human('human-2');
    h.setActive('human-2');
    const agentTab = h.handler.open(agentArgs(1))!;
    h.setActive(agentTab.id);
    const order: string[] = [];
    h.ports.switchTo.mockImplementation(async(id: string) => { order.push(`switch:${ id }`); });
    h.ports.closeTab.mockImplementation(async(id: string) => { order.push(`close:${ id }`); return true; });

    expect(await h.handler.close({ contractId: 'job-1', threadId: 'thread-1' })).toBe(true);
    expect(order).toEqual(['switch:human-2', `close:${ agentTab.id }`]);
  });

  it('closing a non-active agent tab does not move the active tab', async() => {
    const h = harness();
    const agentTab = h.handler.open(agentArgs(1))!;
    expect(await h.handler.close({ contractId: 'job-1' })).toBe(true);
    expect(h.ports.switchTo).not.toHaveBeenCalled();
    expect(h.getActive()).toBe('human-1');
    expect(h.tabs.find(t => t.id === agentTab.id)).toBeUndefined();
  });

  it('does not close a tab the human opened when its job returns', async() => {
    const h = harness();
    h.handler.open(agentArgs(1, { openedBy: 'human' }));
    expect(await h.handler.close({ contractId: 'job-1' })).toBe(false);
    expect(h.ports.closeTab).not.toHaveBeenCalled();
  });
});

// Catches: a closed promoted tab leaving its task promoted, or a transferred tab being treated as closed
describe('promoted tab close notification', () => {
  it('fires tabClosed once per removed contract tab and never for tabs still open', () => {
    // risk: routing — decision cards must return to the parent exactly when the tab really closes.
    const h = harness();
    const gone = h.handler.open(agentArgs(1))!;
    h.handler.open(agentArgs(2));
    h.tabs.splice(h.tabs.indexOf(gone), 1);
    h.handler.onTabsChanged(h.tabs.map(t => t.id));
    h.handler.onTabsChanged(h.tabs.map(t => t.id));
    expect(h.ports.tabClosed).toHaveBeenCalledTimes(1);
    expect(h.ports.tabClosed).toHaveBeenCalledWith('job-1', 'thread-1');
  });

  it('does not fire for a tab transferred to another window', () => {
    // risk: routing — a transfer is not a close; the moved tab keeps its cards.
    const h = harness();
    const moved = h.handler.open(agentArgs(1))!;
    h.handler.forgetTransferred(moved.id);
    h.tabs.splice(h.tabs.indexOf(moved), 1);
    h.handler.onTabsChanged(h.tabs.map(t => t.id));
    expect(h.ports.tabClosed).not.toHaveBeenCalled();
  });
});
