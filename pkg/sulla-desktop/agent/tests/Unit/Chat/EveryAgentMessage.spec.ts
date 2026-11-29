// SPDX-License-Identifier: GPL-2.0-or-later
import '../../Support/TestHomeEnv';

import { expect, it, onTestFinished, vi } from 'vitest';
import { ref } from 'vue';

import type { ChatMessage } from '@pkg/agent/database/registry/AgentPersonaRegistry';
import { ClaudeAssistantMessageStream } from '@pkg/agent/languagemodels/ClaudeCodeService';
import { ClaudeThinkingStream } from '@pkg/agent/languagemodels/ClaudeThinkingStream';
import { CodexAssistantMessageStream, CodexService } from '@pkg/agent/languagemodels/CodexService';
import { AgentNode } from '@pkg/agent/nodes/AgentNode';
import { BaseNode } from '@pkg/agent/nodes/BaseNode';
import { AgentContainerReplyDisposition } from '@pkg/agent/services/AgentContainerReplyDisposition';
import { DetailedTraceProjection } from '@pkg/pages/chat/components/transcript/DetailedTraceProjection';
import { TranscriptReporting } from '@pkg/pages/chat/components/transcript/toolGroups';
import { ChatController } from '@pkg/pages/chat/controller/ChatController';
import type { Message } from '@pkg/pages/chat/models/Message';
import { PersonaAdapter } from '@pkg/pages/chat/services/PersonaAdapter';
import { createMessageDispatcher } from '../../../database/models/MessageDispatcher';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false }, safeStorage: {} }));
vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: { invoke: vi.fn(), send: vi.fn(), sendSync: vi.fn(), on: vi.fn(), removeListener: vi.fn() } }));
vi.mock('@pkg/pages/agent/ChatInterface', () => ({ ChatInterface: class {} }));

type Event =
  | { type: 'token'; text: string }
  | { type: 'activity'; text: string }
  | { type: 'message-boundary' };

class ScriptedProvider {
  constructor(private readonly events: Event[], private readonly responseText: string) {}

  getModel(): string { return 'fixture-model'; }

  async chatStream(_messages: ChatMessage[], callbacks: any): Promise<any> {
    const assistantMessages = new ClaudeAssistantMessageStream(callbacks);
    for (const event of this.events) {
      if (event.type === 'token') {
        callbacks.onToken(event.text);
        assistantMessages.noteText();
      }
      else if (event.type === 'activity') callbacks.onActivity(event.text, 'tool');
      else assistantMessages.onStreamEvent('message_stop');
    }
    return { content: this.responseText, metadata: { model: 'fixture-model' } };
  }
}

class TranscriptFixture {
  readonly context = {
    messages: ref<ChatMessage[]>([]).value,
    graphRunning: ref(true),
    currentActivity: ref(''),
    toolRunIdToMessageId: new Map(),
    registry: { setLoading() {} },
  };
  readonly chat = new ChatController();
  readonly adapter: { syncMessages(): void } = Object.assign(Object.create(PersonaAdapter.prototype), {
    controller: this.chat,
    ci: { messages: ref(this.context.messages), graphRunning: this.context.graphRunning, threadId: ref('fixture-thread') },
    seen: new Set<string>(),
    seenRunning: new Set<string>(),
    optimisticUserMessages: new Map(),
    pendingA2aStatuses: new Map(),
    firstSeenAt: new Map(),
    firstCompletedAt: new Map(),
    lastMappedHash: new Map(),
    lastRawSignature: new Map(),
    persistentArtifacts: new Set(),
  }) as PersonaAdapter & { syncMessages(): void };
  readonly reporting = new TranscriptReporting();
  readonly emitted: Record<string, unknown>[] = [];
  readonly conversationLogs: string[] = [];
  lastStateMessages: ChatMessage[] = [];
  lastRunContextMessages: ChatMessage[] = [];
  private readonly dispatcher = createMessageDispatcher();

  constructor() {
    onTestFinished(() => this.chat.dispose());
  }

  emit(data: Record<string, unknown>): void {
    this.emitted.push({ ...data });
    this.dispatcher.dispatch(this.context as any, 'fixture-agent', 'fixture-thread', { type: 'assistant_message', data } as any);
    this.adapter.syncMessages();
  }

  async replay(events: Event[], responseText: string): Promise<void> {
    await this.replayProvider(new ScriptedProvider(events, responseText));
  }

  async replayProvider(provider: { getModel(): string; chatStream(messages: ChatMessage[], callbacks: any): Promise<any> }, mode: 'text' | 'voice' = 'text'): Promise<any> {
    const node = this.createNode(BaseNode.prototype, mode);
    const state = { metadata: { threadId: 'fixture-thread', wsChannel: 'fixture-agent' }, messages: [] } as any;
    const reply = await node.callLLMStreaming(state, [], {}, {}, provider);
    this.lastStateMessages = state.messages;
    return { reply, state, node };
  }

  async replayProviderCalls(
    providers: readonly { getModel(): string; chatStream(messages: ChatMessage[], callbacks: any): Promise<any> }[],
    prototype: object = BaseNode.prototype,
  ): Promise<any[]> {
    const node = this.createNode(prototype, 'text');
    const state = { metadata: { threadId: 'fixture-thread', wsChannel: 'fixture-agent' }, messages: [] } as any;
    const replies: any[] = [];
    for (const provider of providers) {
      const reply = await node.callLLMStreaming(state, state.messages, {}, {}, provider);
      if (reply) node.appendResponse(state, reply.content, reply.metadata.rawProviderContent);
      replies.push(reply);
    }
    this.lastStateMessages = state.messages;
    return replies;
  }

