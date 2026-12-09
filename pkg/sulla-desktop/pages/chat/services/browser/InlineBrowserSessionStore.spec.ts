// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import { InlineBrowserChannels, type InlineBrowserSessionSnapshot } from '@pkg/shared/inlineBrowser';
import type { InlineBrowserSessionIpc } from './InlineBrowserSessionStore';
import { InlineBrowserSessionStore } from './InlineBrowserSessionStore';

const snapshot = (overrides: Partial<InlineBrowserSessionSnapshot> = {}): InlineBrowserSessionSnapshot => ({
  sessionId: 'session-1', rootThreadId: 'root-1', executionThreadId: 'root-1', agentId: 'agent-1',
  url: 'https://example.com/', title: 'Example', lastAction: 'Opened example.com', lastActionAt: 10,
  status: 'acting', placement: 'chat', createdAt: 1, ...overrides,
});

describe('InlineBrowserSessionStore', () => {
  it('loads and applies broadcasts only to their root chat', async () => { // risk: tenant/thread isolation — a worker or another chat must not leak into this transcript
    let listener: ((event: unknown, value: InlineBrowserSessionSnapshot) => void) | undefined;
    const ipc = {
      invoke: vi.fn(async (channel: string, rootThreadId?: string) => channel === InlineBrowserChannels.list && rootThreadId === 'root-1'
        ? [snapshot()] : []),
      on: vi.fn((_channel: string, callback: typeof listener) => { listener = callback; }),
      removeListener: vi.fn(),
    } as unknown as InlineBrowserSessionIpc;
    const store = new InlineBrowserSessionStore(ipc);

    await store.load('root-1');
    listener?.({}, snapshot({ sessionId: 'worker-session', rootThreadId: 'root-1', executionThreadId: 'worker-1' }));
    listener?.({}, snapshot({ sessionId: 'other-chat-session', rootThreadId: 'root-2', executionThreadId: 'root-2' }));

    expect(ipc.invoke).toHaveBeenCalledWith(InlineBrowserChannels.list, 'root-1');
    expect(store.forThread('root-1').map(item => item.sessionId)).toEqual(['session-1', 'worker-session']);
    expect(store.forThread('root-2').map(item => item.sessionId)).toEqual(['other-chat-session']);
    store.dispose();
    expect(ipc.removeListener).toHaveBeenCalledWith(InlineBrowserChannels.sessionUpdated, expect.any(Function));
  });

  it('does not let a delayed list overwrite a newer session update', async () => { // risk: stale-state regression — page status and close state must remain current
    let resolveList!: (items: InlineBrowserSessionSnapshot[]) => void;
    let listener: ((event: unknown, value: InlineBrowserSessionSnapshot) => void) | undefined;
    const ipc = {
      invoke: vi.fn(() => new Promise<InlineBrowserSessionSnapshot[]>(resolve => { resolveList = resolve; })),
      on: vi.fn((_channel: string, callback: typeof listener) => { listener = callback; }),
      removeListener: vi.fn(),
    } as unknown as InlineBrowserSessionIpc;
    const store = new InlineBrowserSessionStore(ipc);

    const loading = store.load('root-1');
    listener?.({}, snapshot({ status: 'human_control', lastAction: "You're in control" }));
    resolveList([snapshot()]);
    await loading;

    expect(store.forThread('root-1')[0]?.status).toBe('human_control');
    store.dispose();
  });

  it('opens the browser in a tab through only the inline-browser channel', async () => { // risk: focus theft — the card may create a tab but cannot route or activate it
    const invoke = vi.fn(async (channel: string, ..._args: unknown[]) => ({ tabId: channel === InlineBrowserChannels.openInTab ? 'tab-1' : 'unexpected' }));
    const ipc = {
      invoke,
      on: vi.fn(), removeListener: vi.fn(),
    } as unknown as InlineBrowserSessionIpc;
    const store = new InlineBrowserSessionStore(ipc);

    await expect(store.openInTab('session-1')).resolves.toEqual({ tabId: 'tab-1' });

    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith(InlineBrowserChannels.openInTab, 'session-1');
    expect(invoke.mock.calls.some(call => String(call[0]).includes('route') || String(call[0]).includes('activate'))).toBe(false);
    store.dispose();
  });
});
