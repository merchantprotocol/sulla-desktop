// SPDX-License-Identifier: GPL-2.0-or-later
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { computed, ref } from 'vue';

import { AgentPersonaRegistry } from '@pkg/agent/database/registry/AgentPersonaRegistry';
import { createMessageDispatcher, type DispatchContext, type ProducerAwareChatMessage } from '@pkg/agent/database/models/MessageDispatcher';
import type { ProducerIdentity } from '@pkg/agent/types/ProducerIdentity';
import { ChatController } from '@pkg/pages/chat/controller/ChatController';
import type { Message } from '@pkg/pages/chat/models/Message';
import { PersonaAdapter } from '@pkg/pages/chat/services/PersonaAdapter';

const { ipcRenderer } = vi.hoisted(() => ({
  ipcRenderer: {
    invoke: vi.fn().mockResolvedValue([]),
    send: vi.fn(),
    on: vi.fn(),
    removeListener: vi.fn(),
  },
}));

vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer }));
vi.mock('@pkg/pages/agent/ChatInterface', () => ({ ChatInterface: class {} }));
vi.mock('electron', () => ({
  app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false },
  safeStorage: {},
  ipcRenderer,
  default: { app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false }, safeStorage: {}, ipcRenderer },
}));

const CHANNEL_ID = 'producer-fixture-agent';
const THREAD_ID = 'producer-fixture-thread';

class FakeChatInterface {
  readonly messages = ref<ProducerAwareChatMessage[]>([]);
  readonly messagesRevision = ref(0);
  readonly graphRunning = ref(true);
  readonly threadId = ref(THREAD_ID);
  async requestResumeSnapshot() { return []; }
  readonly hasMessages = computed(() => this.messages.value.length > 0);
  readonly showContinueButton = ref(false);
  readonly query = ref('');
  readonly totalTokensUsed = ref(0);
  readonly totalPromptTokens = ref(0);
  readonly totalCompletionTokens = ref(0);
  readonly totalInputCost = ref(0);
  readonly totalOutputCost = ref(0);
  readonly totalCost = ref(0);
  readonly responseCount = ref(0);
  readonly averageResponseTime = ref(0);
  readonly tokensPerSecond = ref(0);

  onHumanSendReceipt(): () => void { return () => {} }
  onSpeakDispatch(): () => void { return () => {} }
  dispose(): void {}
  stop(): void {}
  continueRun(): void {}
  cancelHumanSends(): void {}
  newChat(): void {}
  send(): void {}
  injectMessage(): void {}
}

/** Runs real dispatcher events through the production adapter and controller; only the transport is in-memory. */
class RendererProducerFixture {
  readonly dispatcher = createMessageDispatcher();
  readonly controller: ChatController;
  readonly chat = new FakeChatInterface();
  readonly context: DispatchContext = {
    messages: this.chat.messages.value,
    graphRunning: this.chat.graphRunning,
    waitingForUser: ref(false),
    stopReason: ref<string | null>(null),
    currentActivity: ref(''),
    registry: new AgentPersonaRegistry(),
    toolRunIdToMessageId: new Map(),
    speakListeners: [],
    setThreadId: () => {},
    getThreadId: () => THREAD_ID,
    handleTokenInfo: () => {},
    removeAsset: () => {},
  };
  readonly adapter: PersonaAdapter;
  private nextEventId = 0;

  constructor(hydrateFrom?: ReturnType<ChatController['serialize']>) {
    this.controller = new ChatController((hydrateFrom ? { hydrateFrom } : { threadId: 'local-producer-fixture' }) as any);
    this.adapter = new PersonaAdapter(this.controller, {}, this.chat as any);
  }

  dispatch(type: string, data: Record<string, unknown>): void {
    this.dispatcher.dispatch(this.context, CHANNEL_ID, THREAD_ID, {
      type,
      id: `producer-event-${ ++this.nextEventId }`,
      timestamp: 1_800_000_000_000 + this.nextEventId,
      data: { thread_id: THREAD_ID, ...data },
    });
    this.chat.messagesRevision.value++;
    (this.adapter as any).syncMessages();
  }

  activeReplies(): Array<Extract<Message, { kind: 'sulla' | 'streaming' }>> {
    return this.controller.messages.value.filter((message): message is Extract<Message, { kind: 'sulla' | 'streaming' }> =>
      message.kind === 'sulla' || message.kind === 'streaming');
  }

  dispose(): void {
    this.adapter.dispose();
    this.controller.dispose();
  }
}

let fixture: RendererProducerFixture | undefined;

function producer(replyId: string, attempt: number, streamId: string, segment = 0, runId = 'run-fixture-1'): ProducerIdentity {
  return { producerKind: 'assistant_reply', runId, replyId, attempt, streamId, segment };
}

function makeFixture(hydrateFrom?: ReturnType<ChatController['serialize']>): RendererProducerFixture {
  fixture = new RendererProducerFixture(hydrateFrom);
  return fixture;
}

