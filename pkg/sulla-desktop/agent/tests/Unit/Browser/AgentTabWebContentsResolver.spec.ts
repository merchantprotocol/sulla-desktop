// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({}));
vi.mock('@pkg/main/chromeApi/ChromeApiService', () => ({ getChromeApi: vi.fn() }));
vi.mock('@pkg/main/browserTabs/InlineBrowserSessionService', () => ({ inlineBrowserSessionService: {} }));
vi.mock('@pkg/window/browserTabViewManager', () => ({ BrowserTabViewManager: { getInstance: vi.fn() } }));

import { AgentTabWebContentsResolver } from '../../../../main/browserTabs/AgentTabWebContentsResolver';

const contents = (url: string, destroyed = false) => ({ getURL: () => url, isDestroyed: () => destroyed }) as any;
const record = (assetId: string, sessionId: string, createdAt: number, status: 'idle' | 'closed' = 'idle') => ({
  assetId,
  snapshot: { sessionId, createdAt, status },
}) as any;

function harness(options: {
  managed?: Record<string, any>;
  records?: any[];
  inline?: Record<string, any>;
  hidden?: Record<string, any>;
  unavailableSessions?: string[];
  waitForAgent?: (sessionId: string) => Promise<boolean>;
} = {}) {
  const managed = options.managed ?? {};
  const records = options.records ?? [];
  const inline = options.inline ?? {};
  const hidden = options.hidden ?? {};
  const wakeView = vi.fn();
  const tabViews = { getWebContents: vi.fn((id: string) => managed[id] ?? null), wakeView };
  const inlineSessions = {
    listForAgents: vi.fn(async() => records),
    waitForAgent: vi.fn(options.waitForAgent ?? (async(id: string) => !(options.unavailableSessions ?? []).includes(id))),
    getWebContents: vi.fn((id: string) => inline[id] ?? null),
  };
  const hiddenTabs = { getHiddenTabWebContents: vi.fn((id: string) => hidden[id] ?? null) };
  return { resolver: new AgentTabWebContentsResolver(tabViews as any, inlineSessions as any, () => hiddenTabs as any), tabViews, inlineSessions, hiddenTabs, wakeView };
}

describe('AgentTabWebContentsResolver', () => {
  // Story: Jonathon can autofill and inspect the exact browser/tab target across managed, inline, and hidden tabs so agent sign-in works in every agent-opened tab kind.
  // Asked: 2026-12-23 · Source: issue #4519 acceptance A1, A2, and A5
  // Catches: a supported agent tab id returning tab_unavailable or resolving a different tab.
  it('resolves all three tab kinds by their exact public ids', async() => {
    const managed = contents('https://managed.example.test/login');
    const inlineByAsset = contents('https://inline.example.test/login');
    const inlineBySession = contents('https://session.example.test/login');
    const hidden = contents('https://hidden.example.test/login');
    const { resolver, hiddenTabs } = harness({
      managed: { 'managed-asset': managed },
      records: [record('inline-asset', 'inline-session', 1), record('other-asset', 'public-session-id', 2)],
      inline: { 'inline-session': inlineByAsset, 'public-session-id': inlineBySession },
      hidden: { 'chrome-tab-42': hidden },
    });

    expect((await resolver.resolve('managed-asset'))?.webContents).toBe(managed);
    expect((await resolver.resolve('inline-asset'))?.webContents).toBe(inlineByAsset);
    expect((await resolver.resolve('public-session-id'))?.webContents).toBe(inlineBySession);
    expect((await resolver.resolve('chrome-tab-42'))?.webContents).toBe(hidden);
    expect(hiddenTabs.getHiddenTabWebContents).not.toHaveBeenCalledWith('managed-asset');
  });

  // Story: Jonathon gets a clean refusal instead of filling the wrong or closed tab when an agent supplies an invalid or ambiguous id.
  // Asked: 2026-12-23 · Source: issue #4519 break-it acceptance
  // Catches: unknown, destroyed, closed, or multiply-matched ids selecting arbitrary webContents.
  it('refuses unknown, unavailable, destroyed, and ambiguous exact ids', async() => {
    const destroyed = contents('https://closed.example.test', true);
    expect(await harness().resolver.resolve('missing')).toBeNull();
    expect(await harness({ managed: { closed: destroyed } }).resolver.resolve('closed')).toBeNull();
    expect(await harness({
      records: [record('closed-inline', 'closed-session', 1)], inline: { 'closed-session': contents('https://closed.example.test') },
      unavailableSessions: ['closed-session'],
    }).resolver.resolve('closed-inline')).toBeNull();
    expect(await harness({
      managed: { 'chrome-tab-collision': contents('https://one.example.test') },
      hidden: { 'chrome-tab-collision': contents('https://two.example.test') },
    }).resolver.resolve('chrome-tab-collision')).toBeNull();
  });

  // Story: Jonathon gets tab_unavailable rather than filling an arbitrary owner's tab when exact public ids collide.
  // Asked: 2026-12-23 · Source: issue #4519 independent review follow-up
  // Catches: two open inline sessions with one public asset id silently selecting one credential target.
  it('refuses ambiguous open inline matches and never falls back by origin', async() => {
    const oldTab = contents('https://same.example.test/login');
    const newestTab = contents('https://same.example.test/login');
    const sameOriginButDifferentId = contents('https://same.example.test/login');
    const { resolver } = harness({
      records: [record('shared-id', 'old-session', 1), record('shared-id', 'new-session', 2), record('different-id', 'other-session', 3)],
      inline: { 'old-session': oldTab, 'new-session': newestTab, 'other-session': sameOriginButDifferentId },
    });

    expect(await resolver.resolve('shared-id')).toBeNull();
    expect((await resolver.resolve('different-id'))?.webContents).toBe(sameOriginButDifferentId);
    expect(await resolver.resolve('https://same.example.test/login')).toBeNull();
  });

  // Story: Jonathon can still autofill an open inline tab after a newer, closed record reused its public id.
  // Asked: 2026-12-23 · Source: issue #4519 independent review follow-up
  // Catches: a closed newest record shadowing the only live exact match.
  it('ignores a closed newest record when one open exact match remains', async() => {
    const openTab = contents('https://same.example.test/login');
    const { resolver, inlineSessions } = harness({
      records: [record('shared-id', 'open-session', 1), record('shared-id', 'closed-session', 2, 'closed')],
      inline: { 'open-session': openTab, 'closed-session': contents('https://closed.example.test/login') },
    });

    expect((await resolver.resolve('shared-id'))?.webContents).toBe(openTab);
    expect(inlineSessions.waitForAgent).toHaveBeenCalledWith('open-session');
  });

  // Story: Jonathon gets a bounded tab_unavailable refusal when an inline tab never becomes ready.
  // Asked: 2026-12-23 · Source: issue #4519 independent review follow-up
  // Catches: vault/autofill hanging forever inside waitForAgent.
  it('returns unavailable when waitForAgent exceeds its bounded timeout', async() => {
    vi.useFakeTimers();
    try {
      const { resolver } = harness({
        records: [record('slow-asset', 'slow-session', 1)],
        inline: { 'slow-session': contents('https://slow.example.test/login') },
        waitForAgent: async() => new Promise<boolean>(() => undefined),
      });

      const pending = resolver.resolve('slow-asset');
      await vi.advanceTimersByTimeAsync(6_000);
      await expect(pending).resolves.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

});
