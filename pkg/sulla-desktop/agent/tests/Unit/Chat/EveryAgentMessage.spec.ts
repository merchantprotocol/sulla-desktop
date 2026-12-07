// SPDX-License-Identifier: GPL-2.0-or-later
import '../../Support/TestHomeEnv';

import Module from 'node:module';
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from 'vitest';
import { ref } from 'vue';

import type { ChatMessage } from '@pkg/agent/database/registry/AgentPersonaRegistry';
import { BaseLanguageModel, type ChatMessage as ProviderChatMessage, type NormalizedResponse } from '@pkg/agent/languagemodels/BaseLanguageModel';
import { ClaudeAssistantMessageStream, ClaudeCodeService } from '@pkg/agent/languagemodels/ClaudeCodeService';
import { ModelCliErrorDiagnostics } from '@pkg/agent/languagemodels/ModelCliErrorDiagnostics';
import { ChannelTagExtractor } from '@pkg/agent/controllers/ChannelTagExtractor';
import { ClaudeThinkingStream } from '@pkg/agent/languagemodels/ClaudeThinkingStream';
import { CodexAssistantMessageStream, CodexService } from '@pkg/agent/languagemodels/CodexService';
import { AgentNode } from '@pkg/agent/nodes/AgentNode';
import { ContainerReplyStream, type ContainerRunOutcome } from '@pkg/agent/services/ContainerReplyStream';
import { StreamSegmentPolicy } from '@pkg/agent/services/StreamSegmentPolicy';
import * as toolStepRecorderModule from '@pkg/agent/services/ToolStepRecorder';
import { BaseNode } from '@pkg/agent/nodes/BaseNode';
import { DetailedTraceProjection } from '@pkg/pages/chat/components/transcript/DetailedTraceProjection';
import { TranscriptReporting } from '@pkg/pages/chat/components/transcript/toolGroups';
import { ChatController } from '@pkg/pages/chat/controller/ChatController';
import type { Message } from '@pkg/pages/chat/models/Message';
import { PersonaAdapter } from '@pkg/pages/chat/services/PersonaAdapter';
import { VoiceTranscriptTagger } from '@pkg/pages/chat/services/VoiceTranscriptTagger';
import { createMessageDispatcher } from '../../../database/models/MessageDispatcher';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false }, safeStorage: {} }));
vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: { invoke: vi.fn(), send: vi.fn(), sendSync: vi.fn(), on: vi.fn(), removeListener: vi.fn() } }));
vi.mock('@pkg/pages/agent/ChatInterface', () => ({ ChatInterface: class {} }));

/**
 * BaseNode lazily `require`s ToolStepRecorder (webpack bundles it in the app).
 * Under Vitest that native require cannot resolve a TypeScript file, so every
 * BaseNode stream failed before reaching the code under test. Serve the real
 * module, already loaded through Vite, for exactly that request.
 */
class LazyRequireBridge {
  private originalLoad: ((request: string, ...rest: unknown[]) => unknown) | undefined;

  constructor(private readonly modules: ReadonlyMap<string, unknown>) {}

  install(): void {
    const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
    const originalLoad = loader._load;
    const modules = this.modules;
    this.originalLoad = originalLoad;
    loader._load = function(this: unknown, request: string, ...rest: unknown[]) {
      return modules.has(request) ? modules.get(request) : originalLoad.call(this, request, ...rest);
    };
  }

  uninstall(): void {
    if (this.originalLoad) (Module as unknown as { _load: unknown })._load = this.originalLoad;
    this.originalLoad = undefined;
  }
}

const lazyRequires = new LazyRequireBridge(new Map([['../services/ToolStepRecorder', toolStepRecorderModule]]));
beforeAll(() => lazyRequires.install());
afterAll(() => lazyRequires.uninstall());

type Event =
  | { type: 'token'; text: string }
  | { type: 'activity'; text: string; reportingActivity?: 'status' | 'tool' }
  | { type: 'message-start' }
  | { type: 'message-boundary' };

class ScriptedProvider {
  constructor(private readonly events: Event[], private readonly responseText: string) {}

  getModel(): string { return 'fixture-model'; }

  async chatStream(_messages: ProviderChatMessage[], callbacks: any): Promise<any> {
    const assistantMessages = new ClaudeAssistantMessageStream(callbacks);
    for (const event of this.events) {
      if (event.type === 'token') {
        callbacks.onToken(event.text);
        assistantMessages.noteText();
      }
      else if (event.type === 'activity') callbacks.onActivity(event.text, event.reportingActivity ?? 'tool');
      else assistantMessages.onStreamEvent(event.type === 'message-start' ? 'message_start' : 'message_stop');
    }
    return { content: this.responseText, metadata: { model: 'fixture-model' } };
  }
}

class DefaultApiStreamingProvider extends BaseLanguageModel {
  constructor() {
    super({ id: 'fixture-api', model: 'fixture-model', baseUrl: 'https://fixture.invalid' });
  }

  protected async healthCheck(): Promise<boolean> { return true; }

  // Abstract on BaseLanguageModel; this fixture only exercises the streaming path.
  protected async sendRawRequest(): Promise<never> {
    throw new Error('DefaultApiStreamingProvider only streams.');
  }

  // No integration account: the fixture never reaches the vault-backed IntegrationService.
  async getAccountId(): Promise<string | undefined> { return undefined; }

  protected async sendStreamRequest(): Promise<Response | null> {
    return { body: {} } as Response;
  }