  async replayAgentProvider(
    provider: { getModel(): string; chatStream(messages: ChatMessage[], callbacks: any): Promise<any> },
    outcome: 'done' | 'continue' = 'continue',
  ): Promise<any> {
    const node = this.createNode(AgentNode.prototype, 'text');
    node.id = 'fixture-agent';
    node.currentNodeRunContext = { messages: [] };
    node.normalizedChat = async(state: any, _systemPrompt: string, _options: any) => {
      const reply = await node.callLLMStreaming(state, state.messages, {}, {}, provider);
      if (reply) node.appendResponse(state, reply.content, reply.metadata.rawProviderContent);
      return reply;
    };
    node.extractAgentOutcome = () => ({
      status: outcome, summary: null, statusReport: null, blockerReason: null, unblockRequirements: null,
    });
    node.toUserVisibleAgentMessage = (content: string) => content;
    node.processPendingToolCalls = async() => {};
    node.logConversationMessage = (_state: unknown, _role: string, content: string) => this.conversationLogs.push(content);
    const state = {
      metadata: { threadId: 'fixture-thread', wsChannel: 'fixture-agent', supportSessionId: 'fixture-support-session' },
      messages: [{ role: 'user', content: 'Replay the provider output.' }],
    } as any;
    const returned = await node.executeAgent('', state);
    this.lastStateMessages = state.messages;
    this.lastRunContextMessages = node.currentNodeRunContext.messages;
    return { returned, state, node };
  }

  private createNode(prototype: object, mode: 'text' | 'voice'): any {
    const fixture = this;
    const node = Object.create(prototype) as any;
    node.id = 'fixture-agent';
    node.name = 'fixture-agent';
    node.getChatController = () => ({
      getMode: () => mode, buildContext: () => ({}), reset() {},
      processChunk: (token: string) => token, processComplete() {}, flushStream: () => '',
    });
    node.voiceLog = () => {};
    node.recordedReplyAttribution = () => ({ model: 'fixture-model' });
    node.bumpStateVersion = () => {};
    node.wsChatMessage = async (_state: unknown, content: string, role: string, kind: string, extras: Record<string, unknown> = {}) => {
      fixture.emit({ content, role, kind, thread_id: 'fixture-thread', ...extras });
      return true;
    };
    return node;
  }

  replyTexts(): string[] {
    return this.chat.messages.value.filter((message): message is Extract<Message, { kind: 'sulla' }> => message.kind === 'sulla').map(message => message.text);
  }

  expectVisibleReplies(expected: string[]): void {
    const info = this.reporting.entries(this.chat.messages.value, 'info');
    const debug = this.reporting.entries(this.chat.messages.value, 'debug');
    const infoReplies = info.filter(entry => entry.kind === 'card' && entry.message.kind === 'sulla').map(entry => entry.message.text);
    const detailedReplies = debug.filter(entry => entry.kind === 'card' && entry.message.kind === 'sulla').map(entry => entry.message.text);
    expect(this.replyTexts()).toEqual(expected);
    expect(infoReplies).toEqual(expected);
    expect(detailedReplies).toEqual(expected);
    const rawSegments = this.context.messages.filter(message => message.kind === 'streaming');
    const segmentIds = rawSegments.map(message => message.replyStreamId);
    expect(rawSegments.map(message => message.content.trim())).toEqual(expected);
    expect(segmentIds.every(id => typeof id === 'string' && id.length > 0)).toBe(true);
    expect(new Set(segmentIds).size).toBe(1);
    // DetailedTraceProjection is additive: it must anchor supplemental rows to Standard entries
    // without replacing or combining the reply entries rendered alongside them.
    const trace = new DetailedTraceProjection().project(this.chat.messages.value, info);
    expect(trace.every(turn => info.some(entry => entry.id === turn.anchorEntryId))).toBe(true);
  }
}

// risk: data accuracy — legacy streaming producers without a reply ID must update one open bubble.
it('updates one legacy streaming bubble in place when the producer omits its reply ID', () => {
  const fixture = new TranscriptFixture();
  fixture.emit({ kind: 'streaming', content: 'He' });
  const firstBubbleId = fixture.context.messages[0].id;
  fixture.emit({ kind: 'streaming', content: 'Hello' });
  fixture.emit({ kind: 'streaming', content: 'Hello world.' });
  fixture.emit({ kind: 'streaming_complete' });

  const segments = fixture.context.messages.filter(message => message.kind === 'streaming');
  expect(segments).toHaveLength(1);
  expect(segments[0]).toMatchObject({ id: firstBubbleId, content: 'Hello world.' });
  expect(fixture.replyTexts()).toEqual(['Hello world.']);
});

// risk: data accuracy — container-produced messages with distinct IDs must remain distinct bubbles.
it('keeps container-style streaming segments separate when reply IDs rotate at message boundaries', () => {
  const fixture = new TranscriptFixture();
  fixture.emit({ kind: 'streaming', content: 'Container message', replyStreamId: 'container-message-1' });
  fixture.emit({ kind: 'streaming', content: 'Container message one.', replyStreamId: 'container-message-1' });
  fixture.emit({ kind: 'streaming_complete', replyStreamId: 'container-message-1' });
  fixture.emit({ kind: 'streaming', content: 'Container message', replyStreamId: 'container-message-2' });
  fixture.emit({ kind: 'streaming', content: 'Container message two.', replyStreamId: 'container-message-2' });
  fixture.emit({ kind: 'streaming_complete', replyStreamId: 'container-message-2' });

  const segments = fixture.context.messages.filter(message => message.kind === 'streaming');
  expect(segments.map(message => [message.replyStreamId, message.content])).toEqual([
    ['container-message-1', 'Container message one.'],
    ['container-message-2', 'Container message two.'],
  ]);
  expect(fixture.replyTexts()).toEqual(['Container message one.', 'Container message two.']);
});

