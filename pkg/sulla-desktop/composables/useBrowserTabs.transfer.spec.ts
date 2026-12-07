// @vitest-environment jsdom
// SPDX-License-Identifier: GPL-2.0-or-later
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { adoptTransferredTab, applyTransferAdoption, openDocumentTab, type BrowserTab, persistActiveTabId, releaseTransferredTab, shouldEnsureOneTab, shouldCloseAfterTransfer, shouldPersistTabList, tabDropIndexInVisualOrder, useBrowserTabs } from './useBrowserTabs';

// useBrowserTabs registers ipcRenderer listeners at module load. Mock the typed
// wrapper so the spec never loads the real 'electron' package (binary path only in Node).
vi.mock('@pkg/utils/ipcRenderer', () => ({
  ipcRenderer: {
    on: vi.fn(),
    once: vi.fn(),
    send: vi.fn(),
    sendSync: vi.fn(),
    invoke: vi.fn(() => Promise.resolve([])),
    removeListener: vi.fn(),
    removeAllListeners: vi.fn(),
  },
}));

let mainTabsChangeHandler: ((event: unknown, tabs: any[]) => void) | undefined;
beforeAll(async() => {
  const { ipcRenderer } = await import('@pkg/utils/ipcRenderer');
  mainTabsChangeHandler = vi.mocked(ipcRenderer.on).mock.calls.find(([channel]: readonly unknown[]) => channel === 'tabs:change')?.[1] as typeof mainTabsChangeHandler;
});

describe('tab-host persistence isolation', () => {
  it('does not persist tab lists from hosted renderers', () => {
    // risk: renderer-local state must never overwrite the shell-owned tab list
    expect(shouldPersistTabList('?tabHost=1&tabId=one')).toBe(false);
    expect(shouldPersistTabList('?windowKey=main')).toBe(true);
  });
});

describe('early tab transfer adoption', () => {
  it('applies an adopted tab before acknowledging transfer readiness', () => {
    // risk: dropped tab during tear-off into a newly-created window
    const tabs: BrowserTab[] = [];
    const adopted: BrowserTab = { id: 'tab-new', url: 'about:blank', title: 'New Tab', favicon: '', loading: false, mode: 'browser' };
    let acknowledged = false;
    applyTransferAdoption(tab => tabs.push(tab), adopted, () => { acknowledged = true; });
    expect(tabs).toEqual([adopted]);
    expect(acknowledged).toBe(true);
  });
});

