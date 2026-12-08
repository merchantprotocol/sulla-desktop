// SPDX-License-Identifier: GPL-2.0-or-later
import { beforeEach, describe, expect, it, vi } from 'vitest';

const ports = vi.hoisted(() => {
  const send = vi.fn();
  return { send, window: { isDestroyed: () => false, webContents: { isDestroyed: () => false, send } } };
});
vi.mock('@pkg/window/browserTabViewManager', () => ({ BrowserTabViewManager: { getInstance: () => ({
  createView: vi.fn(), destroyView: vi.fn(), getOwnerWindow: () => ports.window,
}) } }));
vi.mock('./GuestBridge', () => ({ GuestBridge: class {} }));
import { tabRegistry } from './TabRegistry';
import { TabCaller } from './TabCaller';

describe('explicit tab activation', () => {
  beforeEach(() => {
    for (const tab of tabRegistry.list()) tabRegistry.close(tab.assetId);
    ports.send.mockClear();
  });
  it('delivers the record only to its owning shell before asynchronous mirroring', () => {
    // risk: route requested before the renderer knows the new tab
    const owner = { kind: 'graph' as const, sessionId: 'one' };
    const record = tabRegistry.open({ assetId: 'owned', url: 'https://example.com', owner });
    expect(ports.send).not.toHaveBeenCalled();
    tabRegistry.requestActivation('owned', new TabCaller('thread-one', owner));
    expect(ports.send).toHaveBeenCalledWith('tabs:request-activation', record);
  });
  it('allows activation requests from any caller and routes them to the owning shell', () => {
    // risk: an obsolete caller scope prevents an agent from continuing work in an existing tab
    tabRegistry.open({ assetId: 'owned', url: 'https://example.com', owner: { kind: 'graph', sessionId: 'one' } });
    const record = tabRegistry.get('owned');
    tabRegistry.requestActivation('owned', new TabCaller('thread-two', { kind: 'graph', sessionId: 'two' }));
    tabRegistry.requestActivation('owned', TabCaller.fromToolState(undefined));
    expect(ports.send).toHaveBeenCalledTimes(2);
    expect(ports.send).toHaveBeenNthCalledWith(1, 'tabs:request-activation', record);
    expect(ports.send).toHaveBeenNthCalledWith(2, 'tabs:request-activation', record);
  });
});