// risk: brief accuracy — show only the DONE outcome in Brief, while preserving every segment in Standard/Detailed.
it('classifies only the last DONE segment and keeps all segments in Standard and Detailed', async() => {
  const fixture = new TranscriptFixture();
  const first = 'The handoff is complete.';
  const last = 'Everything is ready.';
  const reply = `${ first } ${ last }`;
  await fixture.replayAgentProvider({
    getModel: () => 'fixture-model',
    async chatStream(_messages, callbacks) {
      callbacks.onToken(first);
      callbacks.onMessageBoundary();
      callbacks.onToken(last);
      callbacks.onMessageBoundary();
      return { content: reply, metadata: { model: 'fixture-model' } };
    },
  }, 'done');

  const segments = fixture.context.messages.filter(message => message.kind === 'streaming');
  const reportedClosures = fixture.emitted.filter(message => message.kind === 'streaming_complete' && message.agentReporting === 'brief');
  expect(segments.map(message => message.agentReporting)).toEqual([undefined, 'brief']);
  expect(reportedClosures.map(message => message.replyStreamId)).toEqual([segments[1].replyStreamId]);
  expect(fixture.replyTexts()).toEqual([first, last]);
  const brief = fixture.reporting.entries(fixture.chat.messages.value, 'fatal')
    .filter(entry => entry.kind === 'card' && entry.message.kind === 'sulla').map(entry => entry.message.text);
  const standard = fixture.reporting.entries(fixture.chat.messages.value, 'info')
    .filter(entry => entry.kind === 'card' && entry.message.kind === 'sulla').map(entry => entry.message.text);
  const detailed = fixture.reporting.entries(fixture.chat.messages.value, 'debug')
    .filter(entry => entry.kind === 'card' && entry.message.kind === 'sulla').map(entry => entry.message.text);
  expect(brief).toEqual([last]);
  expect(standard).toEqual([first, last]);
  expect(detailed).toEqual([first, last]);
});

// risk: reporting accuracy — CONTINUE must classify only its final segment as Standard.
it('classifies only the last CONTINUE segment as Standard', async() => {
  const fixture = new TranscriptFixture();
  const first = 'I checked the first item.';
  const last = 'I will continue with the next item.';
  const reply = `${ first } ${ last }`;
  await fixture.replayAgentProvider({
    getModel: () => 'fixture-model',
    async chatStream(_messages, callbacks) {
      callbacks.onToken(first);
      callbacks.onMessageBoundary();
      callbacks.onToken(last);
      callbacks.onMessageBoundary();
      return { content: reply, metadata: { model: 'fixture-model' } };
    },
  }, 'continue');

  const segments = fixture.context.messages.filter(message => message.kind === 'streaming');
  const reportedClosures = fixture.emitted.filter(message => message.kind === 'streaming_complete' && message.agentReporting === 'standard');
  expect(segments.map(message => message.agentReporting)).toEqual([undefined, 'standard']);
  expect(reportedClosures.map(message => message.replyStreamId)).toEqual([segments[1].replyStreamId]);
  expect(fixture.replyTexts()).toEqual([first, last]);
  const brief = fixture.reporting.entries(fixture.chat.messages.value, 'fatal')
    .filter(entry => entry.kind === 'card' && entry.message.kind === 'sulla').map(entry => entry.message.text);
  const standard = fixture.reporting.entries(fixture.chat.messages.value, 'info')
    .filter(entry => entry.kind === 'card' && entry.message.kind === 'sulla').map(entry => entry.message.text);
  const detailed = fixture.reporting.entries(fixture.chat.messages.value, 'debug')
    .filter(entry => entry.kind === 'card' && entry.message.kind === 'sulla').map(entry => entry.message.text);
  expect(brief).toEqual([first]);
  expect(standard).toEqual([first, last]);
  expect(detailed).toEqual([first, last]);
});

// risk: reporting accuracy — narration before tools stays visible in Brief while final CONTINUE text does not.
it('keeps pre-tool CONTINUE narration in Brief and hides only the last segment', async() => {
  const fixture = new TranscriptFixture();
  const narration = 'I checked the repository structure.';
  const finalSegment = 'Next I will continue with implementation.';
  await fixture.replayAgentProvider({
    getModel: () => 'fixture-model',
    async chatStream(_messages, callbacks) {
      callbacks.onToken(narration);
      callbacks.onActivity('Running a tool', 'tool');
      callbacks.onToken(finalSegment);
      return { content: `${ narration } ${ finalSegment }`, metadata: { model: 'fixture-model' } };
    },
  }, 'continue');

  const segments = fixture.context.messages.filter(message => message.kind === 'streaming');
  expect(segments.map(message => message.agentReporting)).toEqual([undefined, 'standard']);
  expect(new Set(segments.map(message => message.replyStreamId)).size).toBe(1);
  const repliesAt = (level: 'fatal' | 'info' | 'debug') => fixture.reporting.entries(fixture.chat.messages.value, level)
    .filter(entry => entry.kind === 'card' && entry.message.kind === 'sulla')
    .map(entry => entry.message.text);
  expect(repliesAt('fatal')).toEqual([narration]);
  expect(repliesAt('info')).toEqual([narration, finalSegment]);
  expect(repliesAt('debug')).toEqual([narration, finalSegment]);
});

// risk: data accuracy — provider tool/activity boundaries must not merge the text replies around them.
it('keeps every assistant segment around interleaved tool activity as a separate Standard and Detailed reply', async() => {
  const fixture = new TranscriptFixture();
  await fixture.replay([
    { type: 'token', text: 'First answer.' },
    { type: 'activity', text: 'Running the first tool' },
    { type: 'token', text: 'Second answer.' },
    { type: 'activity', text: 'Running the second tool' },
    { type: 'token', text: 'Third answer.' },
  ], 'First answer. Second answer. Third answer.');
  fixture.expectVisibleReplies(['First answer.', 'Second answer.', 'Third answer.']);
});

