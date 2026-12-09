// SPDX-License-Identifier: GPL-2.0-or-later
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => {
  const app = { once: vi.fn(), on: vi.fn(), off: vi.fn(), getPath: () => '/tmp', quit: vi.fn(), isPackaged: false };
  return { default: { app, BrowserWindow: { fromId: vi.fn() } }, app, BrowserWindow: { fromId: vi.fn() }, WebContentsView: class {} };
});
vi.mock('@pkg/window/agentWindowTrust', () => ({ agentWindowFromSender: vi.fn(() => null) }));
vi.mock('@pkg/window/internalTabViewManager', () => ({ InternalTabViewManager: { getInstance: () => ({}) } }));

import type { InlineBrowserViewSource, InlineBrowserHumanInputSink } from '@pkg/main/browserTabs/InlineBrowserPorts';
import { InlineSurfaceManager } from '@pkg/window/InlineSurfaceManager';
import { InlineBrowserViewIpc } from './InlineBrowserViewIpc';

describe('InlineBrowserViewIpc', () => {
  it('only forwards set-bounds from the BrowserWindow that owns the requested session', async() => {
    // risk: another renderer window places or exposes a session-owned native page
    const handlers = new Map<string, (event: unknown, payload: unknown) => void>();
    const owner = { id: 20, isDestroyed: () => false };
    const foreign = { id: 21, isDestroyed: () => false };
    const ownerSender = {};
    const setInlineSurfaceBounds = vi.fn();
    const registerInlineSurfaceManager = vi.fn();
    const tabs = { registerInlineSurfaceManager, setInlineSurfaceBounds };
    const context = {
      ipc: { handle: vi.fn(), on: (channel: string, listener: (event: unknown, payload: unknown) => void) => handlers.set(channel, listener) },
      tabs: () => tabs,
    } as never;
    const source: InlineBrowserViewSource = {
      getView: () => null,
      ownerWindowId: sessionId => sessionId === 'owned' ? owner.id : null,
    };
    const sink: InlineBrowserHumanInputSink = { onHumanInput: vi.fn() };
    const ipc = new InlineBrowserViewIpc(source, sink, sender => sender === ownerSender ? owner as never : foreign as never,
      { fromId: id => id === owner.id ? owner as never : foreign as never }, {
        hostViewForSender: () => null,
        observeHostLayout: () => () => undefined,
        onHostDisposed: () => null,
      });

    await ipc.register(context);
    const handler = handlers.get('inline-browser:set-bounds');
    const payload = { sessionId: 'owned', rect: { x: 1, y: 2, width: 300, height: 200 }, visible: true };

    handler?.({ sender: {} }, payload);
    handler?.({ sender: ownerSender }, payload);
    handler?.({ sender: ownerSender }, { ...payload, rect: { x: Number.NaN, y: 2, width: 300, height: 200 } });

    expect(registerInlineSurfaceManager).toHaveBeenCalledTimes(1);
    expect(setInlineSurfaceBounds).toHaveBeenCalledTimes(1);
    expect(setInlineSurfaceBounds).toHaveBeenCalledWith('owned', payload.rect, true);
  });

  it('places a chat-host bounds request relative to its host view', async() => {
    // risk: tab-host card bounds are applied to the window origin, drawing over app chrome
    const handlers = new Map<string, (event: unknown, payload: unknown) => void>();
    const owner = Object.assign(new EventEmitter(), {
      id: 30,
      isDestroyed: () => false,
      contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
    });
    const ownerSender = {};
    const hostView = {};
    const webContents = new EventEmitter() as EventEmitter & { isDestroyed(): boolean };
    webContents.isDestroyed = () => false;
    const view = { webContents, setBounds: vi.fn() };
    let surfaceManager: InlineSurfaceManager | undefined;
    const tabs = {
      registerInlineSurfaceManager: (manager: InlineSurfaceManager) => { surfaceManager = manager; },
      setInlineSurfaceBounds: (sessionId: string, rect: any, visible: boolean) => surfaceManager?.setBounds(sessionId, rect, visible),
    };
    const context = {
      ipc: { handle: vi.fn(), on: (channel: string, listener: (event: unknown, payload: unknown) => void) => handlers.set(channel, listener) },
      tabs: () => tabs,
    } as never;
    const source: InlineBrowserViewSource = { getView: () => view as never, ownerWindowId: () => owner.id };
    const observeHostLayout = vi.fn((_sender: unknown, listener: (bounds: { x: number; y: number; width: number; height: number } | null, raised: boolean) => void) => {
      listener({ x: 40, y: 50, width: 100, height: 80 }, false);
      return vi.fn();
    });
    const tabHosts = {
      hostViewForSender: vi.fn(() => hostView as never),
      observeHostLayout,
      onHostDisposed: vi.fn(() => null),
    };
    const ipc = new InlineBrowserViewIpc(source, { onHumanInput: vi.fn() }, () => owner as never,
      { fromId: () => owner as never }, tabHosts);

    await ipc.register(context);
    handlers.get('inline-browser:set-bounds')?.({ sender: ownerSender }, {
      sessionId: 'tab-host-session', rect: { x: 3, y: 5, width: 20, height: 15 }, visible: true,
    });

    expect(tabHosts.hostViewForSender).toHaveBeenCalledWith(ownerSender);
    expect(observeHostLayout).toHaveBeenCalledWith(ownerSender, expect.any(Function));
    expect(view.setBounds).toHaveBeenCalledWith({ x: 43, y: 55, width: 20, height: 15 });
    expect(owner.contentView.addChildView).toHaveBeenCalledWith(view);
  });
});
