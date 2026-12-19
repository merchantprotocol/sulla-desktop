// @vitest-environment jsdom
// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { afterEach, describe, expect, it, vi } from 'vitest';

const ipcInvoke = vi.hoisted(() => vi.fn(async() => []));
const ipcListeners = vi.hoisted(() => new Map<string, (...args: any[]) => void>());

vi.mock('@pkg/utils/ipcRenderer', () => ({
  ipcRenderer: {
    on:                 vi.fn((channel: string, handler: (...args: any[]) => void) => { ipcListeners.set(channel, handler); }),
    once:               vi.fn(),
    send:               vi.fn(),
    sendSync:           vi.fn(),
    invoke:             ipcInvoke,
    removeListener:     vi.fn(),
    removeAllListeners: vi.fn(),
  },
}));

import { openDocumentTab, useBrowserTabs } from '@pkg/composables/useBrowserTabs';

afterEach(() => {
  ipcInvoke.mockClear();
  const store = useBrowserTabs();
  for (const tab of [...store.tabs]) {
    if (tab.mode === 'paper' || tab.mode === 'chat') store.closeTab(tab.id);
  }
});

describe('useBrowserTabs · B4 fresh reload & transient field hygiene', () => {
  // Story: Re-clicking a pinned sulla-file:// dashboard pill when its Paper tab is already open triggers a fresh reload IPC without duplicating the tab
  // Asked: 2026-12-17 · Source: START-PAGE-PILLS-BRIEF.md / ACCEPTANCE-start-page-pills.md (A3, B4; decision eeb4a86c-1d71-4e65-9fb1-85dc7a05e7f2)
  // Catches: openDocumentTab silently skipping reloadNonce updates or failing to notify internal-tab-view:reload-document for an already-open Paper tab
  it('reuses the existing Paper tab and invokes internal-tab-view:reload-document when reloadNonce changes', () => {
    const store = useBrowserTabs();
    const chat = store.createTab('about:blank', { mode: 'chat', title: 'Original Chat' });

    const opened = openDocumentTab({ fileId: 'file_dash_b4', path: 'Dashboards/sales.html', collectionId: 'col_1', reloadNonce: 1 }, true);
    expect(opened.mode).toBe('paper');
    expect(ipcInvoke).not.toHaveBeenCalledWith('internal-tab-view:reload-document', expect.anything(), expect.anything());

    // Clicking the same pinned pill again after an edit passes a newer reloadNonce.
    const reloaded = openDocumentTab({ fileId: 'file_dash_b4', path: 'Dashboards/sales.html', collectionId: 'col_1', reloadNonce: 2 }, true);
    expect(reloaded.id).toBe(opened.id);
    expect(reloaded.documentFile?.reloadNonce).toBe(2);
    expect(ipcInvoke).toHaveBeenCalledWith('internal-tab-view:reload-document', opened.id, {
      fileId:       'file_dash_b4',
      path:         'Dashboards/sales.html',
      collectionId: 'col_1',
      reloadNonce:  2,
    });

    // Original chat tab stays untouched.
    expect(store.tabs.find(t => t.id === chat.id)?.title).toBe('Original Chat');
  });

  // Story: Transient reloadNonce and initialPrompt fields are stripped when persisting tabs so reloads and dashboard prompts never replay after restart
  // Asked: 2026-12-17 · Source: START-PAGE-PILLS-BRIEF.md / ACCEPTANCE-start-page-pills.md (A9, B4; decision eeb4a86c-1d71-4e65-9fb1-85dc7a05e7f2)
  // Catches: initialPrompt or reloadNonce being persisted to localStorage and re-firing on app restart
  it('strips transient initialPrompt, initialPromptMode, and reloadNonce when persisting tabs', () => {
    const store = useBrowserTabs();
    store.createTab('about:blank', {
      mode:              'chat',
      title:             'From Dashboard',
      initialPrompt:     'Do not replay on restart',
      initialPromptMode: 'new-chat',
    });
    openDocumentTab({ fileId: 'file_persist_1', path: 'Dashboards/live.html', reloadNonce: 77 }, false);

    // Trigger synchronous persistence flush as on window unload.
    window.dispatchEvent(new Event('beforeunload'));

    const savedKeys = Object.keys(localStorage).filter(k => k.includes('tabs'));
    const raw = savedKeys.map(k => localStorage.getItem(k) || '').join('\n');

    expect(raw).toContain('From Dashboard');
    expect(raw).toContain('file_persist_1');
    expect(raw).not.toContain('Do not replay on restart');
    expect(raw).not.toContain('initialPromptMode');
    expect(raw).not.toContain('reloadNonce');
  });
});