// risk: data accuracy — adjacent provider messages without a tool event must not collapse into one reply.
it('splits adjacent provider assistant messages at explicit message boundaries', async() => {
  const fixture = new TranscriptFixture();
  await fixture.replay([
    { type: 'token', text: 'First assistant ' },
    { type: 'token', text: 'message.' },
    { type: 'message-boundary' },
    { type: 'token', text: 'Second assistant ' },
    { type: 'token', text: 'message.' },
    { type: 'message-boundary' },
  ], 'First assistant message. Second assistant message.');
  fixture.expectVisibleReplies(['First assistant message.', 'Second assistant message.']);
});

// risk: transcript continuity — segments in one reply need paragraph spacing without
// adding a gap before a distinct reply from a later provider call.
it('keeps paragraph spacing within one provider call but not across calls', async() => {
  const fixture = new TranscriptFixture();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
  onTestFinished(() => clock.mockRestore());
  const first = 'First assistant message.';
  const second = 'Second assistant message.';
  let sameCallContinuation = false;
  await fixture.replayProvider({
    getModel: () => 'fixture-model',
    async chatStream(_messages, callbacks) {
      callbacks.onToken(first);
      callbacks.onMessageBoundary();
      clock.mockReturnValue(1100);
      callbacks.onToken(second);
      const entries = fixture.reporting.entries(fixture.chat.messages.value, 'info');
      const secondIndex = entries.findIndex(entry => entry.kind === 'card' && entry.message.kind === 'streaming' && entry.message.text === second);
      sameCallContinuation = fixture.reporting.isStreamingContinuation(entries, secondIndex);
      return { content: `${ first } ${ second }`, metadata: { model: 'fixture-model' } };
    },
  });

  const sameCall = fixture.context.messages.filter(message => message.kind === 'streaming');
  expect(sameCall.map(message => message.content)).toEqual([first, second]);
  expect(sameCall.every(message => typeof message.replyStreamId === 'string' && message.replyStreamId.length > 0)).toBe(true);
  expect(new Set(sameCall.map(message => message.replyStreamId)).size).toBe(1);
  expect(sameCallContinuation).toBe(true);

  const nextCall = 'A separate provider reply.';
  clock.mockReturnValue(1200);
  let laterCallContinuation = true;
  await fixture.replayProvider({
    getModel: () => 'fixture-model',
    async chatStream(_messages, callbacks) {
      callbacks.onToken(nextCall);
      const entries = fixture.reporting.entries(fixture.chat.messages.value, 'info');
      const nextIndex = entries.findIndex(entry => entry.kind === 'card' && entry.message.kind === 'streaming' && entry.message.text === nextCall);
      laterCallContinuation = fixture.reporting.isStreamingContinuation(entries, nextIndex);
      return { content: nextCall, metadata: { model: 'fixture-model' } };
    },
  });
  const allSegments = fixture.context.messages.filter(message => message.kind === 'streaming');
  expect(allSegments[2].replyStreamId).not.toBe(allSegments[1].replyStreamId);
  expect(laterCallContinuation).toBe(false);
});

// risk: data accuracy — text similarity must never resurrect and overwrite an earlier sealed reply.
it('keeps a later segment that starts with an earlier reply’s words as a new reply', async() => {
  const fixture = new TranscriptFixture();
  await fixture.replay([
    { type: 'token', text: 'The answer begins' },
    { type: 'activity', text: 'Running a tool' },
    { type: 'token', text: 'The answer begins with the second thought.' },
  ], 'The answer begins. The answer begins with the second thought.');
  fixture.expectVisibleReplies(['The answer begins', 'The answer begins with the second thought.']);
});

// risk: data accuracy — Codex deltas and completed agent_message items must preserve each assistant message.
it('keeps each Codex agent_message item as its own reply through both transcript projections', async() => {
  const fixture = new TranscriptFixture();
  await fixture.replayProvider({
    getModel: () => 'fixture-model',
    async chatStream(_messages, callbacks) {
      const stream = new CodexAssistantMessageStream(callbacks);
      stream.appendDelta('First Codex message.');
      stream.completeAgentMessage('First Codex message.', () => {});
      stream.completeAgentMessage('Second Codex message.', () => {});
      expect(stream.text).toBe('First Codex message.\n\nSecond Codex message.');
      return { content: stream.text, metadata: { model: 'fixture-model' } };
    },
  });
  fixture.expectVisibleReplies(['First Codex message.', 'Second Codex message.']);
});

