// @vitest-environment jsdom
// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { computed, ref } from 'vue';
import type { A2aInboundEnvelope } from '@pkg/shared/conversationServerA2a';
import { AgentPersonaRegistry, type ChatMessage as BackendChatMessage } from '@pkg/agent/database/registry/AgentPersonaRegistry';
import { createMessageDispatcher, type DispatchContext } from '@pkg/agent/database/models/MessageDispatcher';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';
import { PersonaAdapter } from './PersonaAdapter';
import { ChatController } from '../controller/ChatController';
import A2aMessage from '../components/channel/A2aMessage.vue';
import type { Message } from '../models/Message';
import { asMessageId, newAttachmentId, newMessageId } from '../types/chat';

// Electron's npm entry throws "failed to install correctly" outside Electron; PersonaAdapter's import chain reaches it.
vi.mock('electron', () => {
  const ipcRenderer = { invoke: vi.fn().mockResolvedValue([]), send: vi.fn(), on: vi.fn(), removeListener: vi.fn() };
  return { ipcRenderer, default: { ipcRenderer } };
});

function backendReply(id: string, content: string, timestamp: number, metadata: Record<string, unknown> = {}): BackendChatMessage {
  return { id, channelId: 'heartbeat-channel', role: 'assistant', kind: 'text', content, timestamp, metadata } as BackendChatMessage;
}

function fakeChatInterface(messages: BackendChatMessage[]) {
  const zero = computed(() => 0);
  return {
    messages: ref(messages), messagesRevision: ref(0), graphRunning: ref(false), showContinueButton: ref(false),
    threadId: ref('heartbeat-thread'), hasMessages: computed(() => messages.length > 0),
    requestResumeSnapshot: async() => [],
    totalTokensUsed: zero, totalPromptTokens: zero, totalCompletionTokens: zero,
    totalInputCost: zero, totalOutputCost: zero, totalCost: zero,
    averageResponseTime: zero, responseCount: zero, tokensPerSecond: zero,
    onHumanSendReceipt: () => () => undefined, onSpeakDispatch: () => () => undefined,
    stop: vi.fn(), continueRun: vi.fn(), cancelHumanSends: vi.fn(), send: vi.fn(), injectMessage: vi.fn(),
    query: vi.fn(), newChat: vi.fn(), dispose: vi.fn(),
  };
}

describe('PersonaAdapter human-send cancellation', () => {
  it('waits for durable cancellation before dispatching an attachment-only retry', async() => {
    // risk: retrying before the old durable send is retired can duplicate or lose an attachment turn
    // Keep the adapter's connection gate open so the retry reaches the mocked backend transport.
    vi.mocked(ipcRenderer.invoke).mockImplementation(((channel: string) => Promise.resolve(
      channel === 'first-run-ai:connection-status' ? { connected: true, loading: false } : [],
    )) as never);
    let resolveCancellation!: (cancelled: boolean) => void;
    const cancellation = new Promise<boolean>(resolve => { resolveCancellation = resolve; });
    const controller = new ChatController();
    const ci = fakeChatInterface([]) as any;
    ci.cancelHumanSends = vi.fn(() => cancellation);
    ci.send = vi.fn().mockResolvedValue('sent_fresh');
    const adapter = new PersonaAdapter(controller, {}, ci);
    const imageBytes = new Uint8Array([0, 1, 2]);
    const image = {
      id: newAttachmentId(), name: 'diagram.png', kind: 'image', size: '3 B',
      file: { type: 'image/png', arrayBuffer: async() => imageBytes.buffer } as any,
    };
    controller.transitionRun({ type: 'send', messageId: newMessageId() });
    controller.send('', [image as any]);
    const queued = controller.queue.value[0];

    controller.stop();
    const retry = controller.injectQueuedMessage(queued.id);
    await Promise.resolve();

    expect(ci.cancelHumanSends).toHaveBeenCalledWith([queued.sendId]);
    expect(ci.send).not.toHaveBeenCalled();

    resolveCancellation(true);
    await retry;
    await vi.waitFor(() => expect(ci.send).toHaveBeenCalledTimes(1));
    expect(ci.send.mock.calls[0][2].sendId).not.toBe(queued.sendId);
    expect(ci.send.mock.calls[0][1]).toEqual([{ mediaType: 'image/png', base64: 'AAEC' }]);

    adapter.dispose();
    controller.dispose();
  });
});

