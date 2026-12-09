// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it, vi } from 'vitest';

import type { InlineBrowserSessionSnapshot } from '@pkg/shared/inlineBrowser';
import { WindowTabStripState } from '@pkg/composables/WindowTabStripState';
import { InlineBrowserActivityMapper } from './InlineBrowserActivityMapper';

const session = (status: InlineBrowserSessionSnapshot['status']): InlineBrowserSessionSnapshot => ({
  sessionId: status, rootThreadId: 'background-chat', executionThreadId: 'background-chat', agentId: 'agent',
  url: 'https://example.test/', title: 'Example', lastAction: 'Page action', lastActionAt: 20,
  status, placement: 'chat', createdAt: 1,
});

describe('InlineBrowserActivityMapper', () => {
  it('maps browser states to the steel, amber, and red background-tab dot states', () => { // risk: browser work or challenge state is missing or shown with the wrong urgency color
    const mapper = new InlineBrowserActivityMapper();
    expect(mapper.activity([session('loading')])).toBe('working'); // steel
    expect(mapper.activity([session('acting')])).toBe('working'); // steel
    expect(mapper.activity([session('needs_you')])).toBe('needs_you'); // amber
    expect(mapper.activity([session('error')])).toBe('error'); // red
    expect(mapper.activity([session('idle'), session('human_control'), session('closed')])).toBeUndefined();
  });

  it('updates a background chat snapshot without changing chat activity or dispatching route activation', () => { // risk: a passive browser update switches the active tab or hides the dot under unchanged chat activity
    const events = new EventTarget();
    const activateRoute = vi.fn();
    events.addEventListener('sulla:navigate-tab', activateRoute);
    const ipc = { on: vi.fn(), removeListener: vi.fn() };
    const strip = new WindowTabStripState(events, ipc as any);
    strip.connect();

    strip.setSnapshot('background-chat-tab', { state: 'idle', detail: 'nothing running or scheduled', browserActivity: 'working' });
    expect(strip.readActivity('background-chat-tab')).toMatchObject({
      working: false, snapshot: { state: 'idle', browserActivity: 'working' }, browserActivity: 'working',
    });
    strip.setSnapshot('background-chat-tab', { state: 'idle', detail: 'nothing running or scheduled', browserActivity: 'needs_you' });
    expect(strip.readActivity('background-chat-tab').browserActivity).toBe('needs_you');
    expect(activateRoute).not.toHaveBeenCalled();
    expect(ipc.on).toHaveBeenCalled();
    strip.dispose();
  });
});
