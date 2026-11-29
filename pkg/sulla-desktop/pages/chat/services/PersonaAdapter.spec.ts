// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { ref } from 'vue';
import type { A2aInboundEnvelope } from '@pkg/shared/conversationServerA2a';
import { AgentPersonaRegistry, type ChatMessage as BackendChatMessage } from '@pkg/agent/database/registry/AgentPersonaRegistry';
import { createMessageDispatcher, type DispatchContext } from '@pkg/agent/database/models/MessageDispatcher';
import { PersonaAdapter } from './PersonaAdapter';
import A2aMessage from '../components/channel/A2aMessage.vue';
import type { Message } from '../models/Message';

// Electron's npm entry throws "failed to install correctly" outside Electron; PersonaAdapter's import chain reaches it.
vi.mock('electron', () => {
  const ipcRenderer = { invoke: vi.fn(), send: vi.fn(), on: vi.fn(), removeListener: vi.fn() };
  return { ipcRenderer, default: { ipcRenderer } };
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

  dispatch(metadata: object, type = 'assistant_message'): void {
    this.dispatcher.dispatch(this.context, 'recipient-agent', 'local-thread', {
      type,
      id: 'remote-event',
      timestamp: Date.now(),
      data: { metadata },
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
    inbound.dispatch({ remoteA2a: envelope }, 'user_message');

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
    stopped.dispatch({ remoteA2aStop: stop }, 'system_message');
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
    expect(wrapper.element.innerHTML).toContain('&lt;channel:x#y&gt;');
    expect(wrapper.element.innerHTML).toContain('&lt;script&gt;owner&lt;/script&gt;');
    expect(wrapper.element.innerHTML).toContain('&lt;img onerror=&quot;alert(3)&quot;&gt;');
    expect(wrapper.text()).toContain('Jonathon <script>owner</script> · <img onerror="alert(3)"> · device-1…');
    wrapper.unmount();
  });
});
