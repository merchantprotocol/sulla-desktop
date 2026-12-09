// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it, vi } from 'vitest';

import type { BrowserWindow, WebContents } from 'electron';
import { InlineBrowserOwnerWindowResolver } from './InlineBrowserOwnerWindowResolver';

const owner = (id: number): BrowserWindow => ({ id, isDestroyed: () => false } as unknown as BrowserWindow);
const contents = (): WebContents => ({ isDestroyed: () => false } as unknown as WebContents);

describe('InlineBrowserOwnerWindowResolver', () => {
  it('uses an agent chat descriptor for the root thread before consulting persisted chat history', async() => { // risk: a worker browser is created in the focused window instead of the chat that launched it
    const fallback = owner(1);
    const chatWindow = owner(3);
    const host = contents();
    const getByIds = vi.fn(async() => new Map());
    const resolver = new InlineBrowserOwnerWindowResolver(
      { chatTabHosts: () => [{ tabId: 'agent-chat-tab', contents: host, descriptor: { mode: 'chat', agentChat: { threadId: 'agent-root-thread' } } }] },
      { getByIds },
      () => chatWindow,
      () => fallback,
    );

    await expect(resolver.resolve('agent-root-thread')).resolves.toBe(chatWindow);
    expect(getByIds).not.toHaveBeenCalled();
  });

  it('chooses the owner of the chat tab whose persisted thread matches, not the fallback window', async() => { // risk: focus theft / browser view appears in the wrong agent window
    const fallback = owner(1);
    const chatWindow = owner(2);
    const first = contents();
    const second = contents();
    const ownerForContents = vi.fn((item: WebContents) => item === second ? chatWindow : fallback);
    const resolver = new InlineBrowserOwnerWindowResolver(
      { chatTabHosts: () => [
        { tabId: 'tab-a', contents: first, descriptor: { mode: 'chat' } },
        { tabId: 'tab-b', contents: second, descriptor: { mode: 'chat' } },
      ] },
      { getByIds: async ids => new Map(ids.map(id => [id, { thread_id: id === 'tab-b' ? 'thread-in-second-window' : 'other-thread' }])) },
      ownerForContents,
      () => fallback,
    );

    await expect(resolver.resolve('thread-in-second-window')).resolves.toBe(chatWindow);
    expect(ownerForContents).toHaveBeenCalledWith(second);
  });

  it('uses the main-agent fallback when the root thread is not open in any chat tab', async() => { // risk: losing an inline browser when its chat is not currently mounted
    const fallback = owner(1);
    const resolver = new InlineBrowserOwnerWindowResolver(
      { chatTabHosts: () => [] },
      { getByIds: async() => new Map() },
      () => null,
      () => fallback,
    );

    await expect(resolver.resolve('thread-not-open')).resolves.toBe(fallback);
  });

  it('re-resolves from the fallback to the chat’s current window and follows later window moves', async() => { // risk: a late-mounted or moved chat leaves its browser card stranded in the fallback window
    const fallback = owner(1);
    let currentOwner = owner(2);
    const host = contents();
    let hosts: Array<{ tabId: string; contents: WebContents; descriptor: unknown }> = [];
    const resolver = new InlineBrowserOwnerWindowResolver(
      { chatTabHosts: () => hosts },
      { getByIds: async() => new Map() },
      () => currentOwner,
      () => fallback,
    );

    await expect(resolver.resolve('late-chat')).resolves.toBe(fallback);
    hosts = [{ tabId: 'late-chat-tab', contents: host, descriptor: { mode: 'chat', agentChat: { threadId: 'late-chat' } } }];
    expect(resolver.currentWindow('late-chat')).toBe(currentOwner);

    currentOwner = owner(3);
    expect(resolver.currentWindow('late-chat')).toBe(currentOwner);
  });
});
