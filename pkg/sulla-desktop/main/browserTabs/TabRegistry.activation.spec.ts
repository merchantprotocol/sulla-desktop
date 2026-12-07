// SPDX-License-Identifier: GPL-2.0-or-later
import { beforeEach, describe, expect, it, vi } from 'vitest';

const ports = vi.hoisted(() => {
  const send = vi.fn();
  const page = { loadURL: vi.fn(async() => undefined) };
  const window = { isDestroyed: () => false, webContents: { isDestroyed: () => false, send } };
  return {
    send, window, page,
    manager: {
      createView: vi.fn(), destroyView: vi.fn(), getOwnerWindow: () => window, getFocusedTab: vi.fn(() => null),
      wakeView: vi.fn(), getWebContents: () => page,
    },
  };
});
vi.mock('@pkg/window/browserTabViewManager', () => ({ BrowserTabViewManager: { getInstance: () => ports.manager } }));
vi.mock('./GuestBridge', () => ({ GuestBridge: class {} }));
import { tabRegistry } from './TabRegistry';
import { TabCaller } from './TabCaller';

describe('agent tab suggestions', () => {
  beforeEach(() => {
    for (const tab of tabRegistry.list()) tabRegistry.close(tab.assetId);
    ports.send.mockClear();
    ports.page.loadURL.mockClear();
    ports.manager.wakeView.mockClear();
  });
  it('marks a top-level agent activation request without routing or selecting it', () => {
    // risk: a top-level QA request steals the human's tab before mirroring
    const caller = TabCaller.fromToolState({ metadata: { threadId: 'chat', desktopChatVisible: true } });
    const record = tabRegistry.open({ assetId: 'owned', url: 'https://example.com', caller });
    expect(ports.send).not.toHaveBeenCalled();
    tabRegistry.requestActivation('owned', caller);
    expect(record.agentSuggestion).toBe(true);
    expect(tabRegistry.getActiveAssetId()).not.toBe('owned');
    expect(ports.send).not.toHaveBeenCalled();
  });
  it('does not select or route activation for the same delegated owner', () => {
    const owner = { kind: 'graph' as const, sessionId: 'one' };
    const caller = TabCaller.fromToolState({ metadata: { threadId: 'worker', isSubAgent: true } }, owner);
    tabRegistry.open({ assetId: 'human', url: 'https://human.test', origin: 'user' });
    tabRegistry.open({ assetId: 'owned', url: 'https://example.com', owner, caller, active: true });
    tabRegistry.requestActivation('owned', caller);
    tabRegistry.setActive('owned', caller);
    expect(tabRegistry.getActiveAssetId()).toBe('human');
    expect(tabRegistry.get('owned')?.agentSuggestion).toBe(true);
    expect(ports.send).not.toHaveBeenCalled();
  });
  it('stages a same-ID agent URL update on the selected tab until the human accepts it', () => {
    const caller = new TabCaller('selected-agent-tab');
    const record = tabRegistry.open({ assetId: 'selected', url: 'https://old.example/', title: 'Old', caller });
    tabRegistry.setActive('selected');
    ports.page.loadURL.mockClear();

    tabRegistry.open({ assetId: 'selected', url: 'https://new.example/', title: 'New', caller, active: true });

    expect(record).toMatchObject({ url: 'https://old.example/', title: 'Old', suggestedUrl: 'https://new.example/', suggestedTitle: 'New', agentSuggestion: true });
    expect(ports.page.loadURL).not.toHaveBeenCalled();

    tabRegistry.setActive('selected');
    expect(ports.page.loadURL).toHaveBeenCalledWith('https://new.example/');
    expect(record).toMatchObject({ url: 'https://new.example/', title: 'New', agentSuggestion: false });
    expect(record.suggestedUrl).toBeUndefined();
  });
  it('refuses another session and an unbound caller', () => {
    // risk: another graph hijacking an owned tab
    tabRegistry.open({ assetId: 'owned', url: 'https://example.com', owner: { kind: 'graph', sessionId: 'one' } });
    expect(() => tabRegistry.requestActivation('owned', new TabCaller('thread-two', { kind: 'graph', sessionId: 'two' }))).toThrow('Browser tab is not available to this caller.');
    expect(() => tabRegistry.requestActivation('owned', TabCaller.fromToolState(undefined))).toThrow('Browser tab is not available to this caller.');
    expect(ports.send).not.toHaveBeenCalled();
  });
});
