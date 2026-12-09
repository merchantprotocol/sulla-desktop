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

describe('TabRegistry browser access', () => {
  beforeEach(() => {
    for (const tab of tabRegistry.list()) tabRegistry.close(tab.assetId);
    ports.send.mockClear();
  });

  it('allows a different caller to activate and close an existing agent tab', () => {
    // risk: caller scoping blocks an agent from continuing work in an existing browser tab.
    tabRegistry.open({ assetId: 'human', url: 'https://human.example.test/', origin: 'user' });
    const owner = new TabCaller('owner-thread', { kind: 'graph', sessionId: 'owner-graph' });
    const other = new TabCaller('other-thread', { kind: 'graph', sessionId: 'other-graph' });
    const agent = tabRegistry.open({ assetId: 'agent', url: 'https://agent.example.test/', origin: 'agent', active: true, caller: owner });

    expect(tabRegistry.getActiveAssetId()).toBe('agent');
    tabRegistry.requestActivation('agent', other);
    expect(ports.send).toHaveBeenCalledWith('tabs:request-activation', agent);
    expect(tabRegistry.close('agent', other)).toBe(true);
    expect(tabRegistry.getActiveAssetId()).toBe('human');
  });

  it('evicts the oldest agent tab across callers instead of refusing the next open', () => {
    // risk: a caller-specific tab cap prevents an agent from opening a required page.
    const callers = Array.from({ length: 11 }, (_, index) => new TabCaller(`worker-${ index }`));
    for (let index = 0; index < 10; index++) {
      tabRegistry.open({ assetId: `agent-${ index }`, url: `https://agent.example.test/${ index }`, origin: 'agent', caller: callers[index] });
    }

    expect(() => tabRegistry.open({ assetId: 'agent-10', url: 'https://agent.example.test/10', origin: 'agent', caller: callers[10] })).not.toThrow();
    expect(tabRegistry.get('agent-0')).toBeNull();
    expect(tabRegistry.get('agent-10')).not.toBeNull();
    for (let index = 1; index < 10; index++) expect(tabRegistry.get(`agent-${ index }`)).not.toBeNull();
  });

  it('keeps normal user-tab activation and close behavior unchanged', () => {
    // risk: removing agent access checks changes the human's own selected tab behavior.
    tabRegistry.open({ assetId: 'user-one', url: 'https://one.example.test/', origin: 'user' });
    tabRegistry.open({ assetId: 'user-two', url: 'https://two.example.test/', origin: 'user' });
    expect(tabRegistry.getActiveAssetId()).toBe('user-two');
    tabRegistry.close('user-two');
    expect(tabRegistry.getActiveAssetId()).toBe('user-one');
    tabRegistry.close('user-one');
    expect(tabRegistry.getActiveAssetId()).toBeNull();
  });
});
