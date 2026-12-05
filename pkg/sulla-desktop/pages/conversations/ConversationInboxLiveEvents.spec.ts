// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { DesktopConversationInboxLiveEvents } from './ConversationsDesktopDeps';

type IpcListener = (event: unknown, payload: unknown) => void;

class SyntheticIpcRenderer {
  private readonly listeners = new Map<string, Set<IpcListener>>();
  readonly invocations: { channel: string; args: unknown[] }[] = [];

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

  invoke(channel: string, ...args: unknown[]): Promise<unknown> {
    this.invocations.push({ channel, args });
    return Promise.resolve(undefined);
  }

  emit(channel: string, payload?: unknown): void {
    for (const listener of [...(this.listeners.get(channel) ?? [])]) listener({}, payload);
  }

  listenerCount(channel: string): number { return this.listeners.get(channel)?.size ?? 0; }
}

describe('DesktopConversationInboxLiveEvents', () => {
  it('uses its active org instead of IPC payload data and revokes main delivery on unmount', () => {
    // risk: privacy and teardown; event payloads carry no IDs and renderer teardown revokes scoped delivery
    const ipc = new SyntheticIpcRenderer();
    const events = new DesktopConversationInboxLiveEvents(ipc as never);
    const received: string[] = [];
    events.setActiveOrganization('org-synthetic');
    const unsubscribe = events.onOrganizationChanged(orgId => received.push(orgId));

    ipc.emit('org-conversations:changed');
    ipc.emit('org-conversations:changed', { orgId: 'org-foreign', id: 'private-thread', body: 'private message' });
    expect(received).toEqual(['org-synthetic', 'org-synthetic']);
    expect(ipc.listenerCount('org-conversations:changed')).toBe(1);

    events.setActiveOrganization(null);
    expect(ipc.invocations).toEqual([{
      channel: 'org-conversations:inbox-live-events:unsubscribe', args: [],
    }]);
    ipc.emit('org-conversations:changed');
    expect(received).toHaveLength(2);

    unsubscribe();
    expect(ipc.listenerCount('org-conversations:changed')).toBe(0);
  });
});