// risk: data accuracy — Claude delta buffers must reset at activity boundaries instead of replaying prior text.
it('does not repeat Claude text when a stream resumes after tool activity and returns the full reply once', async() => {
  const fixture = new TranscriptFixture();
  const first = 'Claude checked the first file.';
  const second = 'Claude checked the second file.';
  const third = 'Claude checked the final file.';
  const fullReply = `${ first }\n\n${ second }\n\n${ third }`;
  const result = await fixture.replayAgentProvider({
    getModel: () => 'fixture-model',
    async chatStream(_messages, callbacks) {
      const stream = new ClaudeAssistantMessageStream(callbacks);
      callbacks.onToken(first);
      stream.noteText();
      callbacks.onActivity('Running a Claude tool', 'tool');
      callbacks.onToken(second);
      stream.noteText();
      stream.onStreamEvent('message_stop');
      callbacks.onActivity('Running another Claude tool', 'tool');
      callbacks.onToken(third);
      stream.noteText();
      stream.onStreamEvent('message_stop');
      return { content: fullReply, metadata: { model: 'fixture-model' } };
    },
  });

  fixture.expectVisibleReplies([first, second, third]);
  expect(result.returned).toBe(fullReply);
  expect(fixture.lastStateMessages.filter(message => message.role === 'assistant').map(message => message.content)).toEqual([fullReply]);
  expect(fixture.lastRunContextMessages.filter(message => message.role === 'assistant').map(message => message.content)).toEqual([fullReply]);
  expect(fixture.conversationLogs).toEqual([fullReply]);
  expect(fixture.emitted.filter(message => message.kind === 'text')).toHaveLength(0);
  const claudeSegments = fixture.context.messages.filter(message => message.kind === 'streaming');
  expect(claudeSegments.every(message => (message as any)._completed)).toBe(true);
  const claudeClosures = fixture.emitted.filter(message => message.kind === 'streaming_complete');
  expect(new Set(claudeClosures.map(message => message.replyStreamId))).toEqual(new Set(claudeSegments.map(message => message.replyStreamId)));
  expect(claudeClosures.filter(message => message.agentReporting === 'standard').map(message => message.replyStreamId))
    .toEqual([claudeSegments[claudeSegments.length - 1].replyStreamId]);
});

// risk: data accuracy — native API tool loops must not label a tool-call narration segment as final.
it('keeps native tool-call narration interim until a later provider call ends the turn', async() => {
  const fixture = new TranscriptFixture();
  const narration = 'I am inspecting the code before the tool call.';
  const summary = 'The check is complete.';
  const calls = await fixture.replayProviderCalls([{
    getModel: () => 'fixture-model',
    async chatStream(_messages, callbacks) {
      callbacks.onToken(narration);
      return { content: narration, metadata: { model: 'fixture-model', tool_calls: [{ id: 'read-1', name: 'Read', args: { path: 'fixture.ts' } }] } };
    },
  }, {
    getModel: () => 'fixture-model',
    async chatStream(messages, callbacks) {
      expect(messages.some(message => message.role === 'assistant')).toBe(true);
      callbacks.onToken(summary);
      return { content: summary, metadata: { model: 'fixture-model' } };
    },
  }]);

  const replies = fixture.chat.messages.value.filter((message): message is Extract<Message, { kind: 'sulla' }> => message.kind === 'sulla');
  expect(calls[0].metadata.tool_calls).toHaveLength(1);
  expect(replies.map(message => [message.text, message.replyDisposition])).toEqual([
    [narration, 'interim'], [summary, 'final'],
  ]);
  const standard = fixture.reporting.entries(fixture.chat.messages.value, 'info')
    .filter(entry => entry.kind === 'card' && entry.message.kind === 'sulla')
    .map(entry => entry.kind === 'card' && entry.message.kind === 'sulla' ? entry.message.text : '');
  const brief = fixture.reporting.entries(fixture.chat.messages.value, 'fatal')
    .filter(entry => entry.kind === 'card' && entry.message.kind === 'sulla')
    .map(entry => entry.kind === 'card' && entry.message.kind === 'sulla' ? entry.message.text : '');
  expect(standard).toEqual([narration, summary]);
  expect(brief).toEqual([summary]);
});

// risk: data accuracy — native API providers return DONE/BLOCKED with the closing tool call; that summary ends the turn.
it('marks a DONE or BLOCKED reply that arrives with tool calls final, and plain narration with tool calls interim', async() => {
  const fixture = new TranscriptFixture();
  const narration = 'I am checking the job before returning.';
  const done = 'The sub-PR is ready.\n\n<AGENT_DONE>\nThe sub-PR is ready.\nNeeds user input: no\n</AGENT_DONE>';
  const blocked = 'I need the deploy token.\n\n<AGENT_BLOCKED>\n<BLOCKER_REASON>Missing token</BLOCKER_REASON>\n<UNBLOCK_REQUIREMENTS>Set the token</UNBLOCK_REQUIREMENTS>\n</AGENT_BLOCKED>';
  const toolCall = (name: string) => ({ id: `${ name }-1`, name, args: {} });
  const call = (text: string, name: string) => ({
    getModel: () => 'fixture-model',
    async chatStream(_messages: ChatMessage[], callbacks: any) {
      callbacks.onToken(text);
      return { content: text, metadata: { model: 'fixture-model', tool_calls: [toolCall(name)] } };
    },
  });
  await fixture.replayProviderCalls([
    call(narration, 'check_agent_jobs'), call(done, 'return_result'), call(blocked, 'ask_user_question'),
  ], AgentNode.prototype);

  const closures = fixture.emitted.filter(message => message.kind === 'streaming_complete');
  expect(closures.map(message => [message.replyDisposition, message.agentReporting])).toEqual([
    ['interim', undefined], ['final', 'brief'], ['final', 'brief'],
  ]);
  const brief = fixture.reporting.entries(fixture.chat.messages.value, 'fatal')
    .filter(entry => entry.kind === 'card' && entry.message.kind === 'sulla');
  expect(brief).toHaveLength(2);
  expect(brief.some(entry => entry.kind === 'card' && entry.message.kind === 'sulla' && entry.message.text.includes(narration))).toBe(false);
});

