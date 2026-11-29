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

  it('refreshes registration and listener scope on org invalidations and local server creation', () => { // risk: permissions and delivery; new org/server membership must be reflected before catch-up
    const bridge = new ConversationServersLiveEventBridge(vi.fn());
    const changed = vi.fn();
    bridge.onServersChanged(changed);

    bridge.dispatch({ type: 'changed', topic: 'conversations', orgId: 'org-1' });
    bridge.dispatch({ type: 'changed', topic: 'files', orgId: 'org-2' });
    bridge.notifyServersChanged();

    expect(changed).toHaveBeenCalledTimes(2);
  });
});
