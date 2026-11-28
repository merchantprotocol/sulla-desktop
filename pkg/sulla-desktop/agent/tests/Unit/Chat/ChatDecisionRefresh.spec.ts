// SPDX-License-Identifier: GPL-2.0-or-later
// @vitest-environment jsdom
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h, ref } from 'vue';
import type { DecisionRecord } from '@pkg/shared/decisions';

const ipc = vi.hoisted(() => ({ invoke: vi.fn(), listeners: new Set<(event: unknown, record: DecisionRecord) => void>() }));
vi.mock('@pkg/utils/ipcRenderer', () => ({
  ipcRenderer: {
    invoke: ipc.invoke,
    on: (channel: string, listener: (event: unknown, record: DecisionRecord) => void) => { if (channel === 'decisions:changed') ipc.listeners.add(listener) },
    removeListener: (_channel: string, listener: (event: unknown, record: DecisionRecord) => void) => ipc.listeners.delete(listener),
  },
}));

import { ChatDecisions } from '@pkg/pages/chat/composables/useChatDecisions';

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done });
  return { promise, resolve };
}

describe('ChatDecisions invalidation', () => {
  let wrapper: ReturnType<typeof mount> | undefined;
  afterEach(() => {
    wrapper?.unmount();
    wrapper = undefined;
    ipc.listeners.clear();
    ipc.invoke.mockReset();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('re-reads after a descendant decision changes while the list read is in flight', async() => {
    // risk: consent integrity — a new child request must not disappear from the root when its notification races a stale inbox read.
    vi.useFakeTimers();
    const firstRead = deferred<DecisionRecord[]>();
    const child: DecisionRecord = {
      id: 'new-grandchild-approval', conversationId: 'grandchild-thread', relatedConversationIds: ['grandchild-thread', 'child-thread', 'root-thread'],
      channel: 'codex-sol-worker', kind: 'approval', status: 'pending', title: 'Approve?', createdAt: 100, expiresAt: Date.now() + 60_000,
    };
    let reads = 0;
    ipc.invoke.mockImplementation((channel: string) => {
      if (channel !== 'decisions:conversation') return Promise.resolve(undefined);
      reads++;
      return reads === 1 ? firstRead.promise : Promise.resolve([child]);
    });
    let store!: ReturnType<typeof ChatDecisions.provide>;
    wrapper = mount(defineComponent({
      setup() {
        store = ChatDecisions.provide(ref<string | undefined>('root-thread'));
        return () => h('div');
      },
    }));
    await flushPromises();
    expect(reads).toBe(1);

    for (const listener of ipc.listeners) listener({}, child);
    await vi.advanceTimersByTimeAsync(150); // the invalidation fires while the original read still owns the store.
    expect(reads).toBe(1);

    firstRead.resolve([]);
    await flushPromises();
    await vi.advanceTimersByTimeAsync(150);
    await flushPromises();

    expect(reads).toBe(2);
    expect(store!.decisions.value).toEqual([child]);
  });

  it('sends one trusted settlement when two card actions race in the same view', async() => {
    // risk: consent integrity — double activation must not submit a second, conflicting approval action.
    vi.useFakeTimers();
    const settlement = deferred<{ settled: boolean }>();
    const approval: DecisionRecord = {
      id: 'root-approval', conversationId: 'root-thread', channel: 'sulla-desktop', kind: 'approval', status: 'pending',
      title: 'Run the tool?', createdAt: 100, expiresAt: Date.now() + 60_000,
    };
    ipc.invoke.mockImplementation((channel: string) => {
      if (channel === 'decisions:conversation') return Promise.resolve([approval]);
      if (channel === 'decisions:resolve') return settlement.promise;
      return Promise.resolve(undefined);
    });
    let store!: ReturnType<typeof ChatDecisions.provide>;
    wrapper = mount(defineComponent({
      setup() {
        store = ChatDecisions.provide(ref<string | undefined>('root-thread'));
        return () => h('div');
      },
    }));
    await flushPromises();

    const first = store.resolve(approval, 'approved');
    const second = store.resolve(approval, 'denied');
    await expect(second).rejects.toThrow('already being saved');
    expect(ipc.invoke.mock.calls.filter(([channel]) => channel === 'decisions:resolve')).toHaveLength(1);

    settlement.resolve({ settled: true });
    await first;
    expect(ipc.invoke.mock.calls.filter(([channel]) => channel === 'decisions:resolve')).toEqual([
      ['decisions:resolve', { id: approval.id, conversationId: approval.conversationId, action: 'approved' }],
    ]);
  });
});
