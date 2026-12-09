// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it, vi } from 'vitest';

import type { InlineBrowserViewSource, InlineBrowserHumanInputSink } from '@pkg/main/browserTabs/InlineBrowserPorts';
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
      { fromId: id => id === owner.id ? owner as never : foreign as never });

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
});
