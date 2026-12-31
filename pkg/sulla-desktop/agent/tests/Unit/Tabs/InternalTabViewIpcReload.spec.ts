// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';

const reloadDocumentMock = vi.hoisted(() => vi.fn());
const openWorkspaceTabMock = vi.hoisted(() => vi.fn());
const trustedOwnerMock = vi.hoisted(() => vi.fn());

vi.mock('electron', () => ({
  default: {
    ipcMain: {
      on: vi.fn(),
    },
  },
}));

vi.mock('@pkg/agent/database/models/ConversationHistoryModel', () => ({
  ConversationHistoryModel: { updateTitle: vi.fn(async() => undefined) },
}));

vi.mock('@pkg/window/agentWindowTrust', () => ({
  agentWindowFromSender: (sender: unknown) => trustedOwnerMock(sender),
}));

vi.mock('@pkg/window/internalTabViewManager', () => ({
  InternalTabViewManager: {
    getInstance: () => ({
      activate:               vi.fn(),
      markChromeReady:        vi.fn(),
      setBounds:              vi.fn(),
      setVisible:             vi.fn(),
      destroy:                vi.fn(),
      reload:                 vi.fn(),
      reloadDocument:         reloadDocumentMock,
      renameTab:              vi.fn(),
      openWorkspaceTab:       openWorkspaceTabMock,
      notifyChatRunning:      vi.fn(),
      notifyChatPageActivity: vi.fn(),
      recordOpenTiming:       vi.fn(),
      descriptorFor:          vi.fn(),
      notifyTabUpdate:        vi.fn(),
      isAgentFilesSurface:    vi.fn(() => false),
      isAgentFilesSurfaceTab: vi.fn(() => false),
    }),
  },
}));

vi.mock('@pkg/main/startup/OwnerChatNavigationService', () => ({
  OwnerChatNavigationService: class {
    register() {}
  },
}));

import { InternalTabViewIpc } from '@pkg/main/startup/InternalTabViewIpc';

describe('InternalTabViewIpc · reload-document & open-workspace-tab registration', () => {
  // Story: The shell can push B4 fresh-reload requests for already-open Paper tabs through internal-tab-view:reload-document while rejecting untrusted callers
  // Asked: 2026-12-17 · Source: START-PAGE-PILLS-BRIEF.md / ACCEPTANCE-start-page-pills.md (B4; decision eeb4a86c-1d71-4e65-9fb1-85dc7a05e7f2)
  // Catches: missing internal-tab-view:reload-document IPC channel, broken delegation to manager.reloadDocument, or missing owner trust check
  it('registers internal-tab-view:reload-document, enforces owner trust, and delegates to InternalTabViewManager.reloadDocument', async() => {
    const handlers = new Map<string, (...args: any[]) => any>();
    const ipc = {
      handle: (channel: string, listener: (...args: any[]) => any) => {
        handlers.set(channel, listener);
      },
    };

    await new InternalTabViewIpc().register({ ipc } as any);

    expect(handlers.has('internal-tab-view:reload-document')).toBe(true);
    expect(handlers.has('internal-tab-view:open-workspace-tab')).toBe(true);

    const ownerWin = { isDestroyed: () => false };
    const trustedSender = { id: 1 };
    const untrustedSender = { id: 2 };
    trustedOwnerMock.mockImplementation((sender: unknown) => (sender === trustedSender ? ownerWin : null));

    const doc = { fileId: 'file_dash', path: 'Dashboards/main.html', reloadNonce: 5 };
    handlers.get('internal-tab-view:reload-document')!({ sender: trustedSender }, 'paper-1', doc);
    expect(reloadDocumentMock).toHaveBeenCalledExactlyOnceWith(ownerWin, 'paper-1', doc);

    expect(() => handlers.get('internal-tab-view:reload-document')!({ sender: untrustedSender }, 'paper-1', doc))
      .toThrow('Untrusted internal tab caller');
  });
});
