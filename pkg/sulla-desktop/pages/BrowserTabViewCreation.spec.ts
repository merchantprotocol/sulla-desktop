// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import { BrowserTabViewCreation } from './BrowserTabViewCreation';

describe('BrowserTabViewCreation provenance', () => {
  it.each([true, false])('passes the agent-controlled bit to main when creating a view (%s)', async(agentControlled) => {
    const invoke = vi.fn(async() => undefined);
    const onCreated = vi.fn();
    const creation = new BrowserTabViewCreation({
      tabId: 'suggested-tab',
      generation: 'generation-1',
      agentControlled,
      invoke,
      nextTick: async() => undefined,
      getBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }),
      onContainerReady: vi.fn(),
      onCreated,
      onError: vi.fn(),
    });

    await creation.ensure('https://example.test');

    expect(invoke).toHaveBeenNthCalledWith(1, 'browser-tab-view:create', 'suggested-tab', 'https://example.test', { x: 0, y: 0, width: 800, height: 600 }, 'generation-1', agentControlled);
    expect(onCreated).toHaveBeenCalledOnce();
  });
});