function stubTabElements(rects: Array<{ left: number; width: number; id?: string; hidden?: boolean }>): void {
  document.body.innerHTML = rects.map(r => `<a class="tab-item" data-tab-id="browser-${ r.id || '' }" href="#/Browser/${ r.id || '' }" style="visibility:${ r.hidden ? 'hidden' : 'visible' }"></a>`).join('');
  const els = Array.from(document.querySelectorAll<HTMLElement>('.tab-item'));
  els.forEach((el, index) => vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({ left: rects[index].left, width: rects[index].width, height: rects[index].hidden ? 20 : 20, right: 0, top: 0, bottom: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect));
}

describe('tab drop position and release ordering', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    persistActiveTabId(null);
  });

  it('inserts a dropped tab at 0 when screenX is left of the first tab midpoint', () => {
    // risk: tab landing in the wrong slot after a tear-off drop
    stubTabElements([{ left: 0, width: 100, id: 'a' }, { left: 100, width: 100, id: 'b' }]);
    const adopted: Array<{ index: number | undefined; id: string }> = [];
    const store = {
      tabs: [{ id: 'a' }, { id: 'b' }] as any[],
      tabOrder: { value: ['browser-a', 'browser-b'] },
      adoptTab: (descriptor: any, index?: number) => { adopted.push({ index, id: descriptor.id }); return descriptor; },
    };
    adoptTransferredTab(store as any, { id: 'tab-new' } as any, undefined, -10 + window.screenX);
    expect(adopted).toEqual([{ index: 0, id: 'tab-new' }]);
  });

  it('inserts between tabs when screenX falls past the first midpoint only', () => {
    // risk: tab landing in the wrong slot after a tear-off drop
    stubTabElements([{ left: 0, width: 100, id: 'a' }, { left: 100, width: 100, id: 'b' }]);
    const adopted: Array<number | undefined> = [];
    const store = {
      tabs: [{ id: 'a' }, { id: 'b' }] as any[],
      tabOrder: { value: ['browser-a', 'browser-b'] },
      adoptTab: (_d: any, index?: number) => { adopted.push(index); return _d; },
    };
    adoptTransferredTab(store as any, { id: 'tab-new' } as any, undefined, window.screenX + 120);
    expect(adopted).toEqual([1]);
  });

  it('uses the destination grouped visual order rather than backing creation order', () => {
    // risk: creation order [browser, chat-1, chat-2] disagrees with visible Chats/Browser order
    stubTabElements([
      ...Array.from({ length: 30 }, (_, i) => ({ left: i * 10, width: 10, id: `clone-${i}`, hidden: true })),
      { left: 0, width: 100, id: 'chat-1' }, { left: 100, width: 100, id: 'chat-2' }, { left: 200, width: 100, id: 'browser' },
    ]);
    const adopted: Array<number | undefined> = [];
    const store = {
      tabs:     [{ id: 'browser' }, { id: 'chat-1' }, { id: 'chat-2' }] as any[],
      tabOrder: { value: ['browser-chat-1', 'browser-chat-2', 'browser-browser'] },
      adoptTab: (_d: any, index?: number) => { adopted.push(index); return _d; },
    };
    adoptTransferredTab(store as any, { id: 'new' } as any, undefined, window.screenX + 20);
    expect(adopted).toEqual([0]);
  });

  it('returns a drop position using ordered visual header IDs and skips non-store tabs', () => {
    expect(tabDropIndexInVisualOrder(20, ['chat-1', 'chat-2', 'browser'], [
      { id: 'extension-files', left: 0, width: 40 },
      { id: 'chat-1', left: 50, width: 100 },
    ])).toBe(0);
    expect(tabDropIndexInVisualOrder(500, ['chat-1', 'chat-2', 'browser'], [])).toBe(3);
  });

  it('suppresses empty-window tab creation after releasing its only tab and clears on rollback adoption', async() => {
    // risk: transferred source window remains alive because auto-created chat replaces its last tab
    expect(shouldEnsureOneTab()).toBe(true);
    const store = { tabs: [{ id: 'only' }] as any[], releaseTab: () => { store.tabs.splice(0, 1); return { id: 'only' } as any; } };
    await releaseTransferredTab(store as any, 'xfer-only', 'only', vi.fn());
    expect(shouldEnsureOneTab()).toBe(false);
    expect(shouldCloseAfterTransfer(0)).toBe(true);
    expect(shouldCloseAfterTransfer(1)).toBe(false);
    applyTransferAdoption(() => undefined, { id: 'only', url: 'about:blank', title: 'Only', favicon: '', loading: false, mode: 'browser' }, vi.fn());
    expect(shouldEnsureOneTab()).toBe(true);
    expect(shouldCloseAfterTransfer(0)).toBe(false);
  });

  it('appends when no tab elements are rendered yet', () => {
    // risk: adopt before mount must not throw or pick a bogus index
    stubTabElements([]);
    const adopted: Array<number | undefined> = [];
    const store = {
      tabs: [{ id: 'a' }] as any[],
      tabOrder: { value: ['browser-a'] },
      adoptTab: (_d: any, index?: number) => { adopted.push(index); return _d; },
    };
    adoptTransferredTab(store as any, { id: 'tab-new' } as any, undefined, window.screenX);
    expect(adopted).toEqual([1]);
  });

  it('navigates to a neighbour before releasing the active tab, and acks only after release', async() => {
    // risk: active chat unmounts without saving state, or target adopts before source flushes
    const log: string[] = [];
    const navigated: string[] = [];
    const onNavigate = (ev: Event) => { navigated.push((ev as CustomEvent<{ tabId: string }>).detail.tabId); log.push('navigate'); };
    window.addEventListener('sulla:navigate-tab', onNavigate);
    persistActiveTabId('tab-a');
    const store = {
      tabs: [{ id: 'tab-a' }, { id: 'tab-b' }] as any[],
      releaseTab: (id: string) => { log.push(`release:${ id }`); return { id } as any; },
    };
    await releaseTransferredTab(store as any, 'xfer-1', 'tab-a', (t, id) => log.push(`ack:${ t }:${ id }`));
    window.removeEventListener('sulla:navigate-tab', onNavigate);
    expect(navigated).toEqual(['tab-b']);
    expect(log).toEqual(['navigate', 'release:tab-a', 'ack:xfer-1:tab-a']);
  });

  it('does not navigate when the released tab is not active', async() => {
    // risk: background tab release yanking the user off their current tab
    persistActiveTabId('tab-b');
    const navigate = vi.fn();
    window.addEventListener('sulla:navigate-tab', navigate);
    const ack = vi.fn();
    const store = {
      tabs: [{ id: 'tab-a' }, { id: 'tab-b' }] as any[],
      releaseTab: (id: string) => ({ id } as any),
    };
    await releaseTransferredTab(store as any, 'xfer-2', 'tab-a', ack);
    window.removeEventListener('sulla:navigate-tab', navigate);
    expect(navigate).not.toHaveBeenCalled();
    expect(ack).toHaveBeenCalledWith('xfer-2', 'tab-a');
  });
});