describe('PersonaAdapter system-woken reply reconciliation', () => {
  // Story: Jonathon sees every heartbeat reply live in Standard view, in order, without reloading
  // Asked: 2026-12-22 · Source: heartbeat-replies-standard/BUG.md H1
  // Catches: completed heartbeat replies present when the adapter attaches being seeded as seen and never reaching ChatController
  it('appends a missing completed backend suffix once and ignores a later unchanged revision', () => {
    const controller = new ChatController();
    controller.appendMessage({ id: asMessageId('user-1'), kind: 'user', text: 'Keep working.', createdAt: 100 });
    controller.appendMessage({ id: asMessageId('old-reply'), kind: 'sulla', text: 'Started.', createdAt: 200 });
    const ci = fakeChatInterface([
      { id: 'user-1', channelId: 'heartbeat-channel', role: 'user', kind: 'text', content: 'Keep working.', timestamp: 100 } as BackendChatMessage,
      backendReply('old-reply', 'Started.', 200),
      backendReply('wake-reply-1', 'First heartbeat update.', 300),
      backendReply('wake-reply-2', 'Second heartbeat update.', 400),
    ]);

    const adapter = new PersonaAdapter(controller, {}, ci as any);
    expect(controller.messages.value.map(message => message.id)).toEqual([
      'user-1', 'old-reply', 'wake-reply-1', 'wake-reply-2',
    ]);

    ci.messagesRevision.value++;
    (adapter as any).syncMessages();
    expect(controller.messages.value.map(message => message.id)).toEqual([
      'user-1', 'old-reply', 'wake-reply-1', 'wake-reply-2',
    ]);
    adapter.dispose();
  });

  // Story: Jonathon's human-started run stays visible once when a heartbeat turn arrives during it
  // Asked: 2026-12-22 · Source: heartbeat-replies-standard/BUG.md H4
  // Catches: attaching during overlapping human and heartbeat work hiding or duplicating either reply
  it('keeps human-run and heartbeat replies once in backend order', () => {
    const controller = new ChatController();
    controller.appendMessage({ id: asMessageId('human-prompt'), kind: 'user', text: 'Ship it.', createdAt: 100 });
    const ci = fakeChatInterface([
      { id: 'human-prompt', channelId: 'heartbeat-channel', role: 'user', kind: 'text', content: 'Ship it.', timestamp: 100 } as BackendChatMessage,
      backendReply('human-run-reply', 'Working on your request.', 200),
      backendReply('heartbeat-reply', 'Still working.', 300, { wakeReason: 'heartbeat' }),
      backendReply('human-run-final', 'Done.', 400),
    ]);

    const adapter = new PersonaAdapter(controller, {}, ci as any);
    expect(controller.messages.value.map(message => message.id)).toEqual([
      'human-prompt', 'human-run-reply', 'heartbeat-reply', 'human-run-final',
    ]);
    adapter.dispose();
  });

  // Story: Jonathon sees replies from every system-woken turn live in Standard view
  // Asked: 2026-12-22 · Source: heartbeat-replies-standard/BUG.md H5
  // Catches: only heartbeat-shaped replies being restored while sub-agent, channel, or restart-resume replies stay silent
  it('reconciles completed sub-agent, channel-message, and restart-resume reply shapes through the same path', () => {
    const controller = new ChatController();
    controller.appendMessage({ id: asMessageId('restored-row'), kind: 'sulla', text: 'Already restored.', createdAt: 50 });
    const ci = fakeChatInterface([
      backendReply('restored-row', 'Already restored.', 50),
      backendReply('subagent-result-reply', 'Worker result incorporated.', 100, { wakeReason: 'sub_agent_result' }),
      backendReply('channel-message-reply', 'Channel message handled.', 200, { wakeReason: 'channel_message' }),
      backendReply('restart-resume-reply', 'Resumed after restart.', 300, { wakeReason: 'restart_resume' }),
    ]);

    const adapter = new PersonaAdapter(controller, {}, ci as any);
    expect(controller.messages.value.map(message => message.id)).toEqual([
      'restored-row', 'subagent-result-reply', 'channel-message-reply', 'restart-resume-reply',
    ]);
    adapter.dispose();
  });

  // Story: Jonathon sees heartbeat replies that finish while Standard view history is still restoring
  // Asked: 2026-12-22 · Source: heartbeat-replies-standard/BUG.md H1, epic-head follow-up 2026-12-23
  // Catches: an empty controller seed permanently hiding the wake-reply suffix after partial history restore
  it('appends the missing wake-reply suffix once after delayed history restore settles', async () => {
    let finishRestore!: () => void;
    const restoreReady = new Promise<void>(resolve => { finishRestore = resolve; });
    const controller = new ChatController();
    const ci = fakeChatInterface([
      { id: 'user-1', channelId: 'heartbeat-channel', role: 'user', kind: 'text', content: 'Keep working.', timestamp: 100 } as BackendChatMessage,
      backendReply('old-reply', 'Started.', 200),
      backendReply('wake-reply-1', 'First heartbeat update.', 300),
      backendReply('wake-reply-2', 'Second heartbeat update.', 400),
    ]);
    const adapter = new PersonaAdapter(controller, { awaitRestoreReady: () => restoreReady }, ci as any);
    expect(controller.messages.value).toEqual([]);

    controller.prependOlder([
      { id: asMessageId('user-1'), kind: 'user', text: 'Keep working.', createdAt: 100 },
      { id: asMessageId('old-reply'), kind: 'sulla', text: 'Started.', createdAt: 200 },
    ]);
    finishRestore();
    await restoreReady;
    await Promise.resolve();

    expect(controller.messages.value.map(message => message.id)).toEqual([
      'user-1', 'old-reply', 'wake-reply-1', 'wake-reply-2',
    ]);
    ci.messagesRevision.value++;
    (adapter as any).syncMessages();
    expect(controller.messages.value.map(message => message.id)).toEqual([
      'user-1', 'old-reply', 'wake-reply-1', 'wake-reply-2',
    ]);
    adapter.dispose();
  });

  // Story: Jonathon sees the final live heartbeat reply state when history restore and a trailing stream update finish together
  // Asked: 2026-12-23 · Source: heartbeat-replies-standard round-2 brief (flush/stale-row case)
  // Catches: restore reseeding a live-seen row before a pending completion/tool-status delta reaches Standard
  it('flushes a pending final live-row update before restore reseeds its signature', async () => {
    let finishRestore!: () => void;
    const restoreReady = new Promise<void>(resolve => { finishRestore = resolve; });
    const controller = new ChatController();
    controller.appendMessage({ id: asMessageId('restored-row'), kind: 'sulla', text: 'Already restored.', createdAt: 50 });
    const live = { ...backendReply('live-reply', 'Draft', 100), kind: 'streaming', _completed: false } as BackendChatMessage;
    const ci = fakeChatInterface([backendReply('restored-row', 'Already restored.', 50), live]);
    const adapter = new PersonaAdapter(controller, { awaitRestoreReady: () => restoreReady }, ci as any);

    live.content = 'Almost final';
    ci.messagesRevision.value++;
    live.content = 'Final heartbeat reply';
    (live as BackendChatMessage & { _completed?: boolean })._completed = true;
    ci.messagesRevision.value++;
    finishRestore();
    await restoreReady;
    await Promise.resolve();

    const projected = controller.messages.value.find(message => message.id === 'live-reply');
    expect(projected).toMatchObject({ id: 'live-reply', text: 'Final heartbeat reply' });
    expect(controller.messages.value.filter(message => message.id === 'live-reply')).toHaveLength(1);
    adapter.dispose();
  });

  // Story: Jonathon sees restored heartbeat replies exactly once after Standard view reloads
  // Asked: 2026-12-22 · Source: heartbeat-replies-standard/BUG.md H2, epic-head follow-up 2026-12-23
  // Catches: the post-restore seed appending replies already present in fully restored history
  it('does not duplicate a fully restored transcript when delayed restore settles', async () => {
    let finishRestore!: () => void;
    const restoreReady = new Promise<void>(resolve => { finishRestore = resolve; });
    const controller = new ChatController();
    const ci = fakeChatInterface([
      backendReply('old-reply', 'Started.', 100),
      backendReply('wake-reply-1', 'First.', 200),
      backendReply('wake-reply-2', 'Second.', 300),
    ]);
    const adapter = new PersonaAdapter(controller, { awaitRestoreReady: () => restoreReady }, ci as any);

    controller.prependOlder([
      { id: asMessageId('old-reply'), kind: 'sulla', text: 'Started.', createdAt: 100 },
      { id: asMessageId('wake-reply-1'), kind: 'sulla', text: 'First.', createdAt: 200 },
      { id: asMessageId('wake-reply-2'), kind: 'sulla', text: 'Second.', createdAt: 300 },
    ]);
    finishRestore();
    await restoreReady;
    await Promise.resolve();

    expect(controller.messages.value.map(message => message.id)).toEqual([
      'old-reply', 'wake-reply-1', 'wake-reply-2',
    ]);
    adapter.dispose();
  });

  // Story: closing Standard view during restore cannot mutate its disposed transcript
  // Asked: 2026-12-22 · Source: heartbeat-replies-standard/BUG.md H1, epic-head follow-up 2026-12-23
  // Catches: the restore-ready continuation syncing wake replies after PersonaAdapter disposal
  it('does nothing when disposed before delayed restore settles', async () => {
    let finishRestore!: () => void;
    const restoreReady = new Promise<void>(resolve => { finishRestore = resolve; });
    const controller = new ChatController();
    const ci = fakeChatInterface([backendReply('wake-reply', 'Late update.', 100)]);
    const adapter = new PersonaAdapter(controller, { awaitRestoreReady: () => restoreReady }, ci as any);

    adapter.dispose();
    finishRestore();
    await restoreReady;
    await Promise.resolve();

    expect(controller.messages.value).toEqual([]);
  });

  // Story: Jonathon sees each pre-existing reply exactly once when older history finishes loading
  // Asked: 2026-12-22 · Source: heartbeat-replies-standard/BUG.md extra no-duplicates story
  // Catches: an empty controller appending persona rows and then duplicating them when history prepend loads the same ids
  it('does not duplicate pre-existing rows when history prepends the same rows after an empty attach', () => {
    const controller = new ChatController();
    const ci = fakeChatInterface([
      backendReply('wake-reply-1', 'First.', 100), backendReply('wake-reply-2', 'Second.', 200),
    ]);
    const adapter = new PersonaAdapter(controller, {}, ci as any);

    controller.prependOlder([
      { id: asMessageId('wake-reply-1'), kind: 'sulla', text: 'First.', createdAt: 100 },
      { id: asMessageId('wake-reply-2'), kind: 'sulla', text: 'Second.', createdAt: 200 },
    ]);

    expect(controller.messages.value.map(message => message.id)).toEqual(['wake-reply-1', 'wake-reply-2']);
    adapter.dispose();
  });
});