  protected async parseStreamResponse(_response: Response, callbacks: any): Promise<NormalizedResponse> {
    callbacks.onToken('Default ');
    callbacks.onToken('API ');
    callbacks.onActivity('Thinking through the next part…', 'status');
    callbacks.onToken('stream ');
    callbacks.onToken('continues.');
    return {
      content: 'Default API stream continues.',
      metadata: { tokens_used: 0, time_spent: 0, model: 'fixture-model' },
    };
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
    voiceTranscriptTagger: new VoiceTranscriptTagger(),
  }) as PersonaAdapter & { syncMessages(): void };
  readonly reporting = new TranscriptReporting();
  readonly emitted: Record<string, unknown>[] = [];
  readonly conversationLogs: string[] = [];
  lastStateMessages: ChatMessage[] = [];
  lastRunContextMessages: ChatMessage[] = [];
  /** Real stream extractor to run tokens through; identity when unset. */
  extractor: { processChunk(token: string, ctx: any): string; flushStream?(): string } | undefined;
  /** Deliver provider tool cards (ToolExecutor's bus messages) to this chat, as the app's message bus does. */
  routeToolCards = false;
  private readonly dispatcher = createMessageDispatcher();

  constructor() {
    onTestFinished(() => this.chat.dispose());
  }

  emit(data: Record<string, unknown>): void {
    this.emitted.push({ ...data });
    this.dispatcher.dispatch(this.context as any, 'fixture-agent', 'fixture-thread', { type: 'assistant_message', data } as any);
    this.adapter.syncMessages();
  }

  startTurn(id = 'fixture-user-turn'): void {
    this.context.messages.push({
      id, channelId: 'fixture-agent', threadId: 'fixture-thread', role: 'user', kind: 'text', content: 'Please check this.',
    });
    this.adapter.syncMessages();
  }

  /** One raw bus message (e.g. a `progress` tool card) delivered to the same dispatcher the chat uses. */
  dispatchRaw(message: { type: string; data: Record<string, unknown> }): void {
    this.dispatcher.dispatch(this.context as any, 'fixture-agent', 'fixture-thread', message as any);
    this.adapter.syncMessages();
  }

  async replay(events: Event[], responseText: string): Promise<void> {
    await this.replayProvider(new ScriptedProvider(events, responseText));
  }

  async replayProvider(provider: { getModel(): string; chatStream(messages: ProviderChatMessage[], callbacks: any): Promise<any> }, mode: 'text' | 'voice' = 'text'): Promise<any> {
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
    provider: { getModel(): string; chatStream(messages: ProviderChatMessage[], callbacks: any): Promise<any> },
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
      processChunk: (token: string) => fixture.extractor ? fixture.extractor.processChunk(token, {}) : token, processComplete() {},
      flushStream: () => fixture.extractor?.flushStream?.() ?? '',
    });
    node.voiceLog = () => {};
    node.recordedReplyAttribution = () => ({ model: 'fixture-model' });
    node.bumpStateVersion = () => {};
    node.wsChatMessage = async (_state: unknown, content: string, role: string, kind: string, extras: Record<string, unknown> = {}) => {
      fixture.emit({ content, role, kind, thread_id: 'fixture-thread', ...extras });
      return true;
    };
    if (this.routeToolCards) {
      // The real bus send is synchronous up to ipcRenderer.send; deliver the same way.
      vi.spyOn(node.toolExecutor, 'dispatchToWebSocket').mockImplementation(async(_connection: unknown, message: unknown) => {
        fixture.dispatchRaw(message as { type: string; data: Record<string, unknown> });
        return true;
      });
    }
    return node;
  }

  replyTexts(): string[] {
    return this.chat.messages.value.filter((message): message is Extract<Message, { kind: 'sulla' }> => message.kind === 'sulla').map(message => message.text);
  }

  displayedAssistantText(): string[] {
    return this.reporting.entries(this.chat.messages.value, 'info')
      .filter(entry => entry.kind === 'card' && (entry.message.kind === 'sulla' || entry.message.kind === 'streaming'))
      .map(entry => entry.kind === 'card' ? entry.message.text : '');
  }

  expectVisibleReplies(expected: string[]): void {
    const info = this.reporting.entries(this.chat.messages.value, 'info');
    const debug = this.reporting.entries(this.chat.messages.value, 'debug');
    const infoReplies = info.filter(entry => entry.kind === 'card' && entry.message.kind === 'sulla').map(entry => entry.kind === 'card' && entry.message.kind === 'sulla' ? entry.message.text : '');
    const detailedReplies = debug.filter(entry => entry.kind === 'card' && entry.message.kind === 'sulla').map(entry => entry.kind === 'card' && entry.message.kind === 'sulla' ? entry.message.text : '');
    expect(this.replyTexts()).toEqual(expected);
    expect(infoReplies).toEqual(expected);
    expect(detailedReplies).toEqual(expected);
    const rawSegments = this.context.messages.filter(message => message.kind === 'streaming');
    const segmentKeys = rawSegments.map(message => `${ message.replyStreamId ?? '' }:${ message.replySegment ?? 0 }`);
    expect(rawSegments.map(message => message.content.trim())).toEqual(expected);
    expect(rawSegments.every(message => typeof message.replyStreamId === 'string' && message.replyStreamId.length > 0)).toBe(true);
    expect(new Set(segmentKeys).size).toBe(rawSegments.length);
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

class ContainerReplayFixture {
  private ids = 0;
  private clock = 0;
  readonly stream: ContainerReplyStream;

  constructor(private readonly transcript: TranscriptFixture, clockStepMs = 100) {
    this.stream = new ContainerReplyStream(
      (content, kind, replyStreamId, replyDisposition, replySegment) => this.transcript.emit({
        content, role: 'assistant', kind, thread_id: 'fixture-thread',
        ...(replyStreamId ? { replyStreamId } : {}), ...(replyDisposition ? { replyDisposition } : {}),
        ...(replySegment !== undefined ? { replySegment } : {}),
      }),
      new StreamSegmentPolicy(() => `container-segment-${ ++this.ids }`),
      () => (this.clock += clockStepMs),
    );
  }

  replay(events: unknown[], outcome: ContainerRunOutcome = 'completed'): void {
    for (const event of events) this.stream.handleProviderEvent(event);
    this.stream.close(outcome);
  }
}

const claudeText = (text: string) => ({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } });
const claudeThinking = (thinking: string) => ({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking } } });
const claudeMessage = (type: 'message_start' | 'message_stop') => ({ type: 'stream_event', event: { type } });
const claudeToolUse = (id: string) => ({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'tool_use', id, name: 'Read' } } });
const claudeToolResult = (id: string) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id }] } });
const codexMessage = (text: string) => ({ type: 'item.completed', item: { id: `msg-${ text.length }`, type: 'agent_message', text } });
const codexCommand = (id: string) => ({ type: 'item.started', item: { id, type: 'command_execution', command: 'ls' } });

// risk: data accuracy — sub-agent tab forwarding follows the same bubble rules as the main chat.
it('keeps a container Claude reply in one bubble across message_stop and thinking, splitting only at tool work', () => {
  const fixture = new TranscriptFixture();
  new ContainerReplayFixture(fixture).replay([
    claudeMessage('message_start'), claudeText('First '), claudeText('message.'), claudeMessage('message_stop'),
    claudeThinking('Considering the next part'),
    claudeMessage('message_start'), claudeText('Second message.'), claudeMessage('message_stop'),
    claudeToolUse('tool-1'), claudeToolResult('tool-1'),
    claudeMessage('message_start'), claudeText('Answer after the tool.'), claudeMessage('message_stop'),
  ]);

  const segments = fixture.context.messages.filter(message => message.kind === 'streaming');
  expect(segments.map(message => message.content)).toEqual(['First message.\n\nSecond message.', 'Answer after the tool.']);
  expect(new Set(segments.map(message => message.replyStreamId)).size).toBe(2);
  expect(fixture.emitted.filter(message => message.kind === 'streaming_complete')).toHaveLength(2);
  expect(fixture.replyTexts()).toEqual(['First message.\n\nSecond message.', 'Answer after the tool.']);
});

