// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { EventEmitter } from 'node:events';

import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  ipcMain:     undefined as EventEmitter | undefined,
  updateTitle: vi.fn().mockResolvedValue(undefined),
  trustedMap:  new Map<unknown, unknown>(),
}));

vi.mock('electron', async() => {
  const { EventEmitter: EE } = await import('node:events');
  const ipcMain = new EE();

  state.ipcMain = ipcMain;
  return {
    default: {
      session: { fromPartition: () => ({}) },
      app: { isPackaged: false },
      ipcMain,
    },
    app:             { isPackaged: false },
    ipcMain,
    WebContentsView: class {
      readonly hostIpc = new EE();
      readonly webContents = Object.assign(new EE(), {
        loadURL:                 vi.fn().mockResolvedValue(undefined),
        send:                    vi.fn((channel: string, ...args: unknown[]) => {
          this.hostIpc.emit(channel, {}, ...args);
        }),
        setBackgroundThrottling: vi.fn(),
        isDestroyed:             () => false,
        focus:                   vi.fn(),
        close:                   vi.fn(),
        reload:                  vi.fn(),
        reloadIgnoringCache:     vi.fn(),
        isFocused:               vi.fn(() => false),
      });

      setBounds = vi.fn();
      setVisible = vi.fn();
      setBackgroundColor = vi.fn();
    },
  };
});

vi.mock('@pkg/window/agentWindowTrust', () => ({
  agentWindowFromSender: (sender: unknown) => state.trustedMap.get(sender) ?? null,
}));

vi.mock('@pkg/agent/database/models/ConversationHistoryModel', () => ({
  ConversationHistoryModel: {
    updateTitle: state.updateTitle,
  },
}));

import { HostedTabRenameBridge } from './HostedTabRenameBridge';

import type { BrowserTab } from '@pkg/composables/useBrowserTabs';
import { InternalTabViewIpc } from '@pkg/main/startup/InternalTabViewIpc';
import { InternalTabViewManager } from '@pkg/window/internalTabViewManager';

