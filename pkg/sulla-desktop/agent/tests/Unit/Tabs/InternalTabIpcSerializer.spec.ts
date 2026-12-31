// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// @vitest-environment jsdom

import { reactive, readonly } from 'vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ipcHarness = vi.hoisted(() => ({
  send:      vi.fn(),
  invoke:    vi.fn(async() => []),
  listeners: new Map<string, (...args: any[]) => void>(),
}));

vi.mock('electron', () => ({
  default: { session: { fromPartition: () => ({}) }, app: { isPackaged: false } },
  app:     { isPackaged: false },
  WebContentsView: class {
    webContents = {
      loadURL:                 vi.fn().mockResolvedValue(undefined),
      send:                    vi.fn(),
      invalidate:              vi.fn(),
      setBackgroundThrottling: vi.fn(),
      on:                      vi.fn(),
      once:                    vi.fn(),
      removeListener:          vi.fn(),
      isDestroyed:             () => false,
      focus:                   vi.fn(),
      close:                   vi.fn(),
      reload:                  vi.fn(),
      reloadIgnoringCache:     vi.fn(),
      isFocused:               vi.fn(() => false),
    };
    setBounds = vi.fn();
    setVisible = vi.fn();
    setBackgroundColor = vi.fn();
  },
}));

vi.mock('@pkg/utils/ipcRenderer', () => ({
  ipcRenderer: {
    send:               ipcHarness.send,
    sendSync:           vi.fn(),
    invoke:             ipcHarness.invoke,
    on:                 vi.fn((channel: string, handler: (...args: any[]) => void) => {
      ipcHarness.listeners.set(channel, handler);
    }),
    once:               vi.fn(),
    removeListener:     vi.fn(),
    removeAllListeners: vi.fn(),
  },
}));

import { InternalTabIpcSerializer } from '@pkg/composables/InternalTabIpcSerializer';
import type { BrowserTab } from '@pkg/composables/useBrowserTabs';
import { HostedTabRenameBridge } from '@pkg/pages/chat/services/HostedTabRenameBridge';
import { InternalTabViewManager } from '@pkg/window/internalTabViewManager';

const registeredBeforeUnloadListeners: EventListenerOrEventListenerObject[] = [];
const originalAddEventListener = window.addEventListener.bind(window);

beforeEach(() => {
  ipcHarness.send.mockClear();
  ipcHarness.invoke.mockClear();
  ipcHarness.listeners.clear();
  window.history.replaceState({}, '', '/');
  localStorage.clear();
  vi.spyOn(window, 'addEventListener').mockImplementation((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
    if (type === 'beforeunload') registeredBeforeUnloadListeners.push(listener);
    return originalAddEventListener(type, listener, options);
  });
});

afterEach(() => {
  while (registeredBeforeUnloadListeners.length > 0) {
    const listener = registeredBeforeUnloadListeners.pop()!;
    window.removeEventListener('beforeunload', listener);
  }
  window.history.replaceState({}, '', '/');
  vi.restoreAllMocks();
});