// risk: data accuracy — container Codex agent_message items without tools are one reply; tools split it.
it('keeps container Codex agent_message items in one bubble and splits only at a command', () => {
  const fixture = new TranscriptFixture();
  new ContainerReplayFixture(fixture).replay([
    { type: 'thread.started' },
    codexMessage('First Codex message.'), codexMessage('Second Codex message.'),
    codexCommand('cmd-1'), codexCommand('cmd-2'),
    codexMessage('After the commands.'),
  ]);

  expect(fixture.replyTexts()).toEqual(['First Codex message.\n\nSecond Codex message.', 'After the commands.']);
  expect(fixture.emitted.filter(message => message.kind === 'streaming_complete')).toHaveLength(2);
  expect(fixture.context.messages.filter(message => message.kind === 'streaming' && !message.content.trim())).toHaveLength(0);
});

// risk: data accuracy — a stopped container run completes its partial bubble once, without empty bubbles.
it('completes a partial container bubble once on stop and creates none for tool-only runs', () => {
  const fixture = new TranscriptFixture();
  const container = new ContainerReplayFixture(fixture);
  container.replay([claudeToolUse('tool-1'), claudeToolResult('tool-1'), claudeText('Partial before stop.')], 'stopped');
  container.stream.close('stopped');

  expect(fixture.replyTexts()).toEqual(['Partial before stop.']);
  expect(fixture.emitted.filter(message => message.kind === 'streaming_complete')).toHaveLength(1);
});

// risk: data accuracy — a failed or stopped container run has no answer: its partial text stays
// interim (never 'final'); a completed run's last bubble is final. Once the run has ended, Brief's
// closed-turn fallback (BriefReplySelector) shows the stopped turn's last reply so the turn is never blank.
it('marks a container run’s last bubble final only when the run completed, interim when it failed or stopped', () => {
  const dispositions = (events: unknown[], outcome: ContainerRunOutcome) => {
    const fixture = new TranscriptFixture();
    new ContainerReplayFixture(fixture).replay(events, outcome);
    const brief = fixture.reporting.entries(fixture.chat.messages.value, 'fatal')
      .filter(entry => entry.kind === 'card' && entry.message.kind === 'sulla')
      .map(entry => entry.kind === 'card' && entry.message.kind === 'sulla' ? entry.message.text : '');
    return {
      bubbles: fixture.context.messages.filter(message => message.kind === 'streaming').map(message => [message.content, message.replyDisposition]),
      closures: fixture.emitted.filter(message => message.kind === 'streaming_complete').map(message => message.replyDisposition),
      brief,
    };
  };
  const textOnly = [claudeText('Partial answer.')];
  const afterToolSplit = [claudeText('Checking the logs.'), claudeToolUse('tool-1'), claudeToolResult('tool-1')];

  expect(dispositions(textOnly, 'completed')).toEqual({ bubbles: [['Partial answer.', 'final']], closures: ['final'], brief: ['Partial answer.'] });
  for (const outcome of ['failed', 'stopped'] as const) {
    expect(dispositions(textOnly, outcome)).toEqual({ bubbles: [['Partial answer.', 'interim']], closures: ['interim'], brief: ['Partial answer.'] });
    expect(dispositions(afterToolSplit, outcome)).toEqual({ bubbles: [['Checking the logs.', 'interim']], closures: ['interim'], brief: ['Checking the logs.'] });
  }
});

// risk: data accuracy — a stopped container run marks its last visible bubble final exactly once.
it('marks container pre-tool narration interim and the run’s last visible bubble final, so Brief shows only the answer', () => {
  const answered = new TranscriptFixture();
  new ContainerReplayFixture(answered).replay([
    claudeMessage('message_start'), claudeText('Looking at the file.'), claudeMessage('message_stop'),
    claudeToolUse('tool-1'), claudeToolResult('tool-1'),
    claudeMessage('message_start'), claudeText('First part.'), claudeMessage('message_stop'),
    claudeThinking('Weighing the second part'),
    claudeMessage('message_start'), claudeText('Second part.'), claudeMessage('message_stop'),
  ]);
  expect(answered.context.messages.filter(message => message.kind === 'streaming').map(message => [message.content, message.replyDisposition]))
    .toEqual([['Looking at the file.', 'interim'], ['First part.\n\nSecond part.', 'final']]);
  const brief = (fixture: TranscriptFixture) => fixture.reporting.entries(fixture.chat.messages.value, 'fatal')
    .filter(entry => entry.kind === 'card' && entry.message.kind === 'sulla')
    .map(entry => entry.kind === 'card' && entry.message.kind === 'sulla' ? entry.message.text : '');
  expect(brief(answered)).toEqual(['First part.\n\nSecond part.']);

  // A run that ends on tool work still ends its answer: the last visible bubble becomes final.
  const endedOnTool = new TranscriptFixture();
  new ContainerReplayFixture(endedOnTool).replay([claudeText('Only narration.'), claudeToolUse('tool-2'), claudeToolResult('tool-2')]);
  expect(endedOnTool.context.messages.filter(message => message.kind === 'streaming').map(message => message.replyDisposition)).toEqual(['final']);
  expect(endedOnTool.emitted.filter(message => message.kind === 'streaming_complete').map(message => message.replyDisposition))
    .toEqual(['interim', 'final']);
  expect(brief(endedOnTool)).toEqual(['Only narration.']);
});

// risk: data accuracy — a container message's throttled tail must reach the chat at message_stop,
// not wait for (or be lost by) container cleanup.
it('shows the whole container Claude message at message_stop when its deltas arrive inside one throttle window', () => {
  const fixture = new TranscriptFixture();
  // Every event lands 10 ms after the last: inside the 50 ms window, so no delta flushes on its own.
  const container = new ContainerReplayFixture(fixture, 10);
  for (const event of [claudeMessage('message_start'), claudeText('The job '), claudeText('finished. '), claudeText('Done.'), claudeMessage('message_stop')]) {
    container.stream.handleProviderEvent(event);
  }

  // Before close(): the bubble already holds the full message.
  expect(fixture.context.messages.filter(message => message.kind === 'streaming').map(message => message.content))
    .toEqual(['The job finished. Done.']);

  container.stream.handleProviderEvent({ type: 'result', subtype: 'success' });
  container.stream.close('completed');
  expect(fixture.replyTexts()).toEqual(['The job finished. Done.']);
});