beforeEach(() => {
  vi.stubGlobal('window', {
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(() => true),
  });
  vi.stubGlobal('CustomEvent', class {
    constructor(readonly type: string, readonly init?: { detail?: unknown }) {}
  });
});

afterEach(() => {
  fixture?.dispose();
  fixture = undefined;
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('renderer producer identity reconciliation', () => {
  it('replaces restored logical segments in place and preserves unmatched superseded audit rows after serialize/hydrate', () => {
    // risk: data integrity — retry output must replace the same logical segment and survive reload.
    const failedAttempt = makeFixture();
    const failedSegment = producer('reply-1', 1, 'stream-1', 0);
    const failedSecondSegment = { ...failedSegment, segment: 1 };
    const retry = producer('reply-1', 2, 'stream-2', 0, 'run-fixture-2');

    failedAttempt.dispatch('assistant_message', { kind: 'streaming', content: 'Partial before retry.', producer: failedSegment });
    failedAttempt.dispatch('assistant_message', { kind: 'streaming', content: 'More partial output.', producer: failedSecondSegment });
    failedAttempt.dispatch('reply_attempt_superseded', {
      type: 'reply_attempt_superseded', replyId: failedSegment.replyId, producerId: failedSegment, supersededBy: retry,
    });
    expect(failedAttempt.activeReplies()).toHaveLength(0);
    const savedAfterFailure = JSON.parse(JSON.stringify(failedAttempt.controller.serialize()));
    const restoredPartial = savedAfterFailure.thread.messages.find((message: Message) => message.producer?.segment === 0);
    restoredPartial.id = 'restored-partial-row';
    savedAfterFailure.thread.messages.push({ ...restoredPartial, id: 'restored-duplicate-partial-row', text: 'Older cached copy.' });
    failedAttempt.dispose();
    fixture = undefined;

    // This is a new real adapter/controller over the serialized state. The backend side starts empty,
    // so the update must find the restored row by replyId+segment rather than by attempt-specific ID.
    const chat = makeFixture(savedAfterFailure);
    chat.dispatch('assistant_message', { kind: 'streaming', content: 'The retry answer.', producer: retry });
    chat.dispatch('assistant_message', { kind: 'streaming_complete', content: '', replyDisposition: 'final', producer: retry });

    expect(chat.activeReplies()).toHaveLength(1);
    expect(chat.activeReplies()[0]).toMatchObject({ kind: 'sulla', text: 'The retry answer.', producer: retry });
    const auditRows = chat.controller.thread.value.messages.filter(message => message.producer?.replyId === 'reply-1');
    expect(auditRows).toHaveLength(3);
    expect(auditRows.find(message => message.producer?.attempt === 2 && message.producer.segment === 0))
      .toMatchObject({ producer: retry, superseded: false, supersededBy: undefined });
    expect(auditRows.find(message => message.producer?.attempt === 1 && message.producer.segment === 0))
      .toMatchObject({ producer: failedSegment, superseded: true, supersededBy: retry });
    expect(auditRows.find(message => message.producer?.attempt === 1 && message.producer.segment === 1))
      .toMatchObject({ producer: failedSecondSegment, superseded: true, supersededBy: retry });
    expect(chat.controller.thread.value.messages.findIndex(message => message.producer?.attempt === 2))
      .toBe(chat.controller.thread.value.messages.findIndex(message => message.producer?.attempt === 1 && message.producer.segment === 0) + 1);

    const restoredState = JSON.parse(JSON.stringify(chat.controller.serialize()));
    const restored = new ChatController({ hydrateFrom: restoredState });
    try {
      expect(restored.thread.value.messages).toHaveLength(3);
      expect(restored.messages.value).toHaveLength(1);
      expect(restored.messages.value[0]).toMatchObject({ text: 'The retry answer.', producer: retry });
      expect(restored.thread.value.messages.filter(message => message.producer?.attempt === 1))
        .toEqual(expect.arrayContaining([
          expect.objectContaining({ superseded: true, supersededBy: retry, producer: failedSegment }),
          expect.objectContaining({ superseded: true, supersededBy: retry, producer: failedSecondSegment }),
        ]));
    } finally {
      restored.dispose();
    }
  });

  it('keeps a standalone retry final as the only active row for its logical reply', () => {
    // risk: duplicate visible replies — a no-stream retry must not leave the failed attempt active beside its standalone final.
    const original = makeFixture();
    const failed = producer('reply-2', 1, 'stream-2a');
    const retry = producer('reply-2', 2, 'stream-2b', 0, 'run-fixture-2');

    original.dispatch('assistant_message', { kind: 'streaming', content: 'Partial attempt.', producer: failed });
    const restoredState = JSON.parse(JSON.stringify(original.controller.serialize()));
    original.dispose();
    fixture = undefined;

    const chat = makeFixture(restoredState);
    chat.dispatch('reply_attempt_superseded', { replyId: failed.replyId, producerId: failed, supersededBy: retry });
    chat.dispatch('assistant_message', {
      kind: 'text', standaloneReply: true, content: 'Recovered without streaming.', producer: retry,
    });
    chat.dispatch('assistant_message', { kind: 'streaming', content: 'Late retired output.', producer: failed });

    expect(chat.activeReplies()).toHaveLength(1);
    expect(chat.activeReplies()[0]).toMatchObject({ kind: 'sulla', text: 'Recovered without streaming.', producer: retry });
    expect(chat.controller.thread.value.messages).toHaveLength(2);
    expect(chat.controller.thread.value.messages.find(message => message.producer?.attempt === 1))
      .toMatchObject({ superseded: true, supersededBy: retry, producer: failed });
    expect(chat.controller.thread.value.messages.find(message => message.producer?.attempt === 2))
      .toMatchObject({ superseded: false, supersededBy: undefined, producer: retry, text: 'Recovered without streaming.' });
    expect(chat.controller.thread.value.messages[1]?.producer).toEqual(retry);
  });

  it('retains the last partial as an active interim row when no attempt is superseded', () => {
    // risk: data loss — a failed final attempt without a retry still leaves its partial response available.
    const chat = makeFixture();
    const lastAttempt = producer('reply-3', 2, 'stream-3');

    chat.dispatch('assistant_message', { kind: 'streaming', content: 'Useful partial output.', producer: lastAttempt });
    chat.dispatch('assistant_message', { kind: 'streaming_complete', content: '', replyDisposition: 'interim', producer: lastAttempt });

    expect(chat.activeReplies()).toHaveLength(1);
    expect(chat.activeReplies()[0]).toMatchObject({ kind: 'sulla', text: 'Useful partial output.', replyDisposition: 'interim', producer: lastAttempt });
    expect(chat.activeReplies()[0]?.superseded).not.toBe(true);
  });

  it('keeps identical text visible when producer reply IDs differ', () => {
    // risk: reply loss — identity, not content equality, defines whether two assistant replies are distinct.
    const chat = makeFixture();
    const left = producer('reply-left', 1, 'stream-left');
    const right = producer('reply-right', 1, 'stream-right');

    chat.dispatch('assistant_message', { kind: 'streaming', content: 'Same visible text.', producer: left });
    chat.dispatch('assistant_message', { kind: 'text', content: 'Same visible text.', producer: right });

    expect(chat.activeReplies()).toHaveLength(2);
    expect(chat.activeReplies().map(message => message.producer?.replyId)).toEqual(['reply-left', 'reply-right']);
    expect(chat.activeReplies().map(message => message.text)).toEqual(['Same visible text.', 'Same visible text.']);
  });

  it('keeps legacy stream-to-final reconciliation unchanged without producer identity', () => {
    // risk: compatibility — events from older producers retain their existing stream/final reconciliation behavior.
    const chat = makeFixture();

    chat.dispatch('assistant_message', { kind: 'streaming', content: 'Legacy response.', replyStreamId: 'legacy-stream', replySegment: 0 });
    chat.dispatch('assistant_message', { kind: 'streaming_complete', content: '', replyStreamId: 'legacy-stream', replySegment: 0 });
    chat.dispatch('assistant_message', { kind: 'text', content: 'Legacy response.' });

    expect(chat.activeReplies()).toHaveLength(1);
    expect(chat.activeReplies()[0]).toMatchObject({ kind: 'sulla', text: 'Legacy response.' });
    expect(chat.activeReplies()[0]?.producer).toBeUndefined();
    expect(chat.controller.thread.value.messages).toHaveLength(1);
  });

  it('reconciles a live final into a restored duplicate partial by logical reply identity', () => {
    // risk: duplicate visible replies — a recovered partial and live final must remain one logical row.
    const original = makeFixture();
    const identity = producer('reply-restored', 1, 'stream-restored');
    original.dispatch('assistant_message', { kind: 'streaming', content: 'Cached partial.', producer: identity });
    const restoredState = JSON.parse(JSON.stringify(original.controller.serialize()));
    const partial = restoredState.thread.messages[0];
    partial.id = 'restored-partial-copy-a';
    restoredState.thread.messages.push({ ...partial, id: 'restored-partial-copy-b', text: 'Another cached copy.' });
    original.dispose();
    fixture = undefined;

    const chat = makeFixture(restoredState);
    chat.dispatch('assistant_message', {
      kind: 'text', standaloneReply: true, content: 'Live final after restore.', producer: identity,
    });

    expect(chat.activeReplies()).toHaveLength(1);
    expect(chat.activeReplies()[0]).toMatchObject({ kind: 'sulla', text: 'Live final after restore.', producer: identity });
    expect(chat.controller.thread.value.messages).toHaveLength(1);
  });
});