describe('InternalTabIpcSerializer · deep plain IPC serialization (N2)', () => {
  // Story: Isolated internal tab views serialize Vue reactive/readonly BrowserTab descriptors into deep plain structured-clone-safe payloads without leaking openStartedAt or undefined customTitle
  // Asked: 2026-12-18 · Source: FAST-DOCUMENT-NAVIGATION-BRIEF.md / ACCEPTANCE-fast-document-navigation.md (N2)
  // Catches: Vue Proxies throwing DataCloneError across Electron IPC, openStartedAt leaking over IPC, undefined customTitle wiping user-set owner titles, or circular refs/functions crashing serialization
  it('unwraps nested reactive/readonly Proxies into structuredClone-safe payloads, strips openStartedAt and undefined keys, and handles circular/non-cloneable values', () => {
    const serializer = new InternalTabIpcSerializer();
    const sharedMeta = { tag: 'shared' };
    const cyclic: Record<string, unknown> = { label: 'nested', sharedA: sharedMeta, sharedB: sharedMeta };
    cyclic.self = cyclic;
    Object.defineProperty(cyclic, 'exploding', {
      enumerable: true,
      get() {
        throw new Error('getter failed');
      },
    });

    const reactiveTab = reactive({
      id:             'paper-proxy-1',
      url:            'about:blank',
      title:          'overview.html',
      favicon:        '',
      loading:        false,
      mode:           'paper' as const,
      customTitle:    undefined,
      openStartedAt:  1_700_000_000_000,
      lastAccessedAt: 1_700_000_000_500,
      documentFile:   reactive({
        fileId:       'file_100',
        path:         'Reports/overview.html',
        collectionId: 'col_home',
        reloadNonce:  4,
      }),
      filesNavigation: reactive({
        path:         'Reports',
        section:      'files',
        collectionId: 'col_home',
        versionId:    undefined,
      }),
      agentChat: reactive({
        threadId:        'thread-1',
        agentId:         'agent-1',
        agentName:       'Analyst',
        parentThreadId:  'parent-1',
        parentAgentId:   'manager-1',
        parentAgentName: 'Manager',
        contractId:      'contract-1',
        depth:           1,
      }),
      extraFn:     () => 'strip me',
      extraSymbol: Symbol('strip'),
      extraDate:   new Date('2026-12-18T12:00:00.000Z'),
      extraRegex:  /report-\d+/gi,
      extraCyclic: cyclic,
      extraList:   reactive(['ok', undefined, () => 'drop', { nested: true }]),
    }) as unknown as BrowserTab;

    const readonlyProxyTab = readonly(reactiveTab) as unknown as BrowserTab;

    // Confirm raw reactive Proxy itself fails structuredClone (reproduces the Electron IPC DataCloneError).
    expect(() => structuredClone(readonlyProxyTab)).toThrow();

    const serialized = serializer.serializeTabDescriptor(readonlyProxyTab);

    // Must pass structuredClone cleanly with zero Proxies.
    const cloned = structuredClone(serialized) as unknown as Record<string, unknown>;
    expect(cloned).toMatchObject({
      id:             'paper-proxy-1',
      title:          'overview.html',
      mode:           'paper',
      lastAccessedAt: 1_700_000_000_500,
      documentFile:   {
        fileId:       'file_100',
        path:         'Reports/overview.html',
        collectionId: 'col_home',
        reloadNonce:  4,
      },
      filesNavigation: {
        path:         'Reports',
        section:      'files',
        collectionId: 'col_home',
      },
      agentChat: {
        threadId: 'thread-1',
        agentId:  'agent-1',
        depth:    1,
      },
      extraCyclic: {
        label:   'nested',
        sharedA: { tag: 'shared' },
        sharedB: { tag: 'shared' },
      },
      extraList: ['ok', { nested: true }],
    });

    // Transient openStartedAt and undefined keys must be omitted (not present as key: undefined).
    expect('openStartedAt' in serialized).toBe(false);
    expect('customTitle' in serialized).toBe(false);
    expect('versionId' in (serialized.filesNavigation as Record<string, unknown>)).toBe(false);
    expect('extraFn' in (serialized as unknown as Record<string, unknown>)).toBe(false);
    expect('extraSymbol' in (serialized as unknown as Record<string, unknown>)).toBe(false);
    expect('self' in (cloned.extraCyclic as Record<string, unknown>)).toBe(false);
    expect('exploding' in (cloned.extraCyclic as Record<string, unknown>)).toBe(false);
    expect((cloned.extraDate as Date).toISOString()).toBe('2026-12-18T12:00:00.000Z');
    expect((cloned.extraRegex as RegExp).source).toBe('report-\\d+');
  });

  // Story: serializeDocumentFile preserves finite reloadNonce and string collectionId while omitting undefined or non-finite values
  // Asked: 2026-12-18 · Source: FAST-DOCUMENT-NAVIGATION-BRIEF.md / ACCEPTANCE-fast-document-navigation.md (N2, N12)
  // Catches: non-finite reloadNonce (NaN/Infinity) or reactive documentFile Proxies leaking across IPC or explicit undefined keys overwriting existing fields
  it('normalizes reactive documentFile objects and omits undefined or non-finite reloadNonce', () => {
    const serializer = new InternalTabIpcSerializer();
    const reactiveDoc = readonly(reactive({
      fileId:       'file_1',
      path:         'Docs/a.md',
      collectionId: undefined,
      reloadNonce:  Number.NaN,
    })) as any;

    const clean = serializer.serializeDocumentFile(reactiveDoc);
    expect(structuredClone(clean)).toEqual({ fileId: 'file_1', path: 'Docs/a.md' });
    expect('collectionId' in clean).toBe(false);
    expect('reloadNonce' in clean).toBe(false);

    const withNonce = serializer.serializeDocumentFile(reactive({
      fileId:       'file_2',
      path:         'Docs/b.html',
      collectionId: 'col_2',
      reloadNonce:  9,
    }));
    expect(structuredClone(withNonce)).toEqual({
      fileId:       'file_2',
      path:         'Docs/b.html',
      collectionId: 'col_2',
      reloadNonce:  9,
    });
  });
});