// risk: data accuracy — one continuous reply (provider message boundaries, status and thinking
// activity) must stay ONE bubble marked final, so Brief shows the whole answer instead of its tail.
it('keeps a continuous reply across provider boundaries, status and thinking in one final bubble shown in full in Brief', async() => {
  const fixture = new TranscriptFixture();
  const parts = ['Here is the plan.', 'Step one is to read the config.', 'Step two is to ship it.'];
  const full = parts.join('\n\n');
  await fixture.replayAgentProvider({
    getModel: () => 'fixture-model',
    async chatStream(_messages, callbacks) {
      const stream = new ClaudeAssistantMessageStream(callbacks);
      stream.onStreamEvent('message_start');
      callbacks.onToken(parts[0]); stream.noteText(0, parts[0]);
      stream.onStreamEvent('message_stop');
      callbacks.onActivity('Calling the model', 'status');
      callbacks.onActivity('💭 Considering the second step', 'status');
      stream.onStreamEvent('message_start');
      callbacks.onToken(parts[1]); stream.noteText(0, parts[1]);
      stream.onStreamEvent('message_stop');
      callbacks.onActivity('💭 Considering the last step', 'status');
      stream.onStreamEvent('message_start');
      callbacks.onToken(parts[2]); stream.noteText(0, parts[2]);
      stream.onStreamEvent('message_stop');
      return { content: full, metadata: { model: 'fixture-model' } };
    },
  }, 'done');

  const bubbles = fixture.context.messages.filter(message => message.kind === 'streaming');
  expect(bubbles.map(message => message.content)).toEqual([full]);
  expect(bubbles[0]).toMatchObject({ replyDisposition: 'final', agentReporting: 'brief', replySegment: 0 });
  expect(fixture.emitted.filter(message => message.kind === 'streaming_complete').map(message => message.replyDisposition))
    .toEqual(['final']);
  const repliesAt = (level: 'fatal' | 'info' | 'debug') => fixture.reporting.entries(fixture.chat.messages.value, level)
    .filter(entry => entry.kind === 'card' && entry.message.kind === 'sulla')
    .map(entry => entry.kind === 'card' && entry.message.kind === 'sulla' ? entry.message.text : '');
  expect(repliesAt('fatal')).toEqual([full]);
  expect(repliesAt('info')).toEqual([full]);
  // The thinking rows ended when text resumed in the same bubble.
  expect(fixture.context.messages.filter(message => message.kind === 'thinking').every(message => (message as any)._completed)).toBe(true);
});

// risk: data accuracy — visible tool work is the only split: text before it is interim, the answer after it is a new final bubble.
it('splits a reply only at visible tool work, marking the text before it interim and the new bubble after it final', async() => {
  const fixture = new TranscriptFixture();
  const before = 'Let me check the logs.\n\nStarting with the newest file.';
  const after = 'The logs show the job finished.';
  await fixture.replayAgentProvider({
    getModel: () => 'fixture-model',
    async chatStream(_messages, callbacks) {
      callbacks.onToken('Let me check the logs.');
      callbacks.onMessageBoundary();
      callbacks.onActivity('💭 Picking a file', 'status');
      callbacks.onToken('Starting with the newest file.');
      callbacks.onToolStarted({ toolUseId: 'tool-1', toolName: 'Read', input: { file_path: 'job.log' } });
      callbacks.onToolEvent({ toolUseId: 'tool-1', toolName: 'Read', resultChars: 12 });
      callbacks.onToken(after);
      return { content: `${ before }\n\n${ after }`, metadata: { model: 'fixture-model' } };
    },
  }, 'done');

  const bubbles = fixture.context.messages.filter(message => message.kind === 'streaming');
  expect(bubbles.map(message => [message.content, message.replySegment, message.replyDisposition]))
    .toEqual([[before, 0, 'interim'], [after, 1, 'final']]);
  const repliesAt = (level: 'fatal' | 'info') => fixture.reporting.entries(fixture.chat.messages.value, level)
    .filter(entry => entry.kind === 'card' && entry.message.kind === 'sulla')
    .map(entry => entry.kind === 'card' && entry.message.kind === 'sulla' ? entry.message.text : '');
  expect(repliesAt('fatal')).toEqual([after]);
  expect(repliesAt('info')).toEqual([before, after]);
});

// risk: data accuracy — final model attribution reaches every bubble of one provider call.
it('applies the final reported model to every segment of a split provider call', async() => {
  const fixture = new TranscriptFixture();
  await fixture.replayProvider({
    getModel: () => 'fixture-model',
    async chatStream(_messages, callbacks) {
      callbacks.onToken('Before the tool.');
      callbacks.onToolStarted({ toolUseId: 'tool-1', toolName: 'Read' });
      callbacks.onToken('After the tool.');
      return { content: 'Before the tool.After the tool.', metadata: { model: 'reported-model' } };
    },
  });

  const segments = fixture.context.messages.filter(message => message.kind === 'streaming');
  expect(segments.map(message => message.content)).toEqual(['Before the tool.', 'After the tool.']);
  expect(new Set(segments.map(message => message.replyStreamId)).size).toBe(1);
  expect(segments.map(message => message.replySegment)).toEqual([0, 1]);
  const final = fixture.emitted.filter(message => message.kind === 'streaming_complete').at(-1)!;
  expect(final).toMatchObject({ replyStreamId: segments[1].replyStreamId });
  expect(final).not.toHaveProperty('priorReplyStreamIds');

  // The stable call id lets the final sentinel attribute the model to every numbered segment.
  fixture.emit({ kind: 'streaming_complete', role: 'assistant', replyStreamId: final.replyStreamId, reportedModel: 'reported-model' });
  expect(segments.map(message => fixture.context.messages.find(item => item.id === message.id)?.replyAttribution?.model))
    .toEqual(['reported-model', 'reported-model']);
});