// risk: a stale final sentinel must not turn a different narration segment into the turn-ending answer.
it('does not promote another interim segment when a closure names a missing segment', () => {
  const fixture = new TranscriptFixture();
  fixture.emit({ content: 'First interim segment.', role: 'assistant', kind: 'streaming', replyStreamId: 'same-stream', replySegment: 0 });
  fixture.emit({ content: '', role: 'assistant', kind: 'streaming_complete', replyStreamId: 'same-stream', replySegment: 0, replyDisposition: 'interim' });
  fixture.emit({ content: 'Second interim segment.', role: 'assistant', kind: 'streaming', replyStreamId: 'same-stream', replySegment: 1 });
  fixture.emit({ content: '', role: 'assistant', kind: 'streaming_complete', replyStreamId: 'same-stream', replySegment: 1, replyDisposition: 'interim' });
  fixture.emit({ content: '', role: 'assistant', kind: 'streaming_complete', replyStreamId: 'same-stream', replySegment: 9, replyDisposition: 'final' });
  fixture.emit({ content: 'Unindexed interim segment.', role: 'assistant', kind: 'streaming', replyStreamId: 'unindexed-stream' });
  fixture.emit({ content: '', role: 'assistant', kind: 'streaming_complete', replyStreamId: 'unindexed-stream', replyDisposition: 'interim' });
  fixture.emit({ content: '', role: 'assistant', kind: 'streaming_complete', replyStreamId: 'unindexed-stream', replyDisposition: 'final' });
  fixture.emit({ content: 'Still working.', role: 'assistant', kind: 'streaming', replyStreamId: 'current-stream' });

  const replies = fixture.chat.messages.value.filter((message): message is Extract<Message, { kind: 'sulla' }> => message.kind === 'sulla');
  expect(replies.map(message => message.replyDisposition)).toEqual(['interim', 'interim', 'interim']);
  const brief = fixture.reporting.entries(fixture.chat.messages.value, 'fatal')
    .filter(entry => entry.kind === 'card' && entry.message.kind === 'sulla')
    .map(entry => entry.kind === 'card' && entry.message.kind === 'sulla' ? entry.message.text : '');
  expect(brief).toEqual([]);
});

// risk: container sub-agent tabs need the same final-only Brief result and stopped-output recovery as CLI agents.
it('marks container closures interim and promotes only the last stream after successful exit', () => {
  const success = new TranscriptFixture();
  const successDisposition = new AgentContainerReplyDisposition((replyStreamId, replyDisposition) => {
    success.emit({ content: '', role: 'assistant', kind: 'streaming_complete',
      ...successDisposition.streamMetadata(replyStreamId, replyDisposition) });
  });
  success.emit({ content: 'Container narration.', role: 'assistant', kind: 'streaming',
    ...successDisposition.streamMetadata('container-1') });
  successDisposition.closeStreamingSegment('container-1');
  success.emit({ content: 'Container final answer.', role: 'assistant', kind: 'streaming',
    ...successDisposition.streamMetadata('container-2') });
  successDisposition.closeStreamingSegment('container-2');
  successDisposition.finish(true);

  const completed = success.chat.messages.value.filter((message): message is Extract<Message, { kind: 'sulla' }> => message.kind === 'sulla');
  expect(completed.map(message => message.replyDisposition)).toEqual(['interim', 'final']);
  const successfulBrief = success.reporting.entries(success.chat.messages.value, 'fatal')
    .filter(entry => entry.kind === 'card' && entry.message.kind === 'sulla')
    .map(entry => entry.kind === 'card' && entry.message.kind === 'sulla' ? entry.message.text : '');
  expect(successfulBrief).toEqual(['Container final answer.']);

  const stopped = new TranscriptFixture();
  const stoppedDisposition = new AgentContainerReplyDisposition((replyStreamId, replyDisposition) => {
    stopped.emit({ content: '', role: 'assistant', kind: 'streaming_complete',
      ...stoppedDisposition.streamMetadata(replyStreamId, replyDisposition) });
  });
  stopped.emit({ content: 'Stopped container output.', role: 'assistant', kind: 'streaming',
    ...stoppedDisposition.streamMetadata('container-stopped') });
  stoppedDisposition.closeStreamingSegment('container-stopped');
  stoppedDisposition.finish(false);
  const stoppedReply = stopped.chat.messages.value.find((message): message is Extract<Message, { kind: 'sulla' }> =>
    message.kind === 'sulla' && message.text === 'Stopped container output.');
  expect(stoppedReply?.replyDisposition).toBe('interim');
  const stoppedBrief = stopped.reporting.entries(stopped.chat.messages.value, 'fatal')
    .filter(entry => entry.kind === 'card' && entry.message.kind === 'sulla')
    .map(entry => entry.kind === 'card' && entry.message.kind === 'sulla' ? entry.message.text : '');
  expect(stoppedBrief).toEqual(['Stopped container output.']);
});

// risk: data accuracy — long Claude text_delta Markdown before/after tool_use must survive the real stream dispatcher and remain complete in Standard/Detailed.
it('keeps long Claude Markdown text_delta segments around tool_use in Standard and Detailed, with only the final segment in Brief', async() => {
  const fixture = new TranscriptFixture();
  const words = Array.from({ length: 2_200 }, (_, index) => `retained-word-${ index }`);
  const first = [
    `Found it: **Standard** is the Brief / Standard / Detailed toggle. ${ words.join(' ') }`,
    '| Check | Count |\n| --- | ---: |\n| retained | 7 |',
    '```ts\nconst marker = "FULL_MARKDOWN";\n```',
    '1. A numbered item',
    '> A quoted line',
  ].join('\n\n');
  const second = 'Confirmed: the short status lines exist, and this is the final answer.';
  const fullReply = `${ first }\n\n${ second }`;
  await fixture.replayAgentProvider({
    getModel: () => 'fixture-model',
    async chatStream(_messages, callbacks) {
      const stream = new ClaudeAssistantMessageStream(callbacks);
      stream.onStreamEvent('message_start');
      callbacks.onToken(first); // Claude text_delta at content block 0
      stream.noteText(0, first);
      callbacks.onActivity('Running Read: fixture.ts', 'tool'); // Claude tool_use boundary
      callbacks.onToken(second); // Claude text_delta at content block 2
      stream.noteText(2, second);
      stream.onStreamEvent('message_stop');
      expect(stream.projectAssistantBlocks([
        { type: 'text', text: first },
        { type: 'tool_use', name: 'Read', id: 'tool-1', input: { file_path: 'fixture.ts' } },
        { type: 'text', text: second },
      ])).toEqual([{ type: 'tool_use', name: 'Read', id: 'tool-1', input: { file_path: 'fixture.ts' } }]);
      return { content: fullReply, metadata: { model: 'fixture-model' } };
    },
  }, 'done');

  fixture.expectVisibleReplies([first, second]);
  const briefReplies = fixture.reporting.entries(fixture.chat.messages.value, 'fatal')
    .filter(entry => entry.kind === 'card' && entry.message.kind === 'sulla')
    .map(entry => entry.kind === 'card' && entry.message.kind === 'sulla' ? entry.message.text : '');
  expect(briefReplies).toEqual([second]);
  expect(fixture.context.messages.filter(message => message.kind === 'streaming').map(message => message.replyDisposition))
    .toEqual(['interim', 'final']);
});

