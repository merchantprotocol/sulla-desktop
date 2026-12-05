// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { DesktopConversationInboxLiveEvents } from './ConversationsDesktopDeps';

type IpcListener = (event: unknown, payload: unknown) => void;

class SyntheticIpcRenderer {
  private readonly listeners = new Map<string, Set<IpcListener>>();

  on(channel: string, listener: IpcListener): void {
    const channelListeners = this.listeners.get(channel) ?? new Set<IpcListener>();
    channelListeners.add(listener);
    this.listeners.set(channel, channelListeners);
  }

  removeListener(channel: string, listener: IpcListener): void {
    const channelListeners = this.listeners.get(channel);
    channelListeners?.delete(listener);
    if (!channelListeners?.size) this.listeners.delete(channel);
  }

  emit(channel: string, payload: unknown): void {
    for (const listener of [...(this.listeners.get(channel) ?? [])]) listener({}, payload);
  }

  listenerCount(channel: string): number { return this.listeners.get(channel)?.size ?? 0; }
}

describe('DesktopConversationInboxLiveEvents', () => {
  it('passes only typed org invalidations and removes its renderer listener', () => {
    // risk: privacy and teardown; renderer invalidations carry scope only and never outlive the inbox subscription
    const ipc = new SyntheticIpcRenderer();
    const events = new DesktopConversationInboxLiveEvents(ipc as never);
    const received: string[] = [];
    const unsubscribe = events.onOrganizationChanged(orgId => received.push(orgId));

    ipc.emit('org-conversations:changed', { orgId: 'org-synthetic', id: 'private-thread', body: 'private message' });
    ipc.emit('org-conversations:changed', { orgId: 7 });
    expect(received).toEqual(['org-synthetic']);
    expect(ipc.listenerCount('org-conversations:changed')).toBe(1);

    unsubscribe();
    expect(ipc.listenerCount('org-conversations:changed')).toBe(0);
  });
});