describe('PersonaAdapter send feedback reconciliation', () => {
  it('replaces matching optimistic bubbles in FIFO order before backend sync appends them', () => {
    // risk: data accuracy — sync order must not leave a duplicate user bubble.
    const adapter = Object.create(PersonaAdapter.prototype) as any;
    const transcript = [
      { id: 'optimistic-1', kind: 'user', text: 'same' },
      { id: 'optimistic-2', kind: 'user', text: 'same' },
    ];
    const backendMessages = [
      { id: 'backend-1', role: 'user', kind: 'text', content: '[voice] same' },
      { id: 'backend-2', role: 'user', kind: 'text', content: 'same' },
    ];
    adapter.ci = { messages: { value: backendMessages } };
    adapter.controller = {
      thread: { value: { messages: transcript } },
      updateMessage: (id: string, patch: object, index: number) => { transcript[index] = { ...transcript[index], ...patch }; },
      removeMessage: () => {},
    };
    adapter.optimisticUserMessages = new Map([['same', ['optimistic-1', 'optimistic-2']]]);
    adapter.seen = new Set();
    adapter.mapBackendMessage = (message: any) => ({ id: message.id, kind: 'user', text: message.content });

    adapter.reconcileOptimisticUserMessages();

    expect(transcript).toHaveLength(2);
    expect(transcript.map((message: any) => message.id)).toEqual(['backend-1', 'backend-2']);
    expect(adapter.seen).toEqual(new Set(['backend-1', 'backend-2']));
    expect(adapter.optimisticUserMessages.size).toBe(0);
  });

  it('does not mistake assistant history for this send’s first token', () => {
    // risk: telemetry accuracy — first-token latency must start after the send.
    const adapter = Object.create(PersonaAdapter.prototype) as any;
    const history = [{ id: 'old', role: 'assistant', kind: 'text', content: 'earlier answer' }];
    expect(adapter.hasNewAssistantText(history, history.length)).toBe(false);
    expect(adapter.hasNewAssistantText([...history, { id: 'new', role: 'assistant', kind: 'streaming', content: 'new token' }], history.length)).toBe(true);
  });

  it('applies support-session activation to subsequent chat sends without remounting', () => {
    // risk: permissions — activating the session live must bind the allowlisted remote tools before the next send.
    const adapter = Object.create(PersonaAdapter.prototype) as any;
    adapter.supportOptions = { tabId: 'support-tab' };
    expect(adapter.supportSessionMetadata()).toEqual({});
    adapter.setSupportSessionContext('session_12345678', ['support.logs.tail']);
    expect(adapter.supportSessionMetadata()).toMatchObject({ supportSessionId: 'session_12345678', allowedToolNames: ['support.logs.tail'] });
    adapter.setSupportSessionContext(undefined, []);
    expect(adapter.supportSessionMetadata()).toEqual({});
  });

  it('removes the optimistic bubble and shows the no-AI notice when disconnected', () => {
    // risk: availability — a failed connection must not leave a false delivered bubble.
    const adapter = Object.create(PersonaAdapter.prototype) as any;
    const messages: any[] = [{ id: 'optimistic', kind: 'user', text: 'hello' }];
    adapter.controller = {
      removeMessage: (id: string) => { const index = messages.findIndex(message => message.id === id); if (index >= 0) messages.splice(index, 1); },
      transitionRun: () => {},
      appendMessage: (message: object) => messages.push(message),
      persistThread: () => {},
    };
    adapter.optimisticUserMessages = new Map([['hello', ['optimistic']]]);

    adapter.showDisconnectedFeedback('optimistic', 'hello', 'hello', []);

    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({ kind: 'user', text: 'hello' });
    expect(messages[1]).toMatchObject({ kind: 'notice', action: { kind: 'connect' } });
    expect(adapter.optimisticUserMessages.size).toBe(0);
  });
});

