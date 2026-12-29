// SPDX-License-Identifier: GPL-2.0-or-later
// Specs for the desktop_tabs tools' rules (PR #4716, epic #4703): agents verify Desktop UI
// without driving the human's screen, and never read or close the human's private tabs.
import { describe, expect, it, vi } from 'vitest';

import { AgentForegroundTabLease } from '@pkg/agent/services/AgentForegroundTabLease';
import { DesktopTabContentReader } from '@pkg/main/desktopTabs/DesktopTabContentReader';
import { DesktopTabAuditLog, type DesktopTabAuditEntry } from '@pkg/main/desktopTabs/DesktopTabAuditLog';
import { DesktopTabService } from '@pkg/main/desktopTabs/DesktopTabService';
import { DesktopTabDescriptorClassifier, type DesktopTabSnapshot } from '@pkg/shared/DesktopTabCommands';


function tab(id: string, over: Partial<DesktopTabSnapshot> = {}): DesktopTabSnapshot {
  return { id, kind: 'chat', mode: 'chat', title: id, active: false, openedByAgent: false, lastUsedAt: null, ...over };
}

class FakeStrip {
  focus = vi.fn(async (id: string) => { this.active = id; return { ok: true }; });
  close = vi.fn(async (id: string) => { this.tabs = this.tabs.filter(t => t.id !== id); return { ok: true }; });
  constructor(public tabs: DesktopTabSnapshot[], public active: string | null) {}
  async list() { return { tabs: this.tabs.map(t => ({ ...t, active: t.id === this.active })), activeTabId: this.active }; }
}

function build(tabs: DesktopTabSnapshot[], active: string | null, readerOverride?: { read: (...a: any[]) => Promise<any> }) {
  const clock = { t: 1_000, now() { return this.t; } };
  const lease = new AgentForegroundTabLease(clock, { info() {} });
  const strip = new FakeStrip(tabs, active);
  const audit: DesktopTabAuditEntry[] = [];
  const browserCloser = { close: vi.fn(() => true) };
  const service = new DesktopTabService(
    strip,
    lease,
    (readerOverride ?? { read: vi.fn() }) as any,
    browserCloser,
    undefined,
    undefined,
    new DesktopTabAuditLog({ write: (_line, entry) => { audit.push(entry); } }),
    clock,
  );
  return { service, lease, strip, audit, browserCloser, clock };
}

const HUMAN = tab('human-chat');
const AGENT_CHAT = tab('agent-chat', { openedByAgent: true, agentJobId: 'job-1' });
const AGENT_BROWSER = tab('asset-1', { kind: 'browser', mode: 'browser', openedByAgent: true, url: 'https://example.test' });
const HUMAN_BROWSER = tab('human-browser', { kind: 'browser', mode: 'browser', url: 'https://example.test/private' });

describe('desktop_tabs list_tabs', () => {
  // Story: an agent can list the open Desktop tabs so that it can verify UI without touching the human's screen
  // Asked: 2026-12-28 · Source: brief: Tabs T4 (desktop_tabs tools), epic #4703
  // Catches: list_tabs dropping activeTabId / openedByAgent, or reporting a previous tab before any focus
  it('reports the active tab, who opened each tab, and no previous tab before any focus', async () => {
    const { service } = build([HUMAN, AGENT_CHAT], 'human-chat');
    const listed = await service.list('caller-a');
    expect(listed.activeTabId).toBe('human-chat');
    expect(listed.tabs.map(t => [t.id, t.openedByAgent])).toEqual([['human-chat', false], ['agent-chat', true]]);
    expect(listed.previousActiveTabId).toBeNull();
  });
});