// risk: data accuracy — a stopped graph must not leave Brief blank; interim output is fallback only after closure.
it('shows a stopped interim reply in Brief only after the graph closes', async() => {
  const fixture = new TranscriptFixture();
  const partial = 'Half of an answer before the user pressed Stop';
  const abort = Object.assign(new Error('Chat operation aborted'), { name: 'AbortError' });
  await expect(fixture.replayProvider({
    getModel: () => 'fixture-model',
    async chatStream(_messages, callbacks) {
      callbacks.onToken(partial);
      throw abort;
    },
  })).rejects.toBe(abort);

  fixture.context.graphRunning.value = false;
  fixture.expectVisibleReplies([partial]);
  const segments = fixture.context.messages.filter(message => message.kind === 'streaming');
  expect(segments.every(message => (message as any)._completed)).toBe(true);
  expect(segments.map(message => message.replyDisposition)).toEqual(['interim']);
  const briefReplies = fixture.reporting.entries(fixture.chat.messages.value, 'fatal')
    .filter(entry => entry.kind === 'card' && entry.message.kind === 'sulla');
  expect(briefReplies.map(entry => entry.kind === 'card' && entry.message.kind === 'sulla' ? entry.message.text : '')).toEqual([partial]);
});

// risk: data accuracy — native Claude thinking longer than the per-record bound must remain complete in Detailed.
it('keeps the full native Claude thinking stream in Detailed when it spans multiple records', async() => {
  const fixture = new TranscriptFixture();
  const words = Array.from({ length: 1_500 }, (_, index) => `reasoning-word-${ index }`);
  const fullThinking = words.join(' ');
  await fixture.replayProvider({
    getModel: () => 'fixture-model',
    async chatStream(_messages, callbacks) {
      const stream = new ClaudeThinkingStream(text => callbacks.onActivity(`💭 ${ text }`));
      stream.append(fullThinking);
      stream.finishBlock();
      callbacks.onToken('The final answer.');
      return { content: 'The final answer.', metadata: { model: 'fixture-model' } };
    },
  });

  const standard = fixture.reporting.entries(fixture.chat.messages.value, 'info');
  const rows = new DetailedTraceProjection().projectRows(fixture.chat.messages.value, standard);
  const actualWords = rows.filter(row => row.kind === 'thought')
    .flatMap(row => row.target.match(/reasoning-word-\d+/g) ?? []);
  expect(actualWords).toEqual(words);
});

// risk: data accuracy — Codex deltas after a tool must start a fresh UI segment without duplicating the accumulated reply.
it('does not repeat Codex delta text when a stream resumes after tool activity and preserves history once', async() => {
  const fixture = new TranscriptFixture();
  const first = 'Codex checked the first file.';
  const second = 'Codex checked the second file.';
  const third = 'Codex checked the final file.';
  const fullReply = `${ first }\n\n${ second }\n\n${ third }`;
  const result = await fixture.replayAgentProvider({
    getModel: () => 'fixture-model',
    async chatStream(_messages, callbacks) {
      const stream = new CodexAssistantMessageStream(callbacks);
      stream.appendDelta(first);
      stream.completeAgentMessage(first, () => {});
      callbacks.onActivity('Running a Codex tool', 'tool');
      stream.appendDelta(second);
      stream.completeAgentMessage(second, () => {});
      callbacks.onActivity('Running another Codex tool', 'tool');
      stream.appendDelta(third);
      stream.completeAgentMessage(third, () => {});
      return { content: stream.text, metadata: { model: 'fixture-model' } };
    },
  });

  fixture.expectVisibleReplies([first, second, third]);
  expect(result.returned).toBe(fullReply);
  expect(fixture.lastStateMessages.filter(message => message.role === 'assistant').map(message => message.content)).toEqual([fullReply]);
  expect(fixture.lastRunContextMessages.filter(message => message.role === 'assistant').map(message => message.content)).toEqual([fullReply]);
  expect(fixture.conversationLogs).toEqual([fullReply]);
  expect(fixture.emitted.filter(message => message.kind === 'text')).toHaveLength(0);
  const codexSegments = fixture.context.messages.filter(message => message.kind === 'streaming');
  expect(codexSegments.every(message => (message as any)._completed)).toBe(true);
  const codexClosures = fixture.emitted.filter(message => message.kind === 'streaming_complete');
  expect(new Set(codexClosures.map(message => message.replyStreamId))).toEqual(new Set(codexSegments.map(message => message.replyStreamId)));
  expect(codexClosures.filter(message => message.agentReporting === 'standard').map(message => message.replyStreamId))
    .toEqual([codexSegments[codexSegments.length - 1].replyStreamId]);
});

