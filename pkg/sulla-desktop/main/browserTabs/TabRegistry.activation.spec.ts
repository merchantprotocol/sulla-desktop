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

describe('owner-scoped explicit activation', () => {
  beforeEach(() => {
    for (const tab of tabRegistry.list()) tabRegistry.close(tab.assetId);
    ports.send.mockClear();
  });
  it('delivers the record only to its owning shell before asynchronous mirroring', () => {
    // risk: route requested before the renderer knows the new tab
    const caller = TabCaller.fromToolState({ metadata: { threadId: 'chat', desktopChatVisible: true } });
    const record = tabRegistry.open({ assetId: 'owned', url: 'https://example.com', caller });
    expect(ports.send).not.toHaveBeenCalled();
    tabRegistry.requestActivation('owned', caller);
    expect(ports.send).toHaveBeenCalledWith('tabs:request-activation', record);
  });
  it('does not select or route activation for the same delegated owner', () => {
    const owner = { kind: 'graph' as const, sessionId: 'one' };
    const caller = TabCaller.fromToolState({ metadata: { threadId: 'worker', isSubAgent: true } }, owner);
    tabRegistry.open({ assetId: 'human', url: 'https://human.test', origin: 'user' });
    tabRegistry.open({ assetId: 'owned', url: 'https://example.com', owner, caller, active: true });
    tabRegistry.requestActivation('owned', caller);
    tabRegistry.setActive('owned', caller);
    expect(tabRegistry.getActiveAssetId()).toBe('human');
    expect(ports.send).not.toHaveBeenCalled();
  });
  it('refuses another session and an unbound caller', () => {
    // risk: another graph hijacking an owned tab
    tabRegistry.open({ assetId: 'owned', url: 'https://example.com', owner: { kind: 'graph', sessionId: 'one' } });
    expect(() => tabRegistry.requestActivation('owned', new TabCaller('thread-two', { kind: 'graph', sessionId: 'two' }))).toThrow('Browser tab is not available to this caller.');
    expect(() => tabRegistry.requestActivation('owned', TabCaller.fromToolState(undefined))).toThrow('Browser tab is not available to this caller.');
    expect(ports.send).not.toHaveBeenCalled();
  });
});