describe('desktop_tabs focus_tab', () => {
  // Story: an agent cannot take the human's screen without a stated reason
  // Asked: 2026-12-28 · Source: brief: Tabs T4 (desktop_tabs tools), epic #4703
  // Catches: focus_tab switching tabs with no/short reason
  it.each([undefined, '', 'short'])('refuses reason %j with reason_required and never focuses', async (reason) => {
    const { service, strip } = build([HUMAN, AGENT_CHAT], 'human-chat');
    const result = await service.focus('a', 'agent-chat', reason as string);
    expect(result).toMatchObject({ ok: false, refusal: 'reason_required' });
    expect(strip.focus).not.toHaveBeenCalled();
  });

  // Story: a focused tab remembers the human's tab and the reason is audited
  // Asked: 2026-12-28 · Source: brief: Tabs T4 (desktop_tabs tools), epic #4703
  // Catches: previousActiveTabId not recorded, or the reason missing from the audit log
  it('focuses with a reason, remembers the human tab, and audits the reason', async () => {
    const { service, strip, audit } = build([HUMAN, AGENT_CHAT], 'human-chat');
    const result = await service.focus('a', 'agent-chat', 'Demo the finished form to the human');
    expect(result).toMatchObject({ ok: true, previousActiveTabId: 'human-chat' });
    expect(strip.focus).toHaveBeenCalledWith('agent-chat');
    expect((await service.list('a')).previousActiveTabId).toBe('human-chat');
    expect(audit.find(e => e.action === 'focus')).toMatchObject({ callerId: 'a', tabId: 'agent-chat', reason: 'Demo the finished form to the human', outcome: 'focused' });
  });

  // Story: only one agent-requested foreground tab exists fleet-wide
  // Asked: 2026-12-28 · Source: brief: Tabs T4 (desktop_tabs tools), epic #4703
  // Catches: a second agent stealing the foreground, or the slot never freeing after restore
  it('refuses a second caller with cap_reached until the first restores', async () => {
    const { service, strip } = build([HUMAN, AGENT_CHAT, tab('other', { openedByAgent: true })], 'human-chat');
    await service.focus('a', 'agent-chat', 'First agent needs the screen');
    strip.focus.mockClear();
    const refused = await service.focus('b', 'other', 'Second agent needs the screen');
    expect(refused).toMatchObject({ ok: false, refusal: 'cap_reached' });
    expect(strip.focus).not.toHaveBeenCalled();
    await service.restore('a');
    expect(await service.focus('b', 'other', 'Second agent needs the screen')).toMatchObject({ ok: true });
  });

  // Story: a mass spawn can never flood the human's screen
  // Asked: 2026-12-28 · Source: brief: Tabs T4 (desktop_tabs tools), epic #4703
  // Catches: the lease cap racing under concurrent focus requests
  it('100 concurrent callers: exactly one focus, 99 cap_reached', async () => {
    const tabs = [HUMAN, ...Array.from({ length: 100 }, (_, i) => tab(`t${ i }`, { openedByAgent: true }))];
    const { service, strip } = build(tabs, 'human-chat');
    const results = await Promise.all(Array.from({ length: 100 }, (_, i) => service.focus(`caller-${ i }`, `t${ i }`, 'Needs the foreground to demo')));
    expect(strip.focus).toHaveBeenCalledTimes(1);
    expect(results.filter(r => r.ok)).toHaveLength(1);
    expect(results.filter(r => !r.ok && r.refusal === 'cap_reached')).toHaveLength(99);
  });
});

describe('desktop_tabs restore_active_tab', () => {
  // Story: the human gets their tab back after an agent borrows the screen
  // Asked: 2026-12-28 · Source: brief: Tabs T4 (desktop_tabs tools), epic #4703
  // Catches: restore not returning to the remembered tab / not freeing the lease
  it('switches back to the human tab and releases the lease', async () => {
    const { service, strip, lease } = build([HUMAN, AGENT_CHAT], 'human-chat');
    await service.focus('a', 'agent-chat', 'Show the human the result');
    const result = await service.restore('a');
    expect(result).toMatchObject({ ok: true, restoredTabId: 'human-chat' });
    expect(strip.active).toBe('human-chat');
    expect(lease.active()).toBeNull();
  });

  // Story: an agent never yanks the screen back from a human who moved on
  // Asked: 2026-12-28 · Source: brief: Tabs T4 (desktop_tabs tools), epic #4703
  // Catches: restore overriding the human's own tab switch
  it('does not switch when the human already moved, but still releases', async () => {
    const { service, strip, lease } = build([HUMAN, AGENT_CHAT, tab('third')], 'human-chat');
    await service.focus('a', 'agent-chat', 'Show the human the result');
    strip.active = 'third';
    strip.focus.mockClear();
    const result = await service.restore('a');
    expect(result).toMatchObject({ ok: true, restoredTabId: null });
    expect(strip.focus).not.toHaveBeenCalled();
    expect(strip.active).toBe('third');
    expect(lease.active()).toBeNull();
  });

  // Story: one agent cannot end another agent's foreground session
  // Asked: 2026-12-28 · Source: brief: Tabs T4 (desktop_tabs tools), epic #4703
  // Catches: a non-holder restore switching the human's tab / releasing the holder's lease
  it('refuses not_holder when another agent holds the lease', async () => {
    const { service, strip, lease } = build([HUMAN, AGENT_CHAT], 'human-chat');
    await service.focus('a', 'agent-chat', 'Show the human the result');
    strip.focus.mockClear();
    const result = await service.restore('b');
    expect(result).toMatchObject({ ok: false, refusal: 'not_holder' });
    expect(strip.focus).not.toHaveBeenCalled();
    expect(lease.active()?.holderId).toBe('a');
  });
});