// risk: data accuracy — the completed Codex transcript must retain all message separators when deltas were streamed.
it('returns every Codex message exactly once, in order, with separators after streaming deltas', async() => {
  const service = Object.create(CodexService.prototype) as any;
  service.getModel = () => 'fixture-model';
  service.recordMeterableTokens = async() => {};
  service.usageEventId = () => 'fixture-usage';
  service.runCodex = async(_messages: ChatMessage[], callbacks: any) => {
    const stream = new CodexAssistantMessageStream(callbacks);
    stream.appendDelta('First Codex message.');
    stream.completeAgentMessage('First Codex message.', () => {});
    stream.appendDelta('Second Codex message.');
    stream.completeAgentMessage('Second Codex message.', () => {});
    return { text: stream.text, usage: {} };
  };
  const response = await service.chatStream(
    [{ role: 'user', content: 'Return two messages.' }],
    { onToken() {}, onMessageBoundary() {} },
  );

  expect(response?.content).toBe('First Codex message.\n\nSecond Codex message.');
  expect(response?.content?.match(/First Codex message\./g)).toHaveLength(1);
  expect(response?.content?.match(/Second Codex message\./g)).toHaveLength(1);
});

// risk: data accuracy — provider boundaries with no buffered text must not create empty reply bubbles.
it('does not emit empty replies when provider message boundaries have no buffered text', async() => {
  const fixture = new TranscriptFixture();
  await fixture.replayProvider({
    getModel: () => 'fixture-model',
    async chatStream(_messages, callbacks) {
      callbacks.onMessageBoundary();
      callbacks.onToken('Visible answer.');
      callbacks.onMessageBoundary();
      callbacks.onMessageBoundary();
      return { content: 'Visible answer.', metadata: { model: 'fixture-model' } };
    },
  });

  expect(fixture.context.messages.filter(message => message.kind === 'streaming').map(message => message.content.trim())).toEqual(['Visible answer.']);
  expect(fixture.replyTexts()).toEqual(['Visible answer.']);
  const streamingUpdates = fixture.emitted.filter(message => message.kind === 'streaming');
  expect(streamingUpdates.length).toBeGreaterThan(0);
  expect(streamingUpdates.every(message => typeof message.content === 'string' && message.content.trim().length > 0)).toBe(true);
});

// risk: voice output — text-segment boundary callbacks must not change the voice streaming path.
it('keeps voice-mode output out of text reply bubbles across tool and message boundaries', async() => {
  const fixture = new TranscriptFixture();
  const first = 'Voice first part.';
  const second = 'Voice second part.';
  const fullReply = `${ first } ${ second }`;
  const { reply } = await fixture.replayProvider({
    getModel: () => 'fixture-model',
    async chatStream(_messages, callbacks) {
      const stream = new ClaudeAssistantMessageStream(callbacks);
      callbacks.onToken(first);
      stream.noteText();
      callbacks.onActivity('Running a voice-mode tool', 'tool');
      callbacks.onToken(second);
      stream.noteText();
      stream.onStreamEvent('message_stop');
      return { content: fullReply, metadata: { model: 'fixture-model' } };
    },
  }, 'voice');

  expect(reply.content).toBe(fullReply);
  expect(fixture.context.messages.filter(message => message.kind === 'streaming')).toHaveLength(0);
  expect(fixture.emitted.filter(message => message.kind === 'streaming' || message.kind === 'text')).toHaveLength(0);
});

// risk: data accuracy — when no tokens stream, AgentNode must still dispatch and persist the completed reply once.
it('dispatches one final reply when a provider returns text without streaming tokens', async() => {
  const fixture = new TranscriptFixture();
  const finalReply = 'This provider returned one final reply.';
  const result = await fixture.replayAgentProvider({
    getModel: () => 'fixture-model',
    async chatStream() { return { content: finalReply, metadata: { model: 'fixture-model' } }; },
  });
  const infoReplies = fixture.reporting.entries(fixture.chat.messages.value, 'info')
    .filter(entry => entry.kind === 'card' && entry.message.kind === 'sulla')
    .map(entry => (entry as any).message.text);
  const detailedReplies = fixture.reporting.entries(fixture.chat.messages.value, 'debug')
    .filter(entry => entry.kind === 'card' && entry.message.kind === 'sulla')
    .map(entry => (entry as any).message.text);

  expect(result.returned).toBe(finalReply);
  expect(fixture.replyTexts()).toEqual([finalReply]);
  expect(infoReplies).toEqual([finalReply]);
  expect(detailedReplies).toEqual([finalReply]);
  expect(fixture.emitted.filter(message => message.kind === 'text').map(message => message.content)).toEqual([finalReply]);
  expect(fixture.lastStateMessages.filter(message => message.role === 'assistant').map(message => message.content)).toEqual([finalReply]);
});

// risk: data accuracy — text from a fresh call must not be reconciled with earlier calls' sealed streams.
it.each([
  { scenario: 'extends a sealed reply with corrected spacing', streamed: ['Build  checks passed.'], final: 'Build checks passed. CI failed.' },
])('keeps a fresh unstreamed reply when it $scenario', async({ streamed, final }) => {
  const fixture = new TranscriptFixture();
  for (const text of streamed) {
    await fixture.replayAgentProvider(new ScriptedProvider([{ type: 'token', text }], text));
  }
  const sealed = fixture.context.messages.filter(message => message.kind === 'streaming' && (message as any)._completed);
  expect(sealed.map(message => message.content)).toEqual(streamed);
  expect(new Set(sealed.map(message => message.replyStreamId)).size).toBe(streamed.length);

  await fixture.replayAgentProvider(new ScriptedProvider([], final));

  expect(fixture.emitted.filter(message => message.kind === 'text').map(message => message.content)).toEqual([final]);
  expect(fixture.replyTexts()).toEqual([...streamed, final]);
});