describe('agent tab suggestions', () => {
  it('opens a distinct Paper tab for a different file instead of reusing the viewed tab', async() => {
    // risk: files/open routes a different file into the Paper tab the human is reading
    const store = useBrowserTabs();
    const existing = store.createTab('about:blank', {
      mode: 'paper',
      title: 'Current.md',
      documentFile: { fileId: 'current', path: 'Current.md' },
    });
    let result: BrowserTab | undefined;
    try {
      result = openDocumentTab({ fileId: 'requested', path: 'Requested.md' }, false, true);
      expect(result.id).not.toBe(existing.id);
      expect(result.documentFile?.fileId).toBe('requested');
      expect(result.agentSuggestion).toBe(true);
      expect(existing.documentFile?.fileId).toBe('current');
    } finally {
      await store.closeTab(existing.id);
      if (result) await store.closeTab(result.id);
    }
  });

  it('stages a same-file path change until the human selects the Paper tab', async() => {
    // risk: files/open changes the path of a Paper tab the human is reading
    const store = useBrowserTabs();
    const existing = store.createTab('about:blank', {
      mode: 'paper',
      title: 'Current.md',
      documentFile: { fileId: 'same-file', path: 'Current.md' },
    });
    try {
      const result = openDocumentTab({ fileId: 'same-file', path: 'folder/Updated.md' }, false, true);
      expect(result.id).toBe(existing.id);
      expect(result.documentFile?.path).toBe('Current.md');
      expect(result.suggestionDocumentFile?.path).toBe('folder/Updated.md');
      expect(result.agentSuggestion).toBe(true);
    } finally {
      await store.closeTab(existing.id);
    }
  });

  it('mirrors a suggestion without routing or colliding with shell tab IDs', async() => {
    // risk: an agent-tab broadcast accidentally changes the human's route
    const store = useBrowserTabs();
    const collidingLocalTab = store.restoreHistoryTab('explicit-qa', 'Local');
    const collidingAgentNamespaceTab = store.restoreHistoryTab('agent-tab-explicit-qa', 'Local namespace collision');
    const onNavigate = vi.fn();
    window.addEventListener('sulla:navigate-tab', onNavigate);
    try {
      mainTabsChangeHandler?.({}, [{ assetId: 'explicit-qa', title: 'QA', url: 'https://example.com', origin: 'agent', agentSuggestion: true }]);
      const mirrored = store.tabs.find(tab => tab.assetId === 'explicit-qa');
      expect(mirrored?.id).not.toBe(collidingLocalTab.id);
      expect(mirrored?.id).not.toBe(collidingAgentNamespaceTab.id);
      expect(mirrored?.id).toBe('agent-tab-explicit-qa-1');
      expect(mirrored?.agentSuggestion).toBe(true);
      expect(onNavigate).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('sulla:navigate-tab', onNavigate);
      await store.closeTab('explicit-qa');
      await store.closeTab('agent-tab-explicit-qa');
      await store.closeTab('agent-tab-explicit-qa-1');
    }
  });
});
