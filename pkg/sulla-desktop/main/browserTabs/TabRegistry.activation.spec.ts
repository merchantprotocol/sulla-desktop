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

  it('keeps the active id and emits no activation request over repeated agent tab calls', () => {
    // risk: one repeated browser operation eventually routes the user's window to an agent-owned tab.
    const human = tabRegistry.open({ assetId: 'human-repeated', url: 'https://human.example.test/', origin: 'user' });
    const caller = new TabCaller('repeated-worker');

    for (let index = 0; index < 25; index++) {
      tabRegistry.open({ assetId: `agent-${ index }`, url: `https://agent.example.test/${ index }`, origin: 'agent', active: true, caller });
      tabRegistry.requestActivation(`agent-${ index }`, caller);
      expect(tabRegistry.getActiveAssetId()).toBe(human.assetId);
    }

    expect(ports.send).not.toHaveBeenCalled();
  });

  it('does not activate a caller-owned tab even when it is labeled user-origin', () => {
    // risk: an agent relabels its tab to bypass the no-activation boundary.
    const human = tabRegistry.open({ assetId: 'human-origin', url: 'https://human.example.test/', origin: 'user' });
    const caller = new TabCaller('origin-spoof-worker');
    const agent = tabRegistry.open({ assetId: 'agent-labeled-user', url: 'https://agent.example.test/', origin: 'user', active: true, caller });

    expect(agent.origin).toBe('agent');
    expect(tabRegistry.getActiveAssetId()).toBe(human.assetId);
    expect(ports.send).not.toHaveBeenCalled();
  });

  it('keeps normal user-tab activation behavior unchanged', () => {
    // risk: agent-only suppression changes normal user activation or promotes a hidden agent tab on close.
    tabRegistry.open({ assetId: 'user-one', url: 'https://one.example.test/', origin: 'user' });
    tabRegistry.open({ assetId: 'user-two', url: 'https://two.example.test/', origin: 'user' });
    tabRegistry.open({ assetId: 'agent-background', url: 'https://agent.example.test/', origin: 'agent' });
    expect(tabRegistry.getActiveAssetId()).toBe('user-two');
    tabRegistry.close('user-two');
    expect(tabRegistry.getActiveAssetId()).toBe('user-one');
    tabRegistry.close('user-one');
    expect(tabRegistry.getActiveAssetId()).toBeNull();
  });

  it('evicts only the opening caller\'s oldest tab at the agent cap', () => {
    // risk: resource-cap enforcement closes another graph's or the human's browser session.
    const owner = new TabCaller('cap-owner');
    const other = new TabCaller('cap-other', { kind: 'graph', sessionId: 'other-graph' });
    tabRegistry.open({ assetId: 'human-cap', url: 'https://human.example.test/', origin: 'user' });
    tabRegistry.open({ assetId: 'own-oldest', url: 'https://owner.example.test/old', origin: 'agent', caller: owner });
    tabRegistry.open({ assetId: 'own-newer', url: 'https://owner.example.test/new', origin: 'agent', caller: owner });
    for (let index = 0; index < 8; index++) {
      tabRegistry.open({ assetId: `other-${ index }`, url: `https://other.example.test/${ index }`, origin: 'agent', caller: other });
    }
    tabRegistry.get('own-oldest')!.lastAccessedAt = 1;
    tabRegistry.get('own-newer')!.lastAccessedAt = 2;

    tabRegistry.open({ assetId: 'own-latest', url: 'https://owner.example.test/latest', origin: 'agent', caller: owner });

    expect(tabRegistry.get('own-oldest')).toBeNull();
    expect(tabRegistry.get('own-newer')).not.toBeNull();
    expect(tabRegistry.get('human-cap')).not.toBeNull();
    for (let index = 0; index < 8; index++) expect(tabRegistry.get(`other-${ index }`)).not.toBeNull();
  });

  it('refuses the eleventh tab when the caller has no safely evictable tab', () => {
    // risk: an unowned caller evicts another graph or human tab to satisfy the registry cap.
    const owner = new TabCaller('only-owner', { kind: 'graph', sessionId: 'only-graph' });
    for (let index = 0; index < 10; index++) {
      tabRegistry.open({ assetId: `only-${ index }`, url: `https://only.example.test/${ index }`, origin: 'agent', caller: owner });
    }

    expect(() => tabRegistry.open({ assetId: 'eleventh', url: 'https://new.example.test/', origin: 'agent', caller: new TabCaller('other') }))
      .toThrow('no tab owned by this caller can be safely evicted');
    expect(tabRegistry.get('eleventh')).toBeNull();
    for (let index = 0; index < 10; index++) expect(tabRegistry.get(`only-${ index }`)).not.toBeNull();
  });
});
