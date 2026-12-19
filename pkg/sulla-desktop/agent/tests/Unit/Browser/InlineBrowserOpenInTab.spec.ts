// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { EventEmitter } from 'node:events';

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@pkg/window/browserTabViewManager', () => ({ BrowserTabViewManager: { getInstance: () => ({}) } }));
vi.mock('@pkg/window', () => ({ getWindow: () => null, openUrlInApp: vi.fn() }));
vi.mock('@pkg/window/internalTabViewManager', () => ({ InternalTabViewManager: { getInstance: () => ({ chatTabHosts: () => [], resolveOwner: () => null }) } }));
vi.mock('@pkg/agent/services/DecisionService', () => ({ decisionService: { requestQuestion: vi.fn() } }));
vi.mock('@pkg/main/browserTabs/GuestBridge', () => ({ GuestBridge: class {} }));

import type { BrowserWindow, WebContents, WebContentsView } from 'electron';
import { InlineBrowserSessionService, type InlineBrowserSessionViewPort } from '@pkg/main/browserTabs/InlineBrowserSessionService';
import { TabCaller } from '@pkg/main/browserTabs/TabCaller';

function createViewHarness(): InlineBrowserSessionViewPort & { owner: BrowserWindow } {
  const views = new Map<string, WebContentsView>();
  const contents = new Map<string, any>();
  const owner = {
    id: 42,
    isDestroyed: () => false,
    webContents: { isDestroyed: () => false, send: vi.fn() },
  } as unknown as BrowserWindow;

  return {
    owner,
    async ownerWindowForThread() { return owner; },
    currentOwnerWindowForThread() { return owner; },
    createView(sessionId: string, url: string) {
      const webContents = Object.assign(new EventEmitter(), {
        url,
        title: 'Example',
        isDestroyed: () => false,
        getURL: () => url,
        getTitle: () => 'Example',
      });
      const view = { webContents, setBounds: vi.fn() } as unknown as WebContentsView;
      views.set(sessionId, view);
      contents.set(sessionId, webContents);
      return view;
    },
    destroyView(sessionId: string) {
      views.delete(sessionId);
      contents.delete(sessionId);
    },
    getView(sessionId: string) { return views.get(sessionId) ?? null; },
    ownerWindowId(sessionId: string) { return views.has(sessionId) ? owner.id : null; },
    ownerWindow(sessionId: string) { return views.has(sessionId) ? owner : null; },
    getWebContents(sessionId: string): WebContents | null { return contents.get(sessionId) ?? null; },
    createBridge() { return {} as any; },
  };
}

describe('InlineBrowserSessionService.openInTab', () => {
  let service: InlineBrowserSessionService | null = null;

  afterEach(() => {
    service?.dispose();
    service = null;
  });

  it('opens the current inline page in the owner window tab strip and supports reopening after navigation', async() => {
    // risk: TabRegistry.open(origin:'user') creates a hidden view ignored by mirrorMainTabs, so "Open in tab" opens nothing.
    const views = createViewHarness();
    const openUrlTab = vi.fn();
    let seq = 0;
    service = new InlineBrowserSessionService(
      views,
      { requestQuestion: vi.fn(), subscribe: () => () => undefined } as any,
      () => 1_000,
      () => `seq-${ ++seq }`,
      { subscribe: () => () => undefined },
      openUrlTab,
    );
    const caller = new TabCaller('thread-1', undefined, {
      rootThreadId: 'root-1', executionThreadId: 'thread-1', agentId: 'account-manager', channel: 'sulla-desktop',
    });

    const opened = await service.openOrNavigate({ caller, assetId: 'sign-in', url: 'https://bragduel.com/api/auth/get-session' });
    const first = await service.openInTab(opened.snapshot.sessionId);

    expect(first).toEqual({ tabId: 'inline_tab_seq-2' });
    expect(openUrlTab).toHaveBeenCalledWith('https://bragduel.com/api/auth/get-session', views.owner);
    expect(service.snapshot(opened.snapshot.sessionId)?.placement).toBe('tab');

    await service.openOrNavigate({ caller, assetId: 'sign-in', url: 'https://bragduel.com/login' });
    const second = await service.openInTab(opened.snapshot.sessionId);

    expect(second).toEqual({ tabId: 'inline_tab_seq-3' });
    expect(openUrlTab).toHaveBeenLastCalledWith('https://bragduel.com/login', views.owner);
  });

  it('returns null and does not open a tab for missing or closed sessions', async() => {
    const views = createViewHarness();
    const openUrlTab = vi.fn();
    service = new InlineBrowserSessionService(
      views,
      { requestQuestion: vi.fn(), subscribe: () => () => undefined } as any,
      () => 1_000,
      () => 'id-1',
      { subscribe: () => () => undefined },
      openUrlTab,
    );
    const caller = new TabCaller('thread-1', undefined, {
      rootThreadId: 'root-1', executionThreadId: 'thread-1', agentId: 'account-manager', channel: 'sulla-desktop',
    });

    expect(await service.openInTab('missing')).toBeNull();

    const opened = await service.openOrNavigate({ caller, assetId: 'closed', url: 'https://bragduel.com/' });
    service.close(opened.snapshot.sessionId, true);
    expect(await service.openInTab(opened.snapshot.sessionId)).toBeNull();
    expect(openUrlTab).not.toHaveBeenCalled();
  });
});