describe('HostedTabRenameBridge + InternalTabViewIpc end-to-end rename flow (B1)', () => {
  afterEach(() => {
    state.ipcMain?.removeAllListeners();
    state.trustedMap.clear();
    state.updateTitle.mockClear();
  });

  it('renames both the hosted chat thread (renameByHuman) and the owner tab, then clears owner customTitle on host sync', async() => {
    const handlers = new Map<string, (...args: any[]) => unknown>();
    const ipc = {
      handle: (channel: string, handler: (...args: any[]) => unknown) => {
        handlers.set(channel, handler);
      },
      on: vi.fn(),
    };
    const step = new InternalTabViewIpc();

    await step.register({ ipc } as never);

    const owner = {
      id:          501,
      isDestroyed: () => false,
      once:        vi.fn(),
      webContents: { send: vi.fn() },
      contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
    };

    state.trustedMap.set(owner.webContents, owner);

    // Owner activates a process-per-tab chat view.
    const manager = InternalTabViewManager.getInstance() as any;
    const ownerTab: BrowserTab = {
      id:          'chat-e2e-1',
      url:         'about:blank',
      title:       'New Chat',
      favicon:     '',
      loading:     false,
      mode:        'chat',
      customTitle: 'Q4 Launch Plan',
    };

    manager.activate(owner, ownerTab.id, 'main', { x: 0, y: 0, width: 800, height: 600 }, { ...ownerTab, customTitle: undefined });
    const hostedView = manager.tabs.get(ownerTab.id).view;

    // Hosted ChatPage connects HostedTabRenameBridge to its host IPC and ChatController.
    let threadTitle = 'New Chat';
    const renameByHuman = vi.fn((next: string) => {
      threadTitle = next;
    });
    const hostTab: BrowserTab = { ...ownerTab, customTitle: undefined };
    const bridge = new HostedTabRenameBridge(ownerTab.id, hostedView.hostIpc, {
      getCurrentTitle: () => threadTitle,
      renameByHuman,
      syncTabTitle:    next => {
        hostTab.title = next;
        hostTab.customTitle = undefined;
      },
    });

    bridge.connect();

    // 1. Untrusted sender is rejected by owner(event) trust check.
    const renameHandler = handlers.get('internal-tab-view:rename')!;

    expect(() => renameHandler({ sender: {} }, ownerTab.id, 'Spoofed')).toThrow('Untrusted internal tab caller');
    expect(renameByHuman).not.toHaveBeenCalled();

    // 2. Trusted owner invokes internal-tab-view:rename -> main forwards to hosted view -> ChatPage calls renameByHuman!
    expect(renameHandler({ sender: owner.webContents }, ownerTab.id, 'Q4 Launch Plan')).toBe(true);
    expect(renameByHuman).toHaveBeenCalledExactlyOnceWith('Q4 Launch Plan');
    expect(threadTitle).toBe('Q4 Launch Plan');
    expect(hostTab.title).toBe('Q4 Launch Plan');
    expect(hostTab.customTitle).toBeUndefined();

    // 3. When host syncs updated descriptor back to owner (even if JSON/IPC omitted undefined customTitle),
    //    AgentRouter's ownerPatchForHostedUpdate explicitly clears owner's temporary customTitle.
    const roundTrippedDescriptor = JSON.parse(JSON.stringify(hostTab)) as BrowserTab;
    const ownerPatch = HostedTabRenameBridge.ownerPatchForHostedUpdate(roundTrippedDescriptor);

    expect(ownerPatch.title).toBe('Q4 Launch Plan');
    expect('customTitle' in ownerPatch).toBe(true);
    expect(ownerPatch.customTitle).toBeUndefined();

    // 4. Non-chat tab updates without a customTitle property preserve the user's owner customTitle.
    const nonChatDescriptor: BrowserTab = {
      id:      'files-1',
      url:     'about:blank',
      title:   'File Manager',
      favicon: '',
      loading: false,
      mode:    'files',
    };
    const nonChatPatch = HostedTabRenameBridge.ownerPatchForHostedUpdate(nonChatDescriptor);

    expect('customTitle' in nonChatPatch).toBe(false);

    bridge.dispose();
    manager.destroy(owner, ownerTab.id);
  });

  it('persists background/released chat title through ConversationHistoryModel when no live view is mounted', async() => {
    const handlers = new Map<string, (...args: any[]) => unknown>();
    const step = new InternalTabViewIpc();

    await step.register({
      ipc: {
        handle: (channel: string, handler: (...args: any[]) => unknown) => {
          handlers.set(channel, handler);
        },
        on: vi.fn(),
      },
    } as never);

    const owner = {
      id:          502,
      isDestroyed: () => false,
      once:        vi.fn(),
      webContents: { send: vi.fn() },
      contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
    };

    state.trustedMap.set(owner.webContents, owner);
    const manager = InternalTabViewManager.getInstance() as any;

    manager.activate(owner, 'chat-released-1', 'main', { x: 0, y: 0, width: 800, height: 600 }, { id: 'chat-released-1', mode: 'chat', title: 'Old' });
    // Simulate HiddenTabReleaser having closed the hidden view.
    manager.tabs.get('chat-released-1').view = undefined;

    const renameHandler = handlers.get('internal-tab-view:rename')!;

    // Without a known conversationId/threadId, tab-keyed ConversationHistoryModel row (tabId) is still updated.
    expect(renameHandler({ sender: owner.webContents }, 'chat-released-1', 'Title Without Thread Id')).toBe(true);
    expect(state.updateTitle).toHaveBeenCalledExactlyOnceWith('chat-released-1', 'Title Without Thread Id');

    state.updateTitle.mockClear();
    // With an explicit conversationId distinct from tabId, BOTH tab-keyed and thread-keyed rows are updated.
    expect(renameHandler({ sender: owner.webContents }, 'chat-released-1', 'Persisted Background Title', 'conv-real-789')).toBe(true);
    expect(manager.tabs.get('chat-released-1').descriptor).toMatchObject({ customTitle: 'Persisted Background Title' });
    expect(state.updateTitle).toHaveBeenCalledTimes(2);
    expect(state.updateTitle).toHaveBeenNthCalledWith(1, 'chat-released-1', 'Persisted Background Title');
    expect(state.updateTitle).toHaveBeenNthCalledWith(2, 'conv-real-789', 'Persisted Background Title');

    state.updateTitle.mockClear();
    // When conversationId matches tabId, updateTitle is deduplicated to a single call.
    expect(renameHandler({ sender: owner.webContents }, 'chat-released-1', 'Deduplicated Title', 'chat-released-1')).toBe(true);
    expect(state.updateTitle).toHaveBeenCalledExactlyOnceWith('chat-released-1', 'Deduplicated Title');

    manager.destroy(owner, 'chat-released-1');
  });

  // Story: Hosted chat tab updates clear transient initialPrompt and initialPromptMode independently without affecting non-chat tabs (Hop 4)
  // Asked: 2026-12-18 · Source: START-PAGE-PILLS-BRIEF.md, MORNING-REPORT-BRIEF.md, ACCEPTANCE-start-page-pills.md (A9), ACCEPTANCE-morning-report.md (M5)
  // Catches: stale initialPrompt or initialPromptMode re-sending on reload, or omitting initialPromptMode accidentally wiping a live initialPrompt
  it('clears initialPrompt and initialPromptMode independently on chat tab updates while leaving non-chat tabs untouched', () => {
    // 1) Chat descriptor omitting both transient prompt fields explicitly clears both in owner patch.
    const bothCleared = HostedTabRenameBridge.ownerPatchForHostedUpdate({
      id:      'chat-prompt-1',
      url:     'about:blank',
      title:   'Morning Report',
      favicon: '',
      loading: false,
      mode:    'chat',
    });
    expect('initialPrompt' in bothCleared).toBe(true);
    expect(bothCleared.initialPrompt).toBeUndefined();
    expect('initialPromptMode' in bothCleared).toBe(true);
    expect(bothCleared.initialPromptMode).toBeUndefined();

    // 2) Live initialPrompt is preserved when initialPromptMode is omitted, while initialPromptMode is cleared.
    const promptPreserved = HostedTabRenameBridge.ownerPatchForHostedUpdate({
      id:            'chat-prompt-2',
      url:           'about:blank',
      title:         'New Chat',
      favicon:       '',
      loading:       false,
      mode:          'chat',
      initialPrompt: 'Summarize morning blockers',
    });
    expect(promptPreserved.initialPrompt).toBe('Summarize morning blockers');
    expect('initialPromptMode' in promptPreserved).toBe(true);
    expect(promptPreserved.initialPromptMode).toBeUndefined();

    // 3) Live initialPromptMode is preserved when initialPrompt is omitted, while initialPrompt is cleared.
    const modePreserved = HostedTabRenameBridge.ownerPatchForHostedUpdate({
      id:                'chat-prompt-3',
      url:               'about:blank',
      title:             'New Chat',
      favicon:           '',
      loading:           false,
      mode:              'chat',
      initialPromptMode: 'prefill',
    });
    expect('initialPrompt' in modePreserved).toBe(true);
    expect(modePreserved.initialPrompt).toBeUndefined();
    expect(modePreserved.initialPromptMode).toBe('prefill');

    // 4) Non-chat tab descriptors do not have initialPrompt or initialPromptMode keys injected.
    const nonChatPatch = HostedTabRenameBridge.ownerPatchForHostedUpdate({
      id:      'files-prompt-1',
      url:     'about:blank',
      title:   'Files',
      favicon: '',
      loading: false,
      mode:    'files',
    });
    expect('initialPrompt' in nonChatPatch).toBe(false);
    expect('initialPromptMode' in nonChatPatch).toBe(false);
  });
});