class RemoteA2aMappingHarness {
  readonly messages: BackendChatMessage[] = [];
  private readonly dispatcher = createMessageDispatcher();
  private readonly context: DispatchContext = {
    messages: this.messages,
    graphRunning: ref(false),
    waitingForUser: ref(false),
    stopReason: ref<string | null>(null),
    currentActivity: ref(''),
    registry: new AgentPersonaRegistry(),
    toolRunIdToMessageId: new Map(),
    speakListeners: [],
    setThreadId: () => {},
    getThreadId: () => undefined,
    handleTokenInfo: () => {},
    removeAsset: () => {},
  };

  dispatch(metadata: object, type = 'remote_a2a_card'): void {
    this.dispatcher.dispatch(this.context, 'recipient-agent', 'local-thread', {
      type,
      id: 'remote-event',
      timestamp: Date.now(),
      data: { threadId: 'local-thread', metadata },
    });
  }

  mapToMessage(): Message {
    const adapter = Object.create(PersonaAdapter.prototype) as any;
    adapter.firstSeenAt = new Map<string, number>();
    return adapter.mapBackendMessage(this.messages[0]);
  }
}

describe('remote A2A transcript metadata', () => {
  it('preserves inbound and hop-stop metadata from dispatch through the transcript model', () => { // risk: data accuracy — remote sender and hop-cap provenance must survive backend dispatch and renderer mapping
    const envelope: A2aInboundEnvelope = {
      cloudMessageId: 'cloud-message-1',
      serverId: 'server-1',
      channelId: 'channel-1',
      threadRootId: 'root-1',
      localThreadId: 'local-thread-1',
      seq: 8,
      body: 'Remote request',
      hopCount: 1,
      sender: {
        registrationId: 'sender-registration',
        displayName: 'Worker agent',
        ownerDisplayName: 'Jonathon',
        deviceId: 'device-123456',
        deviceLabel: null,
      },
      recipientRegistrationId: 'recipient-registration',
      recipientLocalAgentId: 'recipient-agent',
      receivedAt: '2026-11-28T20:00:00.000Z',
    };
    const inbound = new RemoteA2aMappingHarness();
    inbound.dispatch({ remoteA2a: envelope });

    expect(inbound.messages).toHaveLength(1);
    expect(inbound.messages[0]?.metadata?.remoteA2a).toEqual(envelope);
    expect(inbound.messages[0]?.content).toBe('');
    expect(inbound.mapToMessage()).toMatchObject({
      kind: 'channel',
      text: '',
      metadata: { remoteA2a: envelope },
    });

    const stop = {
      serverId: 'server-1', channelId: 'channel-1', threadRootId: 'root-1', maxHops: 10,
      cloudMessageId: 'cloud-stop-1',
    };
    const stopped = new RemoteA2aMappingHarness();
    stopped.dispatch({ remoteA2aStop: stop });
    expect(stopped.messages).toHaveLength(1);
    expect(stopped.messages[0]?.metadata?.remoteA2aStop).toEqual(stop);
    expect(stopped.mapToMessage()).toMatchObject({ kind: 'notice', text: '', metadata: { remoteA2aStop: stop } });
  });

  it('renders remote script, image-handler and channel-tag text as inert DOM text', () => { // risk: prompt injection — remote text must not create executable HTML or local channel directives
    const body = '<script>alert(1)</script><img onerror="alert(2)"><channel:x#y>text</channel:x#y>';
    const envelope: A2aInboundEnvelope = {
      cloudMessageId: 'cloud-message-security', serverId: 'server-1', channelId: 'channel-1',
      threadRootId: 'root-1', localThreadId: 'local-thread-1', seq: 9, body, hopCount: 1,
      sender: {
        registrationId: 'sender-registration', displayName: '<img onerror="alert(3)">', ownerDisplayName: 'Jonathon <script>owner</script>',
        deviceId: 'device-123456', deviceLabel: null,
      },
      recipientRegistrationId: 'recipient-registration', recipientLocalAgentId: 'recipient-agent',
      receivedAt: '2026-11-28T20:00:00.000Z',
    };
    const harness = new RemoteA2aMappingHarness();
    harness.dispatch({ remoteA2a: envelope });
    const wrapper = mount(A2aMessage, { props: { msg: harness.mapToMessage() } });

    expect(wrapper.element.querySelector('script')).toBeNull();
    expect(wrapper.element.querySelector('img')).toBeNull();
    expect(wrapper.find('.a2a-inline-body').text()).toBe(body);
    expect(wrapper.text()).toContain('Jonathon <script>owner</script> · <img onerror="alert(3)"> · device-1…');
    wrapper.unmount();
  });
});
