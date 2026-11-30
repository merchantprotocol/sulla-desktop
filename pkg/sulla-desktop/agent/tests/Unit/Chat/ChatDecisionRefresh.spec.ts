// SPDX-License-Identifier: GPL-2.0-or-later
// @vitest-environment jsdom
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h, ref } from 'vue';
import type { DecisionRecord } from '@pkg/shared/decisions';
import { ApprovalTranscriptProjector } from '@pkg/pages/chat/services/ApprovalTranscriptProjector';
import { ChatControllerKey } from '@pkg/pages/chat/controller/useChatController';

const ipc = vi.hoisted(() => ({ invoke: vi.fn(), listeners: new Set<(event: unknown, record: DecisionRecord) => void>(), refreshListeners: new Set<(event: unknown) => void>() }));
vi.mock('@pkg/utils/ipcRenderer', () => ({
  ipcRenderer: {
    invoke: ipc.invoke,
    on: (channel: string, listener: (event: unknown, record: DecisionRecord) => void) => {
      if (channel === 'decisions:changed') ipc.listeners.add(listener);
      if (channel === 'decisions:refresh') ipc.refreshListeners.add(listener as (event: unknown) => void);
    },
    removeListener: (channel: string, listener: (event: unknown, record: DecisionRecord) => void) => {
      if (channel === 'decisions:changed') ipc.listeners.delete(listener);
      if (channel === 'decisions:refresh') ipc.refreshListeners.delete(listener as (event: unknown) => void);
    },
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
    ipc.refreshListeners.clear();
    ipc.invoke.mockReset();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('clears settled decisions that roll out of the first history page after host reload, then lights only a new question', async() => {
    // risk: status accuracy — answered questions or finalized approvals must not leave a tab marked Needs you after reload.
    const expiresAt = Date.now() + 60_000;
    const question = (id: string): DecisionRecord => ({
      id, conversationId: 'root-thread', channel: 'sulla', kind: 'question', status: 'pending', attention: 'active',
      title: 'Choose a direction', createdAt: 100, expiresAt, questions: [{ question: 'Which?', options: [{ label: 'A' }] }],
    });
    const approval: DecisionRecord = {
      id: 'root-approval', conversationId: 'root-thread', channel: 'sulla', kind: 'approval', status: 'pending',
      title: 'Approve this action', createdAt: 101, expiresAt,
    };
    const humanQuestion = question('human-question');
    const agentQuestion = question('agent-question');
    let durableRecords: DecisionRecord[] = [humanQuestion, agentQuestion, approval];
    ipc.invoke.mockImplementation((channel: string) => channel === 'decisions:conversation' ? Promise.resolve(durableRecords) : Promise.resolve(undefined));
    let store!: ReturnType<typeof ChatDecisions.provide>;
    const mountStore = () => mount(defineComponent({
      setup() { store = ChatDecisions.provide(ref<string | undefined>('root-thread')); return () => h('div') },
    }));

    wrapper = mountStore();
    await flushPromises();
    expect(store.openCount.value).toBe(3);

    // Once settled, older decisions can fall beyond the backend's 100-record
    // past-page limit; the authoritative first page then omits them entirely.
    durableRecords = Array.from({ length: 100 }, (_, index) => ({
      id: `newer-history-${index}`, conversationId: 'root-thread', channel: 'sulla', kind: 'approval', status: 'approved',
      title: 'A newer completed action', createdAt: 1_000 + index, expiresAt,
    } as DecisionRecord));
    // A fresh shell asks the isolated store to re-read durable state. A merge-only refresh wrongly retains the old open records.
    for (const listener of ipc.refreshListeners) listener({});
    await flushPromises();
    expect(store.openCount.value).toBe(0);

    wrapper.unmount();
    wrapper = mountStore();
    await flushPromises();
    expect(store.openCount.value).toBe(0);

    const nextQuestion = question('new-question');
    for (const listener of ipc.listeners) listener({}, nextQuestion);
    expect(store.openCount.value).toBe(1);
  });

  it('derives tab attention from decision events for human answers, agent answers, and finalized approvals', async() => {
    // risk: status accuracy — each settlement source must clear its own attention marker immediately.
    const expiresAt = Date.now() + 60_000;
    const question = (id: string): DecisionRecord => ({
      id, conversationId: 'root-thread', channel: 'sulla', kind: 'question', status: 'pending', attention: 'active',
      title: 'Choose a direction', createdAt: 100, expiresAt, questions: [{ question: 'Which?', options: [{ label: 'A' }] }],
    });
    const humanQuestion = question('human-question');
    const agentQuestion = question('agent-question');
    const approval: DecisionRecord = {
      id: 'root-approval', conversationId: 'root-thread', channel: 'sulla', kind: 'approval', status: 'pending',
      title: 'Approve this action', createdAt: 101, expiresAt,
    };
    let durableRecords: DecisionRecord[] = [humanQuestion, agentQuestion, approval];
    ipc.invoke.mockImplementation((channel: string) => channel === 'decisions:conversation'
      ? Promise.resolve(durableRecords) : Promise.resolve({ settled: true }));
    let store!: ReturnType<typeof ChatDecisions.provide>;
    wrapper = mount(defineComponent({
      setup() { store = ChatDecisions.provide(ref<string | undefined>('root-thread')); return () => h('div') },
    }));
    await flushPromises();
    expect(store.openCount.value).toBe(3);

    const humanAnswered = { ...humanQuestion, status: 'answered', attention: 'answered', answeredBy: { kind: 'human' } } as DecisionRecord;
    durableRecords = durableRecords.map(record => record.id === humanAnswered.id ? humanAnswered : record);
    for (const listener of ipc.listeners) listener({}, humanAnswered);
    expect(store.openCount.value).toBe(2);

    const agentAnswered = { ...agentQuestion, status: 'answered', attention: 'answered', answeredBy: { kind: 'agent', threadId: 'root-thread', agentId: 'product-owner' } } as DecisionRecord;
    durableRecords = durableRecords.map(record => record.id === agentAnswered.id ? agentAnswered : record);
    for (const listener of ipc.listeners) listener({}, agentAnswered);
    expect(store.openCount.value).toBe(1);

    const finalized = { ...approval, status: 'approved' } as DecisionRecord;
    durableRecords = durableRecords.map(record => record.id === finalized.id ? finalized : record);
    for (const listener of ipc.listeners) listener({}, finalized);
    expect(store.openCount.value).toBe(0);
  });

  it('re-reads after a descendant decision changes while the list read is in flight', async() => {
    // risk: consent integrity — a new child request must not disappear from the root when its notification races a stale inbox read.
    vi.useFakeTimers();
    const firstRead = deferred<DecisionRecord[]>();
    const child: DecisionRecord = {
      id: 'new-grandchild-approval', conversationId: 'grandchild-thread', relatedConversationIds: ['grandchild-thread', 'child-thread', 'root-thread'],
      channel: 'codex-sol-worker', kind: 'approval', status: 'pending', title: 'Approve the new migration?', createdAt: 100, expiresAt: Date.now() + 60_000,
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
    }), { global: { provide: {
      [ChatControllerKey as symbol]: { thread: ref({ id: 'root-ui-thread' }), messages: ref([]) } as any,
      'chat:activity-context': { backendThreadId: ref('root-thread') },
    } } });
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

  it('lets the chat submit an unanswered expired question through the late-answer route', async() => {
    // risk: answerability — the submit guard must not block a question the main process can queue as a late answer.
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const expiredQuestion: DecisionRecord = {
      id: 'expired-chat-question', conversationId: 'root-thread', channel: 'sulla', kind: 'question', status: 'expired',
      attention: 'active', title: 'Pick a path?', createdAt: 1, expiresAt: 9_999,
      questions: [{ question: 'Pick a path?', options: [{ label: 'A' }] }],
    };
    ipc.invoke.mockImplementation((channel: string) => {
      if (channel === 'decisions:conversation') return Promise.resolve([expiredQuestion]);
      if (channel === 'decisions:resolve') return Promise.resolve({ settled: true, late: true });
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

    await expect(store.resolve(expiredQuestion, 'answered', [{ question: 'Pick a path?', selected: ['A'] }])).resolves.toBeUndefined();
    expect(ipc.invoke).toHaveBeenCalledWith('decisions:resolve', {
      id: expiredQuestion.id, conversationId: expiredQuestion.conversationId, action: 'answered',
      answers: [{ question: 'Pick a path?', selected: ['A'] }],
      entryPoint: { kind: 'chat-card', chatConversationId: 'root-thread' },
    });
  });

  it('eagerly merges bounded descendant history into the root transcript once and preserves ordering and deduplication', async() => {
    vi.useFakeTimers();
    const history = Array.from({ length: 125 }, (_, index) => ({
      id: `settled-child-${index}`, conversationId: `child-${index % 4}`, relatedConversationIds: [`child-${index % 4}`, 'root-thread'],
      channel: 'worker', kind: 'approval', status: 'approved', title: `Approval ${index}`, createdAt: index + 1, expiresAt: 10_000,
    } as DecisionRecord));
    ipc.invoke.mockImplementation((channel: string) => {
      if (channel === 'decisions:conversation') return Promise.resolve([]);
      if (channel === 'decisions:transcript-history') return Promise.resolve([...history.slice().reverse(), history[0]]);
      return Promise.resolve(undefined);
    });
    let store!: ReturnType<typeof ChatDecisions.provide>;
    wrapper = mount(defineComponent({
      setup() {
        store = ChatDecisions.provide(ref<string | undefined>('root-thread'), undefined, ref(true));
        return () => h('div');
      },
    }));
    await flushPromises();

    expect(ipc.invoke.mock.calls.filter(([channel]) => channel === 'decisions:transcript-history')).toEqual([
      ['decisions:transcript-history', 'root-thread'],
    ]);
    expect(store.decisions.value).toHaveLength(125);
    const cards = new ApprovalTranscriptProjector().project([], store.decisions.value, 'root-thread', true);
    expect(cards).toHaveLength(125);
    expect(cards[0]).toMatchObject({ approvalId: 'settled-child-0', createdAt: 1 });
    expect(cards.at(-1)).toMatchObject({ approvalId: 'settled-child-124', createdAt: 125 });

    await store.refresh();
    await flushPromises();
    expect(ipc.invoke.mock.calls.filter(([channel]) => channel === 'decisions:transcript-history')).toHaveLength(1);
  });

  it('keeps root-owned pagination reachable when the bounded descendant history is older', async() => {
    // risk: data accuracy — loading descendant history must not advance the separate inbox cursor past root-owned outcomes.
    vi.useFakeTimers();
    const firstPage = Array.from({ length: 100 }, (_, index) => {
      const createdAt = 2_000 - index;
      return { id: `first-page-${createdAt}`, conversationId: 'child-thread', relatedConversationIds: ['child-thread', 'root-thread'],
        channel: 'worker', kind: 'approval', status: 'approved', title: `Recent ${createdAt}`, createdAt, expiresAt: 10_000 } as DecisionRecord;
    });
    const history = Array.from({ length: 1_000 }, (_, index) => {
      const createdAt = 1_000 - index;
      return { id: `history-${createdAt}`, conversationId: 'child-thread', relatedConversationIds: ['child-thread', 'root-thread'],
        channel: 'worker', kind: 'approval', status: 'approved', title: `Old ${createdAt}`, createdAt, expiresAt: 10_000 } as DecisionRecord;
    });
    const rootPast = { id: 'root-past', conversationId: 'root-thread', channel: 'sulla-desktop', kind: 'question', status: 'answered',
      attention: 'answered', title: 'Root-owned outcome', createdAt: 1_500, expiresAt: 10_000 } as DecisionRecord;
    const pageCursors: unknown[] = [];
    ipc.invoke.mockImplementation((channel: string, _owner: string, before?: { at: number; id: string }) => {
      if (channel === 'decisions:conversation') {
        pageCursors.push(before);
        return Promise.resolve(before?.at === 1_901 ? [rootPast] : firstPage);
      }
      if (channel === 'decisions:transcript-history') return Promise.resolve(history);
      return Promise.resolve(undefined);
    });
    let store!: ReturnType<typeof ChatDecisions.provide>;
    wrapper = mount(defineComponent({
      setup() {
        store = ChatDecisions.provide(ref<string | undefined>('root-thread'), undefined, ref(true));
        return () => h('div');
      },
    }));
    await flushPromises();

    await store.loadMore();
    await flushPromises();

    expect(pageCursors).toEqual([undefined, { at: 1_901, id: 'first-page-1901' }]);
    expect(store.decisions.value).toContainEqual(rootPast);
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
      ['decisions:resolve', { id: approval.id, conversationId: approval.conversationId, action: 'approved', entryPoint: { kind: 'chat-card', chatConversationId: 'root-thread' } }],
    ]);
  });

  it('never inserts the previous chat\'s decision after the owner switches while its save is pending', async() => {
    // risk: tenant isolation — an answer saved for chat A must not appear in chat B's store after a mid-save switch.
    const settlement = deferred<{ settled: boolean; late?: boolean }>();
    const expired: DecisionRecord = {
      id: 'chat-a-question', conversationId: 'chat-a', channel: 'sulla-desktop', kind: 'question', status: 'expired', attention: 'active',
      title: 'Choose an environment', createdAt: 10, expiresAt: 1, questions: [{ question: 'Which environment?', options: [{ label: 'Staging' }, { label: 'Production' }] }],
    };
    const owned: Record<string, DecisionRecord[]> = { 'chat-a': [expired], 'chat-b': [] };
    ipc.invoke.mockImplementation((channel: string, input: unknown) => {
      if (channel === 'decisions:conversation') return Promise.resolve(structuredClone(owned[input as string] ?? []));
      if (channel === 'decisions:resolve') return settlement.promise;
      return Promise.resolve(undefined);
    });
    const owner = ref<string | undefined>('chat-a');
    let store!: ReturnType<typeof ChatDecisions.provide>;
    wrapper = mount(defineComponent({ setup() { store = ChatDecisions.provide(owner); return () => h('div') } }));
    await flushPromises();
    expect(store.decisions.value.map(record => record.id)).toEqual([expired.id]);

    const saving = store.resolve(store.decisions.value[0], 'answered', [{ question: 'Which environment?', selected: ['Staging'] }]);
    await Promise.resolve();
    expect(ipc.invoke.mock.calls.filter(([channel]) => channel === 'decisions:resolve')).toHaveLength(1);
    owner.value = 'chat-b';
    await flushPromises();
    expect(store.decisions.value).toEqual([]);

    // The IPC promise for chat A settles only after chat B is showing.
    settlement.resolve({ settled: true, late: true });
    await saving;
    await flushPromises();

    expect(store.decisions.value).toEqual([]);
    expect(store.openCount.value).toBe(0);
    expect(store.actionError(expired.id)).toBeUndefined();
    expect(ipc.invoke.mock.calls.filter(([channel, input]) => channel === 'decisions:conversation' && input === 'chat-a')).toHaveLength(1);
  });

  it('pages history with the server active split, keeping an old expired attention-active question out of the cursor', async() => {
    // risk: data accuracy — the server returns retained questions unpaginated; counting one as past moves the cursor and hasMore off the server's split.
    vi.useFakeTimers();
    vi.setSystemTime(10_000_000);
    const oldQuestion = { id: 'weeks-old-question', conversationId: 'root-thread', channel: 'sulla', kind: 'question', status: 'expired',
      attention: 'active', title: 'Old open question', createdAt: 1, expiresAt: 2 } as DecisionRecord;
    const past = (count: number) => Array.from({ length: count }, (_, index) => ({
      id: `past-${1_000 + index}`, conversationId: 'root-thread', channel: 'sulla', kind: 'approval', status: 'approved',
      title: `Past ${index}`, createdAt: 1_000 + index, expiresAt: 5_000,
    }) as DecisionRecord);
    let page: DecisionRecord[] = [oldQuestion, ...past(100)];
    const cursors: unknown[] = [];
    ipc.invoke.mockImplementation((channel: string, _owner: string, before?: unknown) => {
      if (channel === 'decisions:conversation') { cursors.push(before); return Promise.resolve(page) }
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
    expect(store.hasMore.value).toBe(true);
    page = [];
    await store.loadMore();
    expect(cursors[1]).toEqual({ at: 1_000, id: 'past-1000' });

    // 99 past rows plus the retained question is a short page: no more history exists on the server.
    page = [oldQuestion, ...past(99)];
    await store.refresh();
    await flushPromises();
    expect(store.hasMore.value).toBe(false);
  });

  it('dismisses an expired question that still accepts a late answer, and refuses to defer it', async() => {
    // risk: answerability — the late-answer card tells the human to dismiss it; deferring an expired request is refused by the main process.
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const expiredQuestion: DecisionRecord = {
      id: 'expired-dismissable', conversationId: 'root-thread', channel: 'sulla', kind: 'question', status: 'expired',
      attention: 'active', title: 'Pick a path?', createdAt: 1, expiresAt: 9_999,
      questions: [{ question: 'Pick a path?', options: [{ label: 'A' }] }],
    };
    ipc.invoke.mockImplementation((channel: string) => {
      if (channel === 'decisions:conversation') return Promise.resolve([expiredQuestion]);
      if (channel === 'decisions:dismiss') return Promise.resolve({ settled: true });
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

    await expect(store.resolve(expiredQuestion, 'deferred')).rejects.toThrow('no longer available');
    expect(ipc.invoke.mock.calls.some(([channel]) => channel === 'decisions:resolve')).toBe(false);

    await expect(store.dismiss(expiredQuestion)).resolves.toBeUndefined();
    expect(ipc.invoke).toHaveBeenCalledWith('decisions:dismiss', expiredQuestion.id, expiredQuestion.conversationId);
  });
});
