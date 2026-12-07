// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import { BrowserTabViewCreation } from './BrowserTabViewCreation';

describe('BrowserTabViewCreation', () => {
  it('coalesces concurrent creation and navigates to the latest URL after attachment', async() => {
    let releaseCreate: () => void = () => undefined;
    let signalCreateStarted: () => void = () => undefined;
    const createGate = new Promise<void>(resolve => { releaseCreate = resolve; });
    const createStarted = new Promise<void>(resolve => { signalCreateStarted = resolve; });
    const bounds = { x: 10, y: 20, width: 640, height: 480 };
    const invoke = vi.fn(async(channel: string, ..._args: unknown[]) => {
      if (channel === 'browser-tab-view:create') {
        signalCreateStarted();
        await createGate;
      }
    });
    const onCreated = vi.fn();
    const onError = vi.fn();
    const creation = new BrowserTabViewCreation({
      tabId: 'tab-1',
      generation: 'generation-1',
      invoke,
      nextTick: async() => undefined,
      getBounds: () => bounds,
      onContainerReady: vi.fn(),
      onCreated,
      onError,
    });

    const firstCreation = creation.ensure('https://first.example/') as Promise<void>;
    await createStarted;
    const latestCreation = creation.ensure('https://latest.example/');

    expect(latestCreation).toBe(firstCreation);
    releaseCreate();
    await firstCreation;

    expect(invoke.mock.calls).toEqual([
      ['browser-tab-view:create', 'tab-1', 'https://first.example/', bounds, 'generation-1'],
      ['browser-tab-view:set-bounds', 'tab-1', bounds],
      ['browser-tab-view:navigate', 'tab-1', 'https://latest.example/'],
    ]);
    expect(onCreated).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
  });
});