describe('desktop_tabs close_tab', () => {
  // Story: agents never close the human's tabs, only tabs an agent opened
  // Asked: 2026-12-28 · Source: brief: Tabs T4 (desktop_tabs tools), epic #4703
  // Catches: close_tab closing a human-opened tab
  it('refuses a human-opened tab', async () => {
    const { service, strip, browserCloser } = build([HUMAN, HUMAN_BROWSER], 'human-chat');
    expect(await service.close('a', 'human-chat')).toMatchObject({ ok: false, refusal: 'human_tab' });
    expect(await service.close('a', 'human-browser')).toMatchObject({ ok: false, refusal: 'human_tab' });
    expect(strip.close).not.toHaveBeenCalled();
    expect(browserCloser.close).not.toHaveBeenCalled();
  });

  // Story: agents can clean up the tabs they opened
  // Asked: 2026-12-28 · Source: brief: Tabs T4 (desktop_tabs tools), epic #4703
  // Catches: agent chat tab not closed via the strip, agent browser tab not closed via TabRegistry
  it('closes agent chat tabs via the strip and agent browser tabs via the browser closer', async () => {
    const { service, strip, browserCloser } = build([HUMAN, AGENT_CHAT, AGENT_BROWSER], 'human-chat');
    expect(await service.close('a', 'agent-chat')).toMatchObject({ ok: true });
    expect(strip.close).toHaveBeenCalledWith('agent-chat');
    expect(await service.close('a', 'asset-1')).toMatchObject({ ok: true });
    expect(browserCloser.close).toHaveBeenCalledWith('asset-1');
    expect(strip.close).toHaveBeenCalledTimes(1);
  });

  // Story: closing the foreground tab frees the single foreground slot
  // Asked: 2026-12-28 · Source: brief: Tabs T4 (desktop_tabs tools), epic #4703
  // Catches: a stale lease on a closed tab blocking every other agent
  it('releases the lease held on the closed tab', async () => {
    const { service, lease } = build([HUMAN, AGENT_CHAT], 'human-chat');
    await service.focus('a', 'agent-chat', 'Show the human the result');
    expect(lease.active()).not.toBeNull();
    await service.close('a', 'agent-chat');
    expect(lease.active()).toBeNull();
  });
});