describe('Isolated Paper tab live host title sync & monotonic reload-document listener (N2, N11, N12)', () => {
  // Story: Navigating a relative link inside an isolated Paper tab syncs the updated title and documentFile to the host tab bar while preserving user-set customTitle
  // Asked: 2026-12-18 · Source: FAST-DOCUMENT-NAVIGATION-BRIEF.md / ACCEPTANCE-fast-document-navigation.md (N2)
  // Catches: flushPersistTabs throwing DataCloneError on nested reactive documentFile, sending openStartedAt, firing outside tabHost=1, or wiping user-set owner customTitle
  it('flushes structured-clone-safe Paper tab updates on tabHost=1 through InternalTabViewManager and HostedTabRenameBridge while preserving owner customTitle', async() => {
    window.history.replaceState({}, '', '/?tabHost=1&tabId=paper-iso-n2');
    vi.resetModules();

    const { useBrowserTabs } = await import('@pkg/composables/useBrowserTabs');
    const store = useBrowserTabs();

    const hostedTab = store.createTab('about:blank', {
      mode:         'paper',
      title:        'index.html',
      documentFile: { fileId: 'file_index', path: 'Reports/index.html', collectionId: 'col_main' },
    });
    // Align tab id with the isolated host query tabId and set transient/undefined fields.
    store.releaseTab(hostedTab.id);
    store.adoptTab({
      id:             'paper-iso-n2',
      url:            'about:blank',
      title:          'index.html',
      favicon:        '',
      loading:        false,
      mode:           'paper',
      customTitle:    undefined,
      openStartedAt:  123_456,
      documentFile:   { fileId: 'file_index', path: 'Reports/index.html', collectionId: 'col_main' },
      lastAccessedAt: 100,
    });

    // Simulate relative link navigation inside DocumentPage updating title + documentFile.
    store.updateTab('paper-iso-n2', {
      title:        'chapter-2.html',
      documentFile: { fileId: 'file_ch2', path: 'Reports/chapter-2.html', collectionId: 'col_main' },
    });

    ipcHarness.send.mockClear();
    window.dispatchEvent(new Event('beforeunload'));

    const updateCalls = ipcHarness.send.mock.calls.filter(([ch]) => ch === 'internal-tab-view:update');
    expect(updateCalls).toHaveLength(1);
    const [, sentTabId, sentDescriptor] = updateCalls[0] as [string, string, BrowserTab];
    expect(sentTabId).toBe('paper-iso-n2');

    // Payload sent over IPC must survive structuredClone and omit openStartedAt / undefined customTitle.
    const ipcCloned = structuredClone(sentDescriptor);
    expect(ipcCloned.title).toBe('chapter-2.html');
    expect(ipcCloned.documentFile).toEqual({
      fileId:       'file_ch2',
      path:         'Reports/chapter-2.html',
      collectionId: 'col_main',
    });
    expect('openStartedAt' in ipcCloned).toBe(false);
    expect('customTitle' in ipcCloned).toBe(false);

    // Feed through InternalTabViewManager.notifyTabUpdate -> owner window -> HostedTabRenameBridge.
    const owner = {
      id:          701,
      isDestroyed: () => false,
      once:        vi.fn(),
      webContents: { send: vi.fn() },
      contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
    };
    const manager = new (InternalTabViewManager as any)();
    manager.activate(owner, 'paper-iso-n2', 'main', { x: 0, y: 0, width: 900, height: 600 }, {
      id:           'paper-iso-n2',
      mode:         'paper',
      title:        'index.html',
      customTitle:  'My Pinned Dashboard',
      documentFile: { fileId: 'file_index', path: 'Reports/index.html', collectionId: 'col_main' },
    });
    const hostSender = manager.tabs.get('paper-iso-n2').view.webContents;
    owner.webContents.send.mockClear();

    manager.notifyTabUpdate(hostSender, 'paper-iso-n2', ipcCloned);

    expect(owner.webContents.send).toHaveBeenCalledExactlyOnceWith(
      'internal-tab-view:updated',
      'paper-iso-n2',
      expect.objectContaining({
        id:           'paper-iso-n2',
        title:        'chapter-2.html',
        documentFile: { fileId: 'file_ch2', path: 'Reports/chapter-2.html', collectionId: 'col_main' },
      }),
    );

    const forwarded = owner.webContents.send.mock.calls[0][2] as BrowserTab;
    const ownerPatch = HostedTabRenameBridge.ownerPatchForHostedUpdate(forwarded);
    expect(ownerPatch.title).toBe('chapter-2.html');
    expect(ownerPatch.documentFile).toEqual({
      fileId:       'file_ch2',
      path:         'Reports/chapter-2.html',
      collectionId: 'col_main',
    });
    // Non-chat tab patch must NOT inject customTitle: undefined, so owner's customTitle stays intact.
    expect('customTitle' in ownerPatch).toBe(false);
  });

  // Story: flushPersistTabs only sends internal-tab-view:update when running in an isolated tab host (tabHost=1)
  // Asked: 2026-12-18 · Source: FAST-DOCUMENT-NAVIGATION-BRIEF.md / ACCEPTANCE-fast-document-navigation.md (N2)
  // Catches: main shell window with a tabId query param erroneously emitting internal-tab-view:update back to main process
  it('does not emit internal-tab-view:update when tabHost is not 1', async() => {
    window.history.replaceState({}, '', '/?tabId=paper-main-1');
    vi.resetModules();

    const { useBrowserTabs } = await import('@pkg/composables/useBrowserTabs');
    const store = useBrowserTabs();
    store.adoptTab({
      id:             'paper-main-1',
      url:            'about:blank',
      title:          'main.html',
      favicon:        '',
      loading:        false,
      mode:           'paper',
      documentFile:   { fileId: 'file_main', path: 'main.html' },
      lastAccessedAt: 100,
    });

    ipcHarness.send.mockClear();
    window.dispatchEvent(new Event('beforeunload'));

    const updateCalls = ipcHarness.send.mock.calls.filter(([ch]) => ch === 'internal-tab-view:update');
    expect(updateCalls).toHaveLength(0);
  });

  // Story: Re-opening an existing Paper tab via openDocumentTab serializes reactive documentFile payloads and preserves existing collectionId when omitted
  // Asked: 2026-12-18 · Source: FAST-DOCUMENT-NAVIGATION-BRIEF.md / ACCEPTANCE-fast-document-navigation.md (N2, N12)
  // Catches: openDocumentTab sending a reactive Proxy over internal-tab-view:reload-document or wiping collectionId when an update omits it
  it('serializes documentFile and preserves existing collectionId in openDocumentTab', async() => {
    window.history.replaceState({}, '', '/');
    vi.resetModules();

    const { openDocumentTab, useBrowserTabs } = await import('@pkg/composables/useBrowserTabs');
    const store = useBrowserTabs();
    for (const t of [...store.tabs]) store.releaseTab(t.id);

    const first = openDocumentTab({
      fileId:       'file_keep_col',
      path:         'Dashboards/v1.html',
      collectionId: 'col_preserved',
      reloadNonce:  1,
    }, false);

    ipcHarness.invoke.mockClear();

    // Pass a reactive Proxy input omitting collectionId and bumping reloadNonce.
    const reactiveUpdate = reactive({
      fileId:       'file_keep_col',
      path:         'Dashboards/v2.html',
      collectionId: undefined,
      reloadNonce:  2,
    }) as any;

    const updated = openDocumentTab(reactiveUpdate, false);
    expect(updated.id).toBe(first.id);
    expect(updated.title).toBe('v2.html');
    expect(updated.documentFile).toEqual({
      fileId:       'file_keep_col',
      path:         'Dashboards/v2.html',
      collectionId: 'col_preserved',
      reloadNonce:  2,
    });

    const reloadCall = (ipcHarness.invoke.mock.calls as unknown as any[][]).find(([ch]) => ch === 'internal-tab-view:reload-document');
    expect(reloadCall).toBeDefined();
    expect(structuredClone(reloadCall![2])).toEqual({
      fileId:       'file_keep_col',
      path:         'Dashboards/v2.html',
      collectionId: 'col_preserved',
      reloadNonce:  2,
    });
  });

  // Story: Isolated Paper tab reload-document IPC listener enforces monotonic reloadNonce so stale lower, duplicate, or missing nonces never regress or drop reloads
  // Asked: 2026-12-18 · Source: FAST-DOCUMENT-NAVIGATION-BRIEF.md / ACCEPTANCE-fast-document-navigation.md (N11, N12)
  // Catches: a stale lower or duplicate reloadNonce regressing target.documentFile.reloadNonce or failing to trigger DocumentPage's reloadNonce watcher
  it('enforces monotonic reloadNonce in the isolated internal-tab-view:reload-document listener', async() => {
    window.history.replaceState({}, '', '/?tabHost=1&tabId=paper-iso-reload');
    vi.resetModules();

    const { useBrowserTabs } = await import('@pkg/composables/useBrowserTabs');
    const store = useBrowserTabs();
    store.adoptTab({
      id:             'paper-iso-reload',
      url:            'about:blank',
      title:          'kpi.html',
      favicon:        '',
      loading:        false,
      mode:           'paper',
      documentFile:   { fileId: 'file_kpi', path: 'Reports/kpi.html', collectionId: 'col_1', reloadNonce: 5 },
      lastAccessedAt: 100,
    });

    const listener = ipcHarness.listeners.get('internal-tab-view:reload-document');
    expect(listener).toBeTypeOf('function');

    // 1. Stale lower nonce (2 <= 5) bumps monotonically to 6 instead of regressing.
    listener!({}, 'paper-iso-reload', { fileId: 'file_kpi', path: 'Reports/kpi.html', reloadNonce: 2 });
    expect(store.getTab('paper-iso-reload')?.documentFile).toEqual({
      fileId:       'file_kpi',
      path:         'Reports/kpi.html',
      collectionId: 'col_1',
      reloadNonce:  6,
    });

    // 2. Duplicate equal nonce (6 <= 6) bumps monotonically to 7 so the reload is never dropped.
    listener!({}, 'paper-iso-reload', { fileId: 'file_kpi', path: 'Reports/kpi.html', reloadNonce: 6 });
    expect(store.getTab('paper-iso-reload')?.documentFile?.reloadNonce).toBe(7);

    // 3. Missing nonce (undefined) preserves current nonce (7) without regressing to undefined.
    listener!({}, 'paper-iso-reload', { fileId: 'file_kpi', path: 'Reports/updated.html' });
    expect(store.getTab('paper-iso-reload')?.documentFile).toEqual({
      fileId:       'file_kpi',
      path:         'Reports/updated.html',
      collectionId: 'col_1',
      reloadNonce:  7,
    });
    expect(store.getTab('paper-iso-reload')?.title).toBe('updated.html');

    // 4. Higher nonce (12 > 7) advances directly to 12 and explicit null collectionId clears collectionId.
    listener!({}, 'paper-iso-reload', { fileId: 'file_kpi', path: 'Reports/updated.html', collectionId: null, reloadNonce: 12 });
    expect(store.getTab('paper-iso-reload')?.documentFile).toEqual({
      fileId:      'file_kpi',
      path:        'Reports/updated.html',
      reloadNonce: 12,
    });
  });
});
