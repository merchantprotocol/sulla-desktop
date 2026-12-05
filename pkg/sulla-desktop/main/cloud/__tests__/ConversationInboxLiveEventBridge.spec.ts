// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';
import { ConversationInboxLiveEventBridge } from '../ConversationInboxLiveEventBridge';

describe('ConversationInboxLiveEventBridge', () => {
  it('publishes only the organization scope for a changed conversation event', () => {
    // risk: privacy; message contents and conversation identifiers must never cross the broad invalidation channel
    const publish = vi.fn();
    const bridge = new ConversationInboxLiveEventBridge(publish);

    bridge.dispatch({
      topic: 'conversations', type: 'changed', orgId: 'org-synthetic', id: 'private-thread-id',
      body: { text: 'private message content' },
    } as never);

    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenLastCalledWith('org-synthetic');
  });

  it('fails closed for unrelated, malformed, or unscoped events', () => {
    // risk: tenant isolation; only authenticated organization-scoped conversation changes may invalidate an inbox
    const publish = vi.fn();
    const bridge = new ConversationInboxLiveEventBridge(publish);

    bridge.dispatch({ topic: 'agent-dms', type: 'changed', orgId: 'org-synthetic' });
    bridge.dispatch({ topic: 'conversations', type: 'created', orgId: 'org-synthetic' });
    bridge.dispatch({ topic: 'conversations', type: 'changed' });
    bridge.dispatch({ topic: 'conversations', type: 'changed', orgId: '   ' });
    bridge.dispatch({ topic: 'conversations', type: 'changed', orgId: ' org-synthetic ' });
    bridge.dispatch({ topic: 'conversations', type: 'changed', orgId: 'x'.repeat(257) });

    expect(publish).not.toHaveBeenCalled();
  });
});
