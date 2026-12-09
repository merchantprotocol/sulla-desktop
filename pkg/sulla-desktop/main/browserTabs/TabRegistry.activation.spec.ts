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

describe('TabRegistry agent activation boundary', () => {
  beforeEach(() => {
    for (const tab of tabRegistry.list()) tabRegistry.close(tab.assetId);
    ports.send.mockClear();
  });

  it('never changes the selected human tab when an agent opens, activates, or closes an agent tab', () => {
    // risk: an agent operation steals the user's selected browser tab.
    tabRegistry.open({ assetId: 'human', url: 'https://human.example.test/', origin: 'user' });
    const caller = new TabCaller('worker-thread', { kind: 'graph', sessionId: 'graph-one' });
    const agent = tabRegistry.open({ assetId: 'agent', url: 'https://agent.example.test/', origin: 'agent', active: true, caller });

    expect(tabRegistry.getActiveAssetId()).toBe('human');
    tabRegistry.requestActivation('agent', caller);
    expect(tabRegistry.getActiveAssetId()).toBe('human');
    expect(ports.send).not.toHaveBeenCalled();
    expect(tabRegistry.close('agent', caller)).toBe(true);
    expect(tabRegistry.getActiveAssetId()).toBe('human');
    expect(agent.origin).toBe('agent');
  });

  it('keeps normal user-tab activation behavior unchanged', () => {
    // risk: the activation guard accidentally suppresses explicit user-created browser tabs.
    tabRegistry.open({ assetId: 'user-one', url: 'https://one.example.test/', origin: 'user' });
    tabRegistry.open({ assetId: 'user-two', url: 'https://two.example.test/', origin: 'user' });
    expect(tabRegistry.getActiveAssetId()).toBe('user-two');
    tabRegistry.close('user-two');
    expect(tabRegistry.getActiveAssetId()).toBe('user-one');
  });
});