describe('desktop_tabs read_tab', () => {
  function readerHarness(opts: { locked?: boolean; surface?: boolean } = {}) {
    const pageSummary = { title: 'Page', text: 'visible text', headings: [], buttons: [], inputs: [] };
    const executeJavaScript = vi.fn(async () => pageSummary);
    const browserBridge = {
      getPageTitle: vi.fn(async () => 'Private'), getPageUrl: vi.fn(async () => 'https://example.test/private'),
      getPageText: vi.fn(async () => 'private visible text'), execInPage: vi.fn(async () => pageSummary),
      captureScreenshot: vi.fn(async () => ({})),
    };
    const appCapture = { capture: vi.fn(async () => ({ png: Buffer.from('png'), method: 'live' as const })) };
    const saved = { assetId: 'shot', path: '/s.png', thumbnailPath: '/t.png', width: 1, height: 1, bytes: 3, mediaType: 'image/png' as const, capturedAt: 'x' };
    const savePng = vi.fn(async () => saved);
    const saveBrowserScreenshot = vi.fn(async () => saved);
    const reader = new DesktopTabContentReader(
      { captureSurface: () => (opts.surface === false ? null : ({ view: { webContents: { executeJavaScript, isDestroyed: () => false } } } as any)) },
      appCapture,
      { bridge: () => browserBridge, saveBrowserScreenshot },
      { savePng },
      { isLocked: () => opts.locked === true },
    );
    return { reader, executeJavaScript, browserBridge, appCapture, savePng, saveBrowserScreenshot };
  }
  const VAULT = tab('vault', { kind: 'app', mode: 'vault', openedByAgent: false });
  const APP = tab('files-tab', { kind: 'files', mode: 'files' });

  // Story: reading a tab never switches the human's screen
  // Asked: 2026-12-28 · Source: brief: Tabs T4 (desktop_tabs tools), epic #4703
  // Catches: read_tab calling strip.focus
  it('never focuses the strip', async () => {
    const h = readerHarness();
    const { service, strip } = build([HUMAN, APP, AGENT_BROWSER, HUMAN_BROWSER], 'human-chat', h.reader);
    for (const id of ['files-tab', 'asset-1', 'human-browser']) await service.read('a', id, true);
    expect(strip.focus).not.toHaveBeenCalled();
  });

  // Story: the Password Manager tab is never read
  // Asked: 2026-12-28 · Source: brief: Tabs T4 (desktop_tabs tools), epic #4703
  // Catches: vault data reaching an agent via summary or screenshot
  it('refuses vault mode: no summary, no screenshot', async () => {
    const h = readerHarness();
    const { service } = build([HUMAN, VAULT], 'human-chat', h.reader);
    const result: any = await service.read('a', 'vault', true);
    expect(result.read.scope).toBe('refused');
    expect(result.read.summary).toBeNull();
    expect(result.read.screenshot).toBeUndefined();
    expect(h.executeJavaScript).not.toHaveBeenCalled();
    expect(h.appCapture.capture).not.toHaveBeenCalled();
  });

  // Story: a human-opened browser tab exposes title/URL/text only, never a picture
  // Asked: 2026-12-28 · Source: brief: Tabs T4 (desktop_tabs tools), epic #4703
  // Catches: screenshot or full summary of a private browser tab
  it('human browser tab: text only, no screenshot even when asked', async () => {
    const h = readerHarness();
    const { service } = build([HUMAN, HUMAN_BROWSER], 'human-chat', h.reader);
    const result: any = await service.read('a', 'human-browser', true);
    expect(result.read.scope).toBe('browser-text');
    expect(result.read.summary).toMatchObject({ title: 'Private', text: 'private visible text', buttons: [], inputs: [] });
    expect(result.read.screenshot).toBeUndefined();
    expect(h.browserBridge.captureScreenshot).not.toHaveBeenCalled();
    expect(h.browserBridge.execInPage).not.toHaveBeenCalled();
  });

  // Story: agents can verify their own / app tabs fully, and are told when a picture is stale or missing
  // Asked: 2026-12-28 · Source: brief: Tabs T4 (desktop_tabs tools), epic #4703
  // Catches: wrong capture status when unlocked / locked / not rendered
  it('app tab: full summary; screenshot ok unlocked, stale with reason when locked, unavailable with reason when not rendered', async () => {
    const unlocked = readerHarness();
    const a: any = await build([HUMAN, APP], 'human-chat', unlocked.reader).service.read('a', 'files-tab', true);
    expect(a.read.summary?.text).toBe('visible text');
    expect(a.read.capture).toBe('ok');
    expect(a.read.screenshot?.assetId).toBe('shot');

    const locked = readerHarness({ locked: true });
    const b: any = await build([HUMAN, APP], 'human-chat', locked.reader).service.read('a', 'files-tab', true);
    expect(b.read.capture).toBe('stale');
    expect(b.read.captureReason).toBeTruthy();

    const none = readerHarness({ surface: false });
    const c: any = await build([HUMAN, APP], 'human-chat', none.reader).service.read('a', 'files-tab', true);
    expect(c.read.capture).toBe('unavailable');
    expect(c.read.captureReason).toBeTruthy();
    expect(c.read.summary).toBeNull();
  });
});

