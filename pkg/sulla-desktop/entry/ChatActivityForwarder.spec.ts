// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it, vi } from 'vitest';

import { ChatActivityForwarder } from './ChatActivityForwarder';

describe('ChatActivityForwarder', () => {
  it('preserves browser activity when forwarding the matching chat tab summary', () => { // risk: background chat browser state is lost before it reaches the tab badge
    const send = vi.fn();
    const forwarder = new ChatActivityForwarder({ send });

    forwarder.forward('chat-tab-1', true, {
      tabId: 'chat-tab-1', state: 'working', detail: 'Sulla is working', browserActivity: 'needs_you',
    });

    expect(send).toHaveBeenCalledWith('internal-tab-view:chat-running', 'chat-tab-1', true, {
      state: 'working', detail: 'Sulla is working', browserActivity: 'needs_you',
    });
  });

  it('ignores activity for a different tab and malformed snapshots', () => {
    const send = vi.fn();
    const forwarder = new ChatActivityForwarder({ send });

    forwarder.forward('chat-tab-1', false, { tabId: 'chat-tab-2', state: 'idle', browserActivity: 'error' });
    forwarder.forward('chat-tab-1', false, { tabId: 'chat-tab-1', state: 'broken', browserActivity: 'error' });

    expect(send).not.toHaveBeenCalled();
  });
});
