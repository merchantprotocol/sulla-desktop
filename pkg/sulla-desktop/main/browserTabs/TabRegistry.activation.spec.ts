// SPDX-License-Identifier: GPL-2.0-or-later
import { beforeEach, describe, expect, it, vi } from 'vitest';

const ports = vi.hoisted(() => ({
  send: vi.fn(),
  focusedAssetId: null as string | null,
  window: { isDestroyed: () => false, isFocused: () => true, webContents: { isDestroyed: () => false, send: vi.fn() } },
}));
vi.mock('@pkg/window/browserTabViewManager', () => ({ BrowserTabViewManager: { getInstance: () => ({
  createView: vi.fn(), destroyView: vi.fn(), getOwnerWindow: () => ports.window,
  getFocusedTab: () => ports.focusedAssetId,
}) } }));
vi.mock('./GuestBridge', () => ({ GuestBridge: class {} }));
import { tabRegistry } from './TabRegistry';
import { TabCaller } from './TabCaller';

describe('agent tab selection safety', () => {
  beforeEach(() => {
    ports.focusedAssetId = null;
    for (const tab of tabRegistry.list()) tabRegistry.close(tab.assetId);
    ports.send.mockClear();
  });

  it('never lets a top-level agent active:true or setActive move the human to its tab', () => {
    const human = tabRegistry.open({ assetId: 'human', url: 'https://human.test', origin: 'user' });
    const caller = TabCaller.fromToolState({ metadata: { threadId: 'chat', desktopChatVisible: true } });

    tabRegistry.open({ assetId: 'agent', url: 'https://agent.test', caller, active: true });
    tabRegistry.setActive('agent', caller);

    expect(tabRegistry.getActiveAssetId()).toBe(human.assetId);
    expect(ports.send).not.toHaveBeenCalled();
  });

  it('clones an agent upsert when the human is viewing the requested asset and leaves it unchanged', () => {
    const caller = new TabCaller('agent-thread');
    tabRegistry.open({ assetId: 'selected', url: 'https://example.test/old', caller });
    ports.focusedAssetId = 'selected';
    tabRegistry.setActive('selected');

    const replacement = tabRegistry.open({ assetId: 'selected', url: 'https://example.test/new', caller, active: true });

    expect(replacement.assetId).toBe('selected-agent-background');
    expect(tabRegistry.get('selected')?.url).toBe('https://example.test/old');
    expect(tabRegistry.get(replacement.assetId)?.url).toBe('https://example.test/new');
    expect(tabRegistry.getActiveAssetId()).toBe('selected');
    expect(ports.send).not.toHaveBeenCalled();
  });

  it('uses a new background identity instead of changing a selected tab even when the URL is unchanged', () => {
    const human = tabRegistry.open({ assetId: 'selected-user', url: 'https://example.test/same', title: 'Human title', origin: 'user' });
    const caller = new TabCaller('agent-thread');
    ports.focusedAssetId = human.assetId;

    const copy = tabRegistry.open({
      assetId: human.assetId, url: human.url, title: 'Agent title', origin: 'agent', caller, active: true,
    });

    expect(copy.assetId).toBe('selected-user-agent-background');
    expect(tabRegistry.get(human.assetId)).toMatchObject({ url: human.url, title: 'Human title', origin: 'user' });
    expect(tabRegistry.get(copy.assetId)).toMatchObject({ url: human.url, title: 'Agent title', origin: 'agent' });
    expect(tabRegistry.getActiveAssetId()).toBe(human.assetId);
  });

  it('does not reuse an inaccessible tab identity for a different graph session', () => {
    const owner = { kind: 'graph' as const, sessionId: 'one' };
    tabRegistry.open({ assetId: 'owned', url: 'https://example.test', owner });
    expect(() => tabRegistry.open({ assetId: 'owned', url: 'https://elsewhere.test', caller: new TabCaller('thread-two', { kind: 'graph', sessionId: 'two' }) })).toThrow('Browser tab is not available to this caller.');
  });
});
