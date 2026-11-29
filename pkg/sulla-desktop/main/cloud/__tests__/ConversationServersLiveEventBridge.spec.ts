// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';
import { ConversationServersLiveEventBridge } from '../ConversationServersLiveEventBridge';

describe('ConversationServersLiveEventBridge', () => {
  it('preserves renderer refreshes and forwards only changed conversation channel ids', () => { // risk: missed remote A2A wake or regression to existing window refreshes
    const publish = vi.fn();
    const changed = vi.fn();
    const bridge = new ConversationServersLiveEventBridge(publish);
    const unsubscribe = bridge.onChannelChanged(changed);

    bridge.dispatch({ type: 'changed', topic: 'conversations', id: 'channel-1' });
    bridge.dispatch({ type: 'event', topic: 'conversations', id: 'channel-2' });
    bridge.dispatch({ type: 'changed', topic: 'files', id: 'files-1' });

    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledWith('channel-1');
    expect(changed).toHaveBeenCalledTimes(1);
    expect(changed).toHaveBeenCalledWith('channel-1');

    unsubscribe();
    bridge.dispatch({ type: 'changed', topic: 'conversations', id: 'channel-3' });
    expect(publish).toHaveBeenCalledTimes(2);
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('refreshes registration scope on membership invalidations and local server creation', async() => { // risk: permissions and delivery; new org/server membership must be reflected before catch-up
    const bridge = new ConversationServersLiveEventBridge(vi.fn());
    const changed = vi.fn();
    bridge.onServersChanged(changed);

    bridge.dispatch({ type: 'changed', topic: 'conversations', id: 'channel-1', orgId: 'org-1' });
    bridge.dispatch({ type: 'changed', topic: 'files', orgId: 'org-2' });
    expect(changed).not.toHaveBeenCalled();

    bridge.dispatch({ type: 'changed', topic: 'conversations', orgId: 'org-1' });
    bridge.notifyServersChanged();
    await Promise.resolve();
    await Promise.resolve();

    expect(changed).toHaveBeenCalledTimes(2);
  });

  it('coalesces a burst to one in-flight and at most one pending server refresh', async() => { // risk: Cloud/Postgres request storm; ordinary traffic cannot enqueue unbounded registrar syncs
    const bridge = new ConversationServersLiveEventBridge(vi.fn());
    const releases: Array<() => void> = [];
    const changed = vi.fn(() => new Promise<void>(resolve => releases.push(resolve)));
    bridge.onServersChanged(changed);

    bridge.dispatch({ type: 'changed', topic: 'conversations', orgId: 'org-1' });
    for (let index = 0; index < 30; index++) {
      bridge.dispatch({ type: 'changed', topic: 'conversations', id: `channel-${ index }`, orgId: 'org-1' });
      bridge.dispatch({ type: 'changed', topic: 'conversations', orgId: 'org-1' });
    }

    expect(changed).toHaveBeenCalledTimes(1);
    releases[0]();
    await Promise.resolve();
    await Promise.resolve();
    expect(changed).toHaveBeenCalledTimes(2);
    releases[1]();
    await Promise.resolve();
    await Promise.resolve();
    expect(changed).toHaveBeenCalledTimes(2);
  });
});