// risk: reporting accuracy — DONE/BLOCKED keeps all segments visible but classifies only the last.
it('classifies only the last DONE segment: Brief shows only it, Standard and Detailed keep every reply', async() => {
  const fixture = new TranscriptFixture();
  const first = 'The handoff is complete.';
  const last = 'Everything is ready.';
  const reply = `${ first } ${ last }`;
  await fixture.replayAgentProvider({
    getModel: () => 'fixture-model',
    async chatStream(_messages, callbacks) {
      callbacks.onToken(first);
      callbacks.onActivity('Checking the result', 'tool');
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
    .filter(entry => entry.kind === 'card' && entry.message.kind === 'sulla').map(entry => entry.kind === 'card' && entry.message.kind === 'sulla' ? entry.message.text : '');
  const standard = fixture.reporting.entries(fixture.chat.messages.value, 'info')
    .filter(entry => entry.kind === 'card' && entry.message.kind === 'sulla').map(entry => entry.kind === 'card' && entry.message.kind === 'sulla' ? entry.message.text : '');
  const detailed = fixture.reporting.entries(fixture.chat.messages.value, 'debug')
    .filter(entry => entry.kind === 'card' && entry.message.kind === 'sulla').map(entry => entry.kind === 'card' && entry.message.kind === 'sulla' ? entry.message.text : '');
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
      callbacks.onActivity('Checking the first item', 'tool');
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
    .filter(entry => entry.kind === 'card' && entry.message.kind === 'sulla').map(entry => entry.kind === 'card' && entry.message.kind === 'sulla' ? entry.message.text : '');
  const standard = fixture.reporting.entries(fixture.chat.messages.value, 'info')
    .filter(entry => entry.kind === 'card' && entry.message.kind === 'sulla').map(entry => entry.kind === 'card' && entry.message.kind === 'sulla' ? entry.message.text : '');
  const detailed = fixture.reporting.entries(fixture.chat.messages.value, 'debug')
    .filter(entry => entry.kind === 'card' && entry.message.kind === 'sulla').map(entry => entry.kind === 'card' && entry.message.kind === 'sulla' ? entry.message.text : '');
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
  expect(segments.map(message => message.replySegment)).toEqual([0, 1]);
  const repliesAt = (level: 'fatal' | 'info' | 'debug') => fixture.reporting.entries(fixture.chat.messages.value, level)
    .filter(entry => entry.kind === 'card' && entry.message.kind === 'sulla')
    .map(entry => entry.kind === 'card' && entry.message.kind === 'sulla' ? entry.message.text : '');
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

// risk: data accuracy — provider message/thinking events must not split continuous assistant prose.
it('keeps Claude message_start/message_stop pairs and thinking in one paragraph-spaced reply', async() => {
  const fixture = new TranscriptFixture();
  const first = 'First assistant message.';
  const second = 'Second assistant message.';
  const third = 'Third assistant message.';
  await fixture.replay([
    { type: 'message-start' },
    { type: 'token', text: first },
    { type: 'message-boundary' },
    { type: 'token', text: '\n\n' },
    { type: 'activity', text: 'Thinking about the next message…', reportingActivity: 'status' },
    { type: 'message-start' },
    { type: 'token', text: second },
    { type: 'message-boundary' },
    { type: 'activity', text: 'Considering the final point…', reportingActivity: 'status' },
    { type: 'message-start' },
    { type: 'token', text: third },
    { type: 'message-boundary' },
  ], `${ first }\n\n${ second }\n\n${ third }`);
  fixture.expectVisibleReplies([`${ first }\n\n${ second }\n\n${ third }`]);
});

// risk: data accuracy — OpenAI-compatible API deltas and status activity stay in one streamed reply.
it('keeps default/API streaming deltas in one bubble across status activity', async() => {
  const fixture = new TranscriptFixture();
  const { reply } = await fixture.replayProvider(new DefaultApiStreamingProvider());

  expect(reply.content).toBe('Default API stream continues.');
  fixture.expectVisibleReplies(['Default API stream continues.']);
});

// risk: transcript continuity — segments in one reply need paragraph spacing without
// adding a gap before a distinct reply from a later provider call.
it('keeps provider message boundaries in one paragraph-spaced bubble but separates later calls', async() => {
  const fixture = new TranscriptFixture();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
  onTestFinished(() => clock.mockRestore());
  const first = 'First assistant message.';
  const second = 'Second assistant message.';
  await fixture.replayProvider({
    getModel: () => 'fixture-model',
    async chatStream(_messages, callbacks) {
      callbacks.onToken(first);
      callbacks.onMessageBoundary();
      clock.mockReturnValue(1100);
      callbacks.onToken(second);
      return { content: `${ first }\n\n${ second }`, metadata: { model: 'fixture-model' } };
    },
  });

  const sameCall = fixture.context.messages.filter(message => message.kind === 'streaming');
  expect(sameCall.map(message => message.content)).toEqual([`${ first }\n\n${ second }`]);
  expect(sameCall.every(message => typeof message.replyStreamId === 'string' && message.replyStreamId.length > 0)).toBe(true);
  expect(new Set(sameCall.map(message => message.replyStreamId)).size).toBe(1);
  expect(fixture.replyTexts()).toEqual([`${ first }\n\n${ second }`]);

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
  expect(allSegments[1].replyStreamId).not.toBe(allSegments[0].replyStreamId);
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

// risk: data accuracy — Codex item completions without tools are provider boundaries, not bubble boundaries.
it('keeps multiple Codex agent_message items in one paragraph-spaced reply', async() => {
  const fixture = new TranscriptFixture();
  await fixture.replayProvider({
    getModel: () => 'fixture-model',
    async chatStream(_messages, callbacks) {
      const stream = new CodexAssistantMessageStream(callbacks);
      stream.appendDelta('First Codex message.');
      stream.completeAgentMessage('First Codex message.', () => {});
      stream.appendDelta('Second Codex message.');
      stream.completeAgentMessage('Second Codex message.', () => {});
      stream.appendDelta('Third Codex message.');
      stream.completeAgentMessage('Third Codex message.', () => {});
      expect(stream.text).toBe('First Codex message.\n\nSecond Codex message.\n\nThird Codex message.');
      return { content: stream.text, metadata: { model: 'fixture-model' } };
    },
  });
  fixture.expectVisibleReplies(['First Codex message.\n\nSecond Codex message.\n\nThird Codex message.']);
});

// risk: data accuracy — repeated tool activity with no narration must not create empty streamed replies.
it('does not create empty reply bubbles or completion sentinels for rapid tool calls', async() => {
  const fixture = new TranscriptFixture();
  await fixture.replayProvider({
    getModel: () => 'fixture-model',
    async chatStream(_messages, callbacks) {
      callbacks.onActivity('Using the first tool', 'tool');
      callbacks.onToolStarted({ toolUseId: 'tool-1', toolName: 'Read' });
      callbacks.onToolEvent({ toolUseId: 'tool-1', toolName: 'Read', result: 'ok', resultChars: 2 });
      callbacks.onActivity('Using the second tool', 'tool');
      callbacks.onToolStarted({ toolUseId: 'tool-2', toolName: 'Search' });
      callbacks.onToolEvent({ toolUseId: 'tool-2', toolName: 'Search', result: 'ok', resultChars: 2 });
      return { content: '', metadata: { model: 'fixture-model' } };
    },
  });

  expect(fixture.context.messages.filter(message => message.kind === 'streaming')).toHaveLength(0);
  expect(fixture.emitted.filter(message => message.kind === 'streaming_complete')).toHaveLength(0);
  expect(fixture.replyTexts()).toEqual([]);
});

// risk: data accuracy — a provider error/stop closes the partial visible reply once without replay.
it('completes a partial streamed bubble exactly once when the provider errors mid-stream', async() => {
  const fixture = new TranscriptFixture();
  await expect(fixture.replayProvider({
    getModel: () => 'fixture-model',
    async chatStream(_messages, callbacks) {
      callbacks.onToken('Partial answer before stop.');
      throw new Error('fixture provider stopped');
    },
  })).rejects.toThrow('fixture provider stopped');

  const segments = fixture.context.messages.filter(message => message.kind === 'streaming');
  const completions = fixture.emitted.filter(message => message.kind === 'streaming_complete');
  expect(segments).toHaveLength(1);
  expect(segments[0]).toMatchObject({ content: 'Partial answer before stop.', _completed: true });
  expect(completions).toHaveLength(1);
  expect(completions[0].replyStreamId).toBe(segments[0].replyStreamId);
  expect(fixture.replyTexts()).toEqual(['Partial answer before stop.']);
});

// risk: data accuracy — a stopped, aborted or failed call has no answer: its partial text stays
// interim (with or without a tool split), never 'final'. After the run ends, Brief shows it only
// as the closed turn's fallback reply, so a stopped turn is not blank.
it('leaves partial text interim when the provider stops or errors, with or without a tool split', async() => {
  const run = async(splitByTool: boolean) => {
    const fixture = new TranscriptFixture();
    await expect(fixture.replayProvider({
      getModel: () => 'fixture-model',
      async chatStream(_messages, callbacks) {
        callbacks.onToken('I will check the logs.');
        if (splitByTool) callbacks.onToolStarted({ toolUseId: 'tool-1', toolName: 'Read', input: { file_path: 'job.log' } });
        throw new Error('fixture provider aborted');
      },
    })).rejects.toThrow('fixture provider aborted');
    const brief = fixture.reporting.entries(fixture.chat.messages.value, 'fatal')
      .filter(entry => entry.kind === 'card' && entry.message.kind === 'sulla')
      .map(entry => entry.kind === 'card' && entry.message.kind === 'sulla' ? entry.message.text : '');
    return {
      bubbles: fixture.context.messages.filter(message => message.kind === 'streaming').map(message => [message.content, message.replyDisposition, (message as any)._completed]),
      closures: fixture.emitted.filter(message => message.kind === 'streaming_complete').map(message => message.replyDisposition),
      brief,
      replies: fixture.replyTexts(),
    };
  };

  for (const splitByTool of [false, true]) {
    expect(await run(splitByTool)).toEqual({
      bubbles: [['I will check the logs.', 'interim', true]],
      closures: ['interim'],
      brief: ['I will check the logs.'],
      replies: ['I will check the logs.'],
    });
  }
});

// risk: data accuracy — a paragraph break after a provider boundary must survive a first token the
// channel-tag extractor holds back (a leading '<').
it('keeps the paragraph break when the next message starts with a token the extractor holds back', async() => {
  const fixture = new TranscriptFixture();
  fixture.extractor = new ChannelTagExtractor();
  await fixture.replayProvider({
    getModel: () => 'fixture-model',
    async chatStream(_messages, callbacks) {
      callbacks.onToken('Checked the config.');
      callbacks.onMessageBoundary();
      callbacks.onToken('<');
      callbacks.onToken('3 retries remain.');
      return { content: 'Checked the config.\n\n<3 retries remain.', metadata: { model: 'fixture-model' } };
    },
  });

  expect(fixture.replyTexts()).toEqual(['Checked the config.\n\n<3 retries remain.']);
});

// risk: data accuracy — what is persisted (and shown after reload) must equal the live bubble:
// tool-free consecutive Claude messages are paragraph-spaced, not glued.
it('persists tool-free consecutive Claude messages with the same paragraph break the live bubble shows', async() => {
  const fixture = new TranscriptFixture();
  const service = Object.create(ClaudeCodeService.prototype) as any;
  service.diagnostics = new ModelCliErrorDiagnostics(() => {});
  service.getModel = () => 'fixture-model';
  service.recordMeterableTokens = async() => {};
  service.usageEventId = () => 'fixture-usage';
  service.runClaude = async(_messages: ChatMessage[], callbacks: any) => {
    const stream = new ClaudeAssistantMessageStream(callbacks);
    for (const text of ['First message.', 'Second message.']) {
      stream.onStreamEvent('message_start');
      callbacks.onToken(text);
      stream.noteText(0, text);
      stream.onStreamEvent('message_stop');
    }
    return { text: 'First message.Second message.', usage: {}, reportedModel: 'fixture-model' };
  };

  const { returned } = await fixture.replayAgentProvider(service);

  const live = 'First message.\n\nSecond message.';
  expect(fixture.replyTexts()).toEqual([live]);
  expect(fixture.lastStateMessages.filter(message => message.role === 'assistant').map(message => message.content)).toEqual([live]);
  expect(fixture.conversationLogs).toEqual([live]);
  expect(returned).toBe(live);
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
it('marks container narration interim and only the answer final after a successful run; a stopped run keeps its output interim', () => {
  const briefOf = (fixture: TranscriptFixture) => fixture.reporting.entries(fixture.chat.messages.value, 'fatal')
    .filter(entry => entry.kind === 'card' && entry.message.kind === 'sulla')
    .map(entry => entry.kind === 'card' && entry.message.kind === 'sulla' ? entry.message.text : '');
  const success = new TranscriptFixture();
  new ContainerReplayFixture(success).replay([
    codexMessage('Container narration.'), codexCommand('cmd-1'), codexMessage('Container final answer.'),
  ]);
  const completed = success.chat.messages.value.filter((message): message is Extract<Message, { kind: 'sulla' }> => message.kind === 'sulla');
  expect(completed.map(message => [message.text, message.replyDisposition]))
    .toEqual([['Container narration.', 'interim'], ['Container final answer.', 'final']]);
  expect(briefOf(success)).toEqual(['Container final answer.']);

  const stopped = new TranscriptFixture();
  new ContainerReplayFixture(stopped).replay([codexMessage('Stopped container output.')], 'stopped');
  const stoppedReply = stopped.chat.messages.value.find((message): message is Extract<Message, { kind: 'sulla' }> =>
    message.kind === 'sulla' && message.text === 'Stopped container output.');
  expect(stoppedReply?.replyDisposition).toBe('interim');
  // A closed turn with no final answer keeps its last reply in Brief (legacy fallback), never blank.
  expect(briefOf(stopped)).toEqual(['Stopped container output.']);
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
  const service = new CodexService() as any;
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

// risk: user-facing accuracy — a standalone final may be a second provider call in the same human turn,
// and must not repeat narration already shown in live segments.
it.each([
  {
    scenario: 'a final summary repeats multiple narration segments',
    segments: ['I checked the config.', 'The validation passed.'],
    summary: 'Summary: the configuration is valid and the deployment can proceed without additional changes.',
  },
  {
    scenario: 'the final answer is much longer than its streamed prefix',
    segments: ['Run:'],
    summary: 'The install command completed successfully, all tests passed, and the generated report is ready to review.',
  },
])('keeps the immutable final and hides only contained interim segments when $scenario', ({ segments, summary }) => {
  const fixture = new TranscriptFixture();
  fixture.startTurn();
  segments.forEach((content, replySegment) => {
    const replyStreamId = `provider-call-${ replySegment }`;
    fixture.emit({ content, role: 'assistant', kind: 'streaming', replyStreamId, replyRunId: 'logical-run', replySegment });
    fixture.emit({ content: '', role: 'assistant', kind: 'streaming_complete', replyStreamId, replyRunId: 'logical-run', replySegment, replyDisposition: 'interim' });
  });
  const final = `${ segments.join('\n\n') }\n\n${ summary }`;

  fixture.emit({ content: final, role: 'assistant', kind: 'text', standaloneReply: true, replyRunId: 'logical-run', agentReporting: 'brief', replyDisposition: 'final' });

  expect(fixture.displayedAssistantText().join('\n\n')).toBe(final);
  expect(fixture.context.messages.filter(message => message.kind === 'streaming').every(message => message.transcriptHidden)).toBe(true);
  expect(fixture.context.messages.find(message => message.role === 'assistant' && message.kind === 'text')?.content).toBe(final);
  expect(fixture.reporting.entries(fixture.chat.messages.value, 'fatal').filter(entry => entry.kind === 'card' && entry.message.kind === 'sulla').map(entry => entry.kind === 'card' && entry.message.kind === 'sulla' ? entry.message.text : '')).toEqual([final]);
});

// risk: user-facing accuracy — duplicate adjacent narration bubbles from one turn should appear once.
it('keeps identical stream segments as separate occurrences without a matching final', () => {
  const fixture = new TranscriptFixture();
  fixture.startTurn();
  const content = 'I am checking the logs now.';
  fixture.emit({ content, role: 'assistant', kind: 'streaming', replyStreamId: 'provider-call', replySegment: 0 });
  fixture.emit({ content: '', role: 'assistant', kind: 'streaming_complete', replyStreamId: 'provider-call', replySegment: 0, replyDisposition: 'interim' });
  fixture.emit({ content, role: 'assistant', kind: 'streaming', replyStreamId: 'provider-call', replySegment: 1 });

  expect(fixture.displayedAssistantText()).toEqual([content, content]);
});

// risk: user-facing accuracy — turn-local prefix reconciliation must not drop a different final message.
it('keeps a distinct final message beside same-turn narration', () => {
  const fixture = new TranscriptFixture();
  fixture.startTurn();
  const narration = 'I am checking the logs now.';
  const final = 'The logs show the job failed because the config is missing.';
  fixture.emit({ content: narration, role: 'assistant', kind: 'streaming', replyStreamId: 'provider-call', replySegment: 0 });
  fixture.emit({ content: '', role: 'assistant', kind: 'streaming_complete', replyStreamId: 'provider-call', replySegment: 0, replyDisposition: 'interim' });

  fixture.emit({ content: final, role: 'assistant', kind: 'text', standaloneReply: true });

  expect(fixture.displayedAssistantText()).toEqual([narration, final]);
});

// risk: user-facing accuracy — deterministic reconciliation must keep the existing protocol-wrapper stripping.
it('strips AGENT_DONE around a final that extends streamed text', () => {
  const fixture = new TranscriptFixture();
  fixture.startTurn();
  const prefix = '**The fix is complete.**';
  const final = `${ prefix }\n\nThe targeted checks passed.\n\nRun \`npm test\`.`;
  fixture.emit({ content: prefix, role: 'assistant', kind: 'streaming', replyStreamId: 'provider-call', replySegment: 0 });
  fixture.emit({ content: '', role: 'assistant', kind: 'streaming_complete', replyStreamId: 'provider-call', replySegment: 0, replyDisposition: 'interim' });

  fixture.emit({ content: `<AGENT_DONE>${ final }</AGENT_DONE>`, role: 'assistant', kind: 'text', standaloneReply: true });

  expect(fixture.displayedAssistantText()).toEqual([final]);
  expect(fixture.displayedAssistantText().join(' ')).not.toContain('<AGENT_DONE>');
});

// risk: user-facing accuracy — a late update may change a hidden segment, never the authoritative final.
it('keeps the final immutable after a late packet, and unhides the segment if it adds unmatched text', () => {
  const fixture = new TranscriptFixture();
  fixture.startTurn();
  const stream = { replyStreamId: 'provider-call', replyRunId: 'logical-run', replySegment: 0 };
  fixture.emit({ content: 'Run:', role: 'assistant', kind: 'streaming', ...stream });
  fixture.emit({ content: '', role: 'assistant', kind: 'streaming_complete', ...stream, replyDisposition: 'interim' });
  const final = 'Run: all checks passed.';
  fixture.emit({ content: final, role: 'assistant', kind: 'text', ...stream, standaloneReply: true, agentReporting: 'brief', replyDisposition: 'final' });
  fixture.emit({ content: 'Run:', role: 'assistant', kind: 'streaming', ...stream });

  expect(fixture.context.messages.find(message => message.role === 'assistant' && message.kind === 'text')?.content).toBe(final);
  expect(fixture.context.messages.find(message => message.kind === 'streaming')).toMatchObject({ content: 'Run:', transcriptHidden: true });
  expect(fixture.displayedAssistantText()).toEqual([final]);

  fixture.emit({ content: 'Run: check failed', role: 'assistant', kind: 'streaming', ...stream });
  expect(fixture.context.messages.find(message => message.role === 'assistant' && message.kind === 'text')?.content).toBe(final);
  expect(fixture.context.messages.find(message => message.kind === 'streaming')).toMatchObject({ content: 'Run: check failed', transcriptHidden: false });
  expect(fixture.displayedAssistantText()).toEqual(['Run: check failed', final]);
});

// risk: user-facing accuracy — packet boundaries do not affect full-text containment.
it('hides a packet-split interim segment only after its full text is contained in the final', () => {
  const fixture = new TranscriptFixture();
  fixture.startTurn();
  const stream = { replyStreamId: 'packet-call', replyRunId: 'logical-run', replySegment: 0 };
  fixture.emit({ content: 'Check', role: 'assistant', kind: 'streaming', ...stream });
  fixture.emit({ content: 'Checking now.', role: 'assistant', kind: 'streaming', ...stream });
  fixture.emit({ content: '', role: 'assistant', kind: 'streaming_complete', ...stream, replyDisposition: 'interim' });
  const final = 'Checking now. Summary: ready.';
  fixture.emit({ content: final, role: 'assistant', kind: 'text', ...stream, standaloneReply: true });

  expect(fixture.context.messages.find(message => message.kind === 'streaming')).toMatchObject({ content: 'Checking now.', transcriptHidden: true });
  expect(fixture.displayedAssistantText()).toEqual([final]);
});

// risk: speaker and message boundaries, not matching text, decide whether a live segment can hide.
it('keeps standalone occurrences around tool work and text from a different speaker', () => {
  const fixture = new TranscriptFixture();
  fixture.startTurn();
  fixture.emit({ content: 'Passed.', role: 'assistant', kind: 'text', standaloneReply: true });
  fixture.dispatchRaw({ type: 'progress', data: { phase: 'tool_call', toolRunId: 'between', toolName: 'exec', args: { command: 'true' } } });
  fixture.emit({ content: 'Passed.', role: 'assistant', kind: 'text', standaloneReply: true });
  fixture.emit({ content: 'Ready to deploy.', role: 'assistant', kind: 'streaming', replyStreamId: 'speaker-a', replyRunId: 'same-turn', replySegment: 0, replyAttribution: { agent: 'Deploy Agent' } });
  fixture.emit({ content: '', role: 'assistant', kind: 'streaming_complete', replyStreamId: 'speaker-a', replyRunId: 'same-turn', replySegment: 0, replyDisposition: 'interim' });
  fixture.emit({ content: 'Ready', role: 'assistant', kind: 'text', standaloneReply: true, replyRunId: 'same-turn', replyAttribution: { agent: 'Review Agent' } });
  fixture.emit({ content: 'Agreed.', role: 'assistant', kind: 'text', standaloneReply: true, replyAttribution: { agent: 'Research Agent' } });
  fixture.emit({ content: 'Agreed.', role: 'assistant', kind: 'text', standaloneReply: true, replyAttribution: { agent: 'Build Agent' } });

  expect(fixture.displayedAssistantText()).toEqual(['Passed.', 'Passed.', 'Ready to deploy.', 'Ready', 'Agreed.', 'Agreed.']);
  expect(fixture.context.messages.filter(message => message.kind === 'streaming').every(message => !message.transcriptHidden)).toBe(true);
});

// risk: persisted turns keep all finals and apply the same strict interim-only suppression.
it('restores an interim segment hidden beside its immutable final', () => {
  const fixture = new TranscriptFixture();
  fixture.dispatchRaw({ type: 'thread_restored', data: { messages: [
    { id: 'restored-user', role: 'user', kind: 'user', content: 'Check this.' },
    { id: 'restored-stream', role: 'assistant', kind: 'streaming', content: 'Narration.', replyStreamId: 'restored-call', replyRunId: 'restored-run', replySegment: 0, replyDisposition: 'interim', replyAttribution: { agent: 'Build Agent' } },
    { id: 'restored-final', role: 'assistant', kind: 'text', content: 'Narration. Summary: complete.', replyStreamId: 'restored-call', replyRunId: 'restored-run', replyDisposition: 'final', agentReporting: 'brief', replyAttribution: { agent: 'Build Agent' } },
  ] } });

  expect(fixture.context.messages.find(message => message.id === 'restored-stream')).toMatchObject({ transcriptHidden: true });
  expect(fixture.context.messages.find(message => message.id === 'restored-final')?.content).toBe('Narration. Summary: complete.');
  expect(fixture.displayedAssistantText()).toEqual(['Narration. Summary: complete.']);
  expect(fixture.reporting.entries(fixture.chat.messages.value, 'fatal').filter(entry => entry.kind === 'card' && entry.message.kind === 'sulla')).toHaveLength(1);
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

// risk: data accuracy — Claude Code hands BaseNode every line of one stdout chunk synchronously, while
// ProviderToolTranscript sends the tool card a microtask later. The card then lands between two chunks
// of the answer bubble and seals it; the answer's next chunk must update that bubble, never add a copy.
it('shows the answer once when its tool card arrives after the answer bubble opened', async() => {
  const fixture = new TranscriptFixture();
  fixture.routeToolCards = true;
  const before = 'Let me check the logs.';
  const after = 'The logs show the job finished at 10:42 with no errors.';
  await fixture.replayAgentProvider({
    getModel: () => 'fixture-model',
    async chatStream(_messages, callbacks) {
      // One stdout chunk: text, tool_use, tool_result and the next message, with no await in between.
      callbacks.onToken(before);
      callbacks.onToolStarted({ toolUseId: 'toolu_1', toolName: 'Read', input: { file_path: 'logs/job.log' } });
      callbacks.onToolEvent({ toolUseId: 'toolu_1', toolName: 'Read', input: { file_path: 'logs/job.log' }, result: 'exit 0', resultChars: 6 });
      callbacks.onToken(after);
      return { content: `${ before }\n\n${ after }`, metadata: { model: 'fixture-model' } };
    },
  }, 'done');

  const replyRows = fixture.context.messages.filter(message => message.kind === 'streaming');
  expect(fixture.context.messages.some(message => message.kind === 'tool')).toBe(true);
  expect(replyRows.map(message => [message.content, message.replySegment])).toEqual([[before, 0], [after, 1]]);
  expect(fixture.replyTexts()).toEqual([before, after]);
  const repliesAt = (level: 'fatal' | 'info' | 'debug') => fixture.reporting.entries(fixture.chat.messages.value, level)
    .filter(entry => entry.kind === 'card' && entry.message.kind === 'sulla')
    .map(entry => entry.kind === 'card' && entry.message.kind === 'sulla' ? entry.message.text : '');
  expect(repliesAt('fatal')).toEqual([after]);
  expect(repliesAt('info')).toEqual([before, after]);
  expect(repliesAt('debug')).toEqual([before, after]);
});

// risk: data accuracy — a container reply bubble is identified by its segment id alone. Another tool card
// on the same chat (the parent's or a sibling's) can seal it mid-message; its later chunks still update it.
it('keeps a container reply in one bubble when an unrelated tool card seals it mid-message', () => {
  const fixture = new TranscriptFixture();
  const container = new ContainerReplayFixture(fixture);
  container.stream.handleProviderEvent(claudeMessage('message_start'));
  container.stream.handleProviderEvent(claudeText('The job '));
  fixture.dispatchRaw({ type: 'progress', data: { phase: 'tool_call', toolRunId: 'parent-tool-1', toolName: 'exec', args: {}, thread_id: 'fixture-thread' } });
  container.stream.handleProviderEvent(claudeText('finished.'));
  container.stream.handleProviderEvent(claudeMessage('message_stop'));
  container.stream.close('completed');

  expect(fixture.context.messages.filter(message => message.kind === 'streaming').map(message => message.content)).toEqual(['The job finished.']);
  expect(fixture.replyTexts()).toEqual(['The job finished.']);
});