describe('desktop_tabs focus rollback (R1 fixes, PR #4725)', () => {
  const OTHER = tab('other', { openedByAgent: true });
  const REASON = 'Show the human the result';
  const holding = async() => {
    const h = build([HUMAN, AGENT_CHAT, OTHER], 'human-chat');
    await h.service.focus('a', 'agent-chat', REASON);
    h.strip.focus.mockClear();
    return h;
  };

  // Story: a too-short reason never costs an agent the foreground tab it already holds
  // Asked: 2026-12-28 · Source: epic #4703 R1 review fixes (PR #4725), Jonathon chat Dec 28
  // Catches: validation running after the old slot was released, leaving the holder with nothing
  it('a short reason refuses with reason_required and keeps the current slot', async() => {
    const { service, lease, strip } = await holding();
    expect(await service.focus('a', 'other', 'short')).toMatchObject({ ok: false, refusal: 'reason_required' });
    expect(lease.active()).toMatchObject({ holderId: 'a', tabId: 'agent-chat' });
    expect(strip.focus).not.toHaveBeenCalled();
  });

  // Story: a failed tab switch leaves the human's screen and the agent's slot exactly as before
  // Asked: 2026-12-28 · Source: epic #4703 R1 review fixes (PR #4725), Jonathon chat Dec 28
  // Catches: lease on a tab that never came forward, lost old slot, or corrupted restore memory
  it.each([
    ['returns !ok', (strip: FakeStrip) => strip.focus.mockImplementationOnce(async() => ({ ok: false, error: 'boom' }))],
    ['throws', (strip: FakeStrip) => strip.focus.mockImplementationOnce(async() => { throw new Error('boom'); })],
  ])('switching when the renderer %s: renderer refusal, old slot restored, memory untouched', async(_n, fail) => {
    const { service, lease, strip } = await holding();
    const before = await service.list('a');
    fail(strip);
    expect(await service.focus('a', 'other', REASON)).toMatchObject({ ok: false, refusal: 'renderer' });
    expect(lease.active()).toMatchObject({ holderId: 'a', tabId: 'agent-chat' });
    const after = await service.list('a');
    expect(after.agentForeground?.tabId).toBe('agent-chat');
    expect(after.previousActiveTabId).toBe(before.previousActiveTabId);
    expect(after.previousActiveTabId).toBe('human-chat');
  });

  it.each([
    ['returns !ok', (strip: FakeStrip) => strip.focus.mockImplementationOnce(async() => ({ ok: false, error: 'boom' }))],
    ['throws', (strip: FakeStrip) => strip.focus.mockImplementationOnce(async() => { throw new Error('boom'); })],
  ])('a fresh focus when the renderer %s: renderer refusal, no lease, no memory', async(_n, fail) => {
    const { service, lease, strip } = build([HUMAN, AGENT_CHAT], 'human-chat');
    fail(strip);
    expect(await service.focus('a', 'agent-chat', REASON)).toMatchObject({ ok: false, refusal: 'renderer' });
    expect(lease.active()).toBeNull();
    expect((await service.list('a')).previousActiveTabId).toBeNull();
  });
});

describe('agent-opened chat tab ownership and close (R1 fixes, PR #4724/#4725)', () => {
  const classifier = new DesktopTabDescriptorClassifier();
  const LEASE_REASON = 'the human must see this now';

  // Story: a tab I claimed by opening it myself is mine; agents can never close it
  // Asked: 2026-12-28 · Source: epic #4703 R1 review fixes (PR #4724), Jonathon chat Dec 28
  // Catches: a human-claimed sub-agent tab still reported as agent-opened and closable by an agent
  it('a human-claimed sub-agent chat tab is not agent-opened and close refuses it', async() => {
    const snap = classifier.snapshot({ id: 'tab-1', mode: 'chat', agentChat: { contractId: 'job-1', openedByAgent: false } }, null);
    expect(snap.openedByAgent).toBe(false);
    const { service, strip } = build([HUMAN, snap], 'human-chat');
    expect(await service.close('a', 'tab-1')).toMatchObject({ ok: false, refusal: 'human_tab' });
    expect(strip.close).not.toHaveBeenCalled();
  });

  // Story: closing an agent's foreground chat tab frees the single foreground slot
  // Asked: 2026-12-28 · Source: epic #4703 R1 review fixes (PR #4725), Jonathon chat Dec 28
  // Catches: a lease keyed by contract id left behind after its tab closed, blocking every other agent
  it('closing a foreground chat tab releases the lease held under its contract id', async() => {
    const snap = classifier.snapshot({ id: 'tab-1', mode: 'chat', agentChat: { contractId: 'job-1', openedByAgent: true } }, null);
    const { service, lease } = build([HUMAN, snap], 'human-chat');
    lease.request({ holderId: 'job-1', tabId: 'job-1', reason: LEASE_REASON });
    expect(await service.close('a', 'tab-1')).toMatchObject({ ok: true });
    expect(lease.active()).toBeNull();
  });

  // Story: closing one task's tab never takes the foreground from a sibling task of the same job
  // Asked: 2026-12-28 · Source: epic #4703 R1 review fixes (PR #4725), Jonathon chat Dec 28
  // Catches: prefix-matched lease release freeing job-1#1 when job-1#0's tab closes
  it('closing job-1#0 keeps the foreground lease held by job-1#1', async() => {
    const t0 = classifier.snapshot({ id: 'tab-0', mode: 'chat', agentChat: { contractId: 'job-1#0', openedByAgent: true } }, null);
    expect(t0).toMatchObject({ agentContractId: 'job-1#0', agentJobId: 'job-1' });
    const { service, lease } = build([HUMAN, t0], 'human-chat');
    lease.request({ holderId: 'job-1#1', tabId: 'job-1#1', reason: LEASE_REASON });
    expect(await service.close('a', 'tab-0')).toMatchObject({ ok: true });
    expect(lease.active()).toMatchObject({ holderId: 'job-1#1' });
  });
});
