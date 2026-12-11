// SPDX-License-Identifier: GPL-2.0-or-later
import { beforeEach, describe, expect, it, vi } from 'vitest';

const ports = vi.hoisted(() => {
  const send = vi.fn();
  const destroyView = vi.fn();
  const loadURL = vi.fn(() => Promise.resolve());
  return { send, destroyView, loadURL, window: { isDestroyed: () => false, webContents: { isDestroyed: () => false, send } } };
});
vi.mock('@pkg/window/browserTabViewManager', () => ({ BrowserTabViewManager: { getInstance: () => ({
  createView: vi.fn(), destroyView: ports.destroyView, getOwnerWindow: () => ports.window,
  getWebContents: () => ({ loadURL: ports.loadURL }), wakeView: vi.fn(),
}) } }));
vi.mock('./GuestBridge', () => ({ GuestBridge: class {} }));
import { tabRegistry } from './TabRegistry';
import { TabCaller } from './TabCaller';

describe('TabRegistry browser access', () => {
  beforeEach(() => {
    for (const tab of tabRegistry.list()) tabRegistry.close(tab.assetId);
    ports.send.mockClear();
    ports.destroyView.mockClear();
    ports.loadURL.mockClear();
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

  it('lets another graph session navigate an existing asset id', () => {
    // risk: tab ownership refuses an agent from continuing work in an existing browser tab.
    const owner = { kind: 'graph' as const, sessionId: 'owner-graph' };
    const otherOwner = { kind: 'graph' as const, sessionId: 'other-graph' };
    const opened = tabRegistry.open({
      assetId: 'shared-agent-tab', url: 'https://first.example.test/', origin: 'agent',
      caller: new TabCaller('owner-thread', owner), owner,
    } as any);

    const navigated = tabRegistry.open({
      assetId: 'shared-agent-tab', url: 'https://second.example.test/', origin: 'agent',
      caller: new TabCaller('other-thread', otherOwner), owner: otherOwner,
    } as any);

    expect(navigated).toBe(opened);
    expect(navigated.url).toBe('https://second.example.test/');
    expect(ports.loadURL).toHaveBeenCalledWith('https://second.example.test/');
  });

  it('evicts the oldest agent tab when opening beyond the ten-tab resource cap', () => {
    // risk: runaway agent tab accumulation exhausts process memory.
    const callers = Array.from({ length: 11 }, (_, index) => new TabCaller(`worker-${ index }`));
    tabRegistry.open({ assetId: 'human-cap', url: 'https://human.example.test/', origin: 'user' });
    for (let index = 0; index < 10; index++) {
      tabRegistry.open({ assetId: `agent-${ index }`, url: `https://agent.example.test/${ index }`, origin: 'agent', caller: callers[index] });
    }
    tabRegistry.get('agent-0')!.lastAccessedAt = 1;
    tabRegistry.get('agent-1')!.lastAccessedAt = 2;

    tabRegistry.open({ assetId: 'agent-10', url: 'https://agent.example.test/10', origin: 'agent', caller: callers[10] });

    expect(tabRegistry.list()).toHaveLength(11);
    expect(tabRegistry.get('human-cap')).not.toBeNull();
    expect(tabRegistry.get('agent-0')).toBeNull();
    expect(tabRegistry.get('agent-1')).not.toBeNull();
    expect(tabRegistry.get('agent-10')).not.toBeNull();
    expect(ports.destroyView).toHaveBeenCalledTimes(1);
    expect(ports.destroyView).toHaveBeenCalledWith('agent-0');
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
