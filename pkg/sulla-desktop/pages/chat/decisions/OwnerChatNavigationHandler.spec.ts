// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it, vi } from 'vitest';

import type { BrowserTab } from '@pkg/composables/useBrowserTabs';
import { OWNER_CHAT_ACK_CHANNEL, OWNER_CHAT_REQUEST_CHANNEL } from '@pkg/shared/ownerChatNavigation';

import { OwnerChatNavigationHandler, type OwnerChatNavigationIpc } from './OwnerChatNavigationHandler';

class FakeOwnerIpc implements OwnerChatNavigationIpc {
  listener?: (event: unknown, request: unknown) => void;
  readonly acknowledgements: unknown[] = [];
  on(_channel: string, listener: (event: unknown, request: unknown) => void): void { this.listener = listener; }
  removeListener(_channel: string, listener: (event: unknown, request: unknown) => void): void { if (this.listener === listener) this.listener = undefined; }
  send(channel: string, acknowledgement: unknown): void {
    if (channel === OWNER_CHAT_ACK_CHANNEL) this.acknowledgements.push(acknowledgement);
  }
  request(request: unknown): void { this.listener?.({}, request); }
}

class MemoryOwnerTabs {
  readonly tabs: BrowserTab[] = [];
  private readonly threadTabs = new Map<string, string>();
  readonly restore = vi.fn((entry: { id: string; thread_id?: string; title?: string }): BrowserTab => {
    const existingId = entry.thread_id ? this.threadTabs.get(entry.thread_id) : undefined;
    const existing = this.tabs.find(tab => tab.id === existingId || tab.id === entry.id);
    if (existing) return existing;
    const tab: BrowserTab = { id: entry.id, url: 'about:blank', title: entry.title || 'Chat', favicon: '', loading: false, mode: 'chat' };
    this.tabs.push(tab);
    if (entry.thread_id) this.threadTabs.set(entry.thread_id, tab.id);
    return tab;
  });
  linkThread(tabId: string, threadId: string): void { this.threadTabs.set(threadId, tabId); }
  activeTabId: string | null = null;
  readonly activate = vi.fn(async(tabId: string): Promise<boolean> => { this.activeTabId = tabId; return true; });
}

async function waitForAcknowledgements(ipc: FakeOwnerIpc, count: number): Promise<void> {
  await vi.waitFor(() => expect(ipc.acknowledgements).toHaveLength(count));
}

describe('OwnerChatNavigationHandler', () => {
  it('restores and focuses the existing tab for a conversation instead of creating another', async() => {
    // risk: reopening a chat creates duplicate tabs and loses the original transcript selection
    const ipc = new FakeOwnerIpc();
    const tabs = new MemoryOwnerTabs();
    tabs.tabs.push({ id: 'original-tab', url: 'about:blank', title: 'Root chat', favicon: '', loading: false, mode: 'chat', assetId: 'root-thread' });
    tabs.linkThread('original-tab', 'root-thread');
    const handler = new OwnerChatNavigationHandler(ipc, tabs.restore, tabs.activate);
    handler.start();
    ipc.request({ requestId: 'owner-request-1', conversationId: 'root-thread', title: 'Synthetic decision' });
    await waitForAcknowledgements(ipc, 1);

    expect(tabs.tabs).toHaveLength(1);
    expect(tabs.restore).toHaveBeenCalledWith({ id: 'root-thread', thread_id: 'root-thread', type: 'graph', title: 'Synthetic decision' });
    expect(tabs.activeTabId).toBe('original-tab');
    expect(ipc.acknowledgements).toEqual([{ requestId: 'owner-request-1', result: { ok: true } }]);
    handler.stop();
  });

  it('deduplicates two simultaneous requests so only one owner tab is created', async() => {
    // risk: a double click creates two tabs for the same root conversation
    const ipc = new FakeOwnerIpc();
    const tabs = new MemoryOwnerTabs();
    let resolveActivation!: () => void;
    tabs.activate.mockImplementation(() => new Promise<boolean>(resolve => { resolveActivation = () => resolve(true); }));
    const handler = new OwnerChatNavigationHandler(ipc, tabs.restore, tabs.activate);
    handler.start();
    ipc.request({ requestId: 'owner-request-1', conversationId: 'root-thread', title: 'Root' });
    ipc.request({ requestId: 'owner-request-2', conversationId: 'root-thread', title: 'Root' });
    await vi.waitFor(() => expect(tabs.restore).toHaveBeenCalledTimes(1));
    resolveActivation();
    await waitForAcknowledgements(ipc, 2);

    expect(tabs.tabs).toHaveLength(1);
    expect(tabs.activate).toHaveBeenCalledTimes(1);
    expect(ipc.acknowledgements).toEqual([
      { requestId: 'owner-request-1', result: { ok: true } },
      { requestId: 'owner-request-2', result: { ok: true } },
    ]);
    handler.stop();
  });

  it('focuses the same conversation again after an already-focused duplicate route', async() => {
    // risk: repeat clicks stop working once the owner is already on the target chat
    const ipc = new FakeOwnerIpc();
    const tabs = new MemoryOwnerTabs();
    const handler = new OwnerChatNavigationHandler(ipc, tabs.restore, tabs.activate);
    handler.start();
    ipc.request({ requestId: 'owner-request-1', conversationId: 'root-thread', title: 'Root' });
    await waitForAcknowledgements(ipc, 1);
    ipc.request({ requestId: 'owner-request-2', conversationId: 'root-thread', title: 'Root' });
    await waitForAcknowledgements(ipc, 2);

    expect(tabs.tabs).toHaveLength(1);
    expect(tabs.activeTabId).toBe('root-thread');
    expect(tabs.activate).toHaveBeenCalledTimes(2);
    expect(ipc.acknowledgements).toEqual([
      { requestId: 'owner-request-1', result: { ok: true } },
      { requestId: 'owner-request-2', result: { ok: true } },
    ]);
    handler.stop();
  });

  it('acknowledges a resolved route failure instead of claiming the chat was focused', async() => {
    // risk: Vue Router resolves aborted/cancelled navigation as a value, falsely reporting success
    const ipc = new FakeOwnerIpc();
    const tabs = new MemoryOwnerTabs();
    tabs.activate.mockResolvedValue(false);
    const handler = new OwnerChatNavigationHandler(ipc, tabs.restore, tabs.activate);
    handler.start();
    ipc.request({ requestId: 'owner-request-1', conversationId: 'root-thread', title: 'Root' });
    await waitForAcknowledgements(ipc, 1);

    expect(ipc.acknowledgements).toEqual([{ requestId: 'owner-request-1', result: { ok: false, reason: 'failed' } }]);
    handler.stop();
  });

  it('acknowledges failed activation instead of leaving the request pending', async() => {
    // risk: a failed route switch is silently reported as success
    const ipc = new FakeOwnerIpc();
    const tabs = new MemoryOwnerTabs();
    tabs.activate.mockRejectedValue(new Error('route is unavailable'));
    const handler = new OwnerChatNavigationHandler(ipc, tabs.restore, tabs.activate);
    handler.start();
    ipc.request({ requestId: 'owner-request-1', conversationId: 'root-thread', title: 'Root' });
    await waitForAcknowledgements(ipc, 1);
    expect(ipc.acknowledgements).toEqual([{ requestId: 'owner-request-1', result: { ok: false, reason: 'failed' } }]);
    handler.stop();
  });
});
