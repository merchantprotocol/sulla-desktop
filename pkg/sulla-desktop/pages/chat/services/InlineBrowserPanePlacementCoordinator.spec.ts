// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from 'vitest';

import type { InlineBrowserSessionSnapshot } from '@pkg/shared/inlineBrowser';
import { ChatPaneController } from './pane/ChatPaneController';
import { ChatPaneItemIdentity } from './pane/ChatPaneItemIdentity';
import { ChatPaneStateStore, type ChatPaneStorage } from './pane/ChatPaneStateStore';
import { InlineBrowserPanePlacementCoordinator } from './InlineBrowserPanePlacementCoordinator';

const browser = (placement: 'chat' | 'pane' | 'tab'): InlineBrowserSessionSnapshot => ({
  sessionId: 'inline-session', rootThreadId: 'root-chat', executionThreadId: 'root-chat', agentId: 'agent',
  url: 'https://example.test/', title: 'Example', lastAction: 'Opened Example', lastActionAt: 10,
  status: 'acting', placement, createdAt: 1,
});

class MemoryPaneStorage implements ChatPaneStorage {
  private readonly values = new Map<string, string>();
  getItem(key: string): string | null { return this.values.get(key) ?? null; }
  setItem(key: string, value: string): void { this.values.set(key, value); }
  removeItem(key: string): void { this.values.delete(key); }
}

describe('InlineBrowserPanePlacementCoordinator', () => {
  it('moves one session into and out of the pane without changing its live-session identity', () => { // risk: a second URL view appears or the browser stays live in both surfaces
    const coordinator = new InlineBrowserPanePlacementCoordinator(() => new Date(1234));
    const controller = new ChatPaneController('root-chat', new ChatPaneStateStore(new MemoryPaneStorage()), new ChatPaneItemIdentity());

    expect(coordinator.observe(browser('chat'), null, false, 'root-chat')).toBeNull();
    const show = coordinator.observe(browser('pane'), null, false, 'root-chat');
    expect(show?.kind).toBe('show');
    if (!show || show.kind !== 'show') throw new Error('Expected browser pane show event');
    expect(show.event.item).toEqual({ kind: 'inline-browser', sessionId: 'inline-session', title: 'Example' });
    expect(controller.apply(show.event)).toBe('shown');
    expect(controller.snapshot()).toMatchObject({ open: true, item: { kind: 'inline-browser', sessionId: 'inline-session' } });
    expect(coordinator.observe(browser('pane'), controller.snapshot().item, false, 'root-chat')).toBeNull();

    const back = coordinator.observe(browser('chat'), controller.snapshot().item, false, 'root-chat');
    expect(back).toEqual({ kind: 'close' });
    controller.close();
    expect(controller.snapshot()).toMatchObject({ open: false, userClosed: true });
    expect(controller.snapshot().item?.kind).toBe('inline-browser');
  });

  it('does not restore a persisted pane after the user explicitly closed it', () => { // risk: a background session update reopens the pane over the user's chat
    const coordinator = new InlineBrowserPanePlacementCoordinator();
    expect(coordinator.observe(browser('pane'), null, true, 'root-chat')).toBeNull();
  });
});
