// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import '../../Support/TestHomeEnv';

import Module from 'node:module';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { AgentNode } from '../../../nodes/AgentNode';
import { routingRetryDelays } from '../../../nodes/BaseNode';
import { TimedOut } from '../../../languagemodels/failures';
import { SullaSettingsModel } from '../../../database/models/SullaSettingsModel';
import { modelRouter } from '../../../languagemodels/modelRouter';
import * as toolStepRecorderModule from '../../../services/ToolStepRecorder';
import { InputProducerId } from '../../../types/InputProducerId';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false }, safeStorage: {} }));
vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: { invoke: vi.fn(), send: vi.fn(), sendSync: vi.fn(), on: vi.fn(), removeListener: vi.fn() } }));
vi.mock('@pkg/pages/agent/ChatInterface', () => ({ ChatInterface: class {} }));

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

interface ProviderCallbacks {
  onToken(token: string): void;
  onActivity(message: string, kind?: 'tool' | 'status'): void;
}

interface ProviderResponse {
  content: string;
  metadata: { tokens_used: number; time_spent: number; model: string; tool_calls?: unknown[] };
}

class ScriptedProvider {
  private callCount = 0;

  constructor(private readonly script: (attempt: number, callbacks: ProviderCallbacks) => Promise<ProviderResponse>) {}

  getModel(): string { return 'fixture-model'; }
  getProviderId(): string { return 'fixture-provider'; }
  getProviderName(): string { return 'fixture-provider'; }
  getEffort(): undefined { return undefined; }
  getContextWindow(): number { return 32_000; }
  getAccountId(): undefined { return undefined; }

  async chatStream(_messages: unknown[], callbacks: ProviderCallbacks): Promise<ProviderResponse> {
    return this.script(++this.callCount, callbacks);
  }

  get calls(): number { return this.callCount; }
}

class TestChatController {
  private mode = 'text';

  setMode(mode: string): void { this.mode = mode; }
  getMode(): string { return this.mode; }
  buildContext(): Record<string, never> { return {}; }
  reset(): void {}
  processChunk(token: string): string { return token; }
  processComplete(): void {}
  processNonVoiceSpeak(): void {}
  flushStream(): string { return ''; }
}

interface CapturedMessage {
  connectionId: string;
  message: { type: string; data?: Record<string, unknown> };
}

class ReplyRetryProbe extends AgentNode {
  readonly captured: CapturedMessage[] = [];
  readonly conversationLogs: { content: string; metadata?: Record<string, unknown> }[] = [];
  readonly controller = new TestChatController();

  constructor(private readonly provider: ScriptedProvider) { super(); }

  protected async resolveLoopProvider(): Promise<any> {
    (this as any).routingCandidates = [{ provider: 'fixture-provider', model: 'fixture-model' }];
    this.llm = this.provider as any;
    return this.provider as any;
  }

  protected getChatController(): any { return this.controller; }
  protected isWebSocketConnected(): boolean { return true; }
  protected connectWebSocket(): boolean { return true; }
  protected async dispatchToWebSocket(connectionId: string, message: unknown): Promise<boolean> {
    this.captured.push({ connectionId, message: message as CapturedMessage['message'] });
    return true;
  }

  protected logConversationMessage(_state: unknown, _role: string, content: string, metadata?: Record<string, unknown>): void {
    this.conversationLogs.push({ content, ...(metadata ? { metadata } : {}) });
  }

  async runChat(state: any, options: any = {}): Promise<any> {
    return (this as any).normalizedChat(state, 'fixture system prompt', { disableTools: true, ...options });
  }

  async runStreamingWithoutReplyAttempt(state: any): Promise<any> {
    return (this as any).callLLMStreaming(
      state,
      state.messages,
      { tools: [] },
      { runId: state.metadata.runId, turnTiming: { markFirstVisibleText() {}, markPreModelEnd() {} } },
      this.provider as any,
    );
  }

  async execute(state: any): Promise<any> { return { state, decision: { type: 'end' } }; }

  assistantEvents(): CapturedMessage[] { return this.captured.filter(({ message }) => message.type === 'assistant_message'); }
  supersededEvents(): CapturedMessage[] { return this.captured.filter(({ message }) => message.type === 'reply_attempt_superseded'); }
}

const lazyRequires = new LazyRequireBridge(new Map([['../services/ToolStepRecorder', toolStepRecorderModule]]));
const originalRetryDelays = { ...routingRetryDelays };

beforeAll(() => lazyRequires.install());
afterAll(() => lazyRequires.uninstall());
beforeEach(() => {
  routingRetryDelays.firstMs = 0;
  routingRetryDelays.laterMs = 0;
  vi.spyOn(modelRouter, 'markSuccess').mockResolvedValue(undefined as any);
  vi.spyOn(modelRouter, 'markFailure').mockResolvedValue(undefined as any);
  vi.spyOn(SullaSettingsModel, 'get').mockImplementation(async(_key, fallback) => fallback);
});
afterEach(() => {
  routingRetryDelays.firstMs = originalRetryDelays.firstMs;
  routingRetryDelays.laterMs = originalRetryDelays.laterMs;
  vi.restoreAllMocks();
});

function createState(inputProducerId?: string, runId = 'fixture-run'): any {
  return {
    metadata: {
      threadId: 'retry-identity-thread',
      runId,
      conversationId: 'retry-identity-conversation',
      wsChannel: 'retry-identity-agent',
      agentId: 'agent',
      agent: { tools: ['fixture-tool'] },
      options: {},
    },
    messages: [{
      role: 'user',
      content: 'Explain the retry identity behavior.',
      ...(inputProducerId ? { metadata: { inputProducerId } } : {}),
    }],
    llmTools: [],
  };
}

function producers(events: CapturedMessage[]): any[] {
  return events.flatMap(({ message }) => {
    const producer = message.data?.producer;
    return producer && typeof producer === 'object' ? [producer] : [];
  });
}

async function replyIdsForInput(inputProducerId?: string, replyCount = 1): Promise<string[]> {
  const provider = new ScriptedProvider(async(attempt, callbacks) => {
    const content = `Logical reply ${ attempt }.`;
    callbacks.onToken(content);
    return { content, metadata: { tokens_used: 2, time_spent: 1, model: 'fixture-model' } };
  });
  const node = new ReplyRetryProbe(provider);
  const state = createState(inputProducerId);
  const replyIds: string[] = [];

  for (let index = 0; index < replyCount; index++) {
    const reply = await node.runChat(state);
    replyIds.push((reply?.metadata as any).producer.replyId);
    // Keep the same user input but remove the last output to exercise another
    // logical normalizedChat reply within the same input turn.
    state.messages = state.messages.filter((message: any) => message.role !== 'assistant');
  }

  return replyIds;
}

describe('BaseNode provider retry producer identity', () => {
  // risk: duplicate visible replies after replay — a durable input key must deterministically recreate the same logical reply ID in a fresh node/run.
  it('re-derives reply ids 1 and 2 for the same input on a fresh BaseNode', async() => {
    const inputProducerId = InputProducerId.user('replayed-message-42');

    const firstDispatch = await replyIdsForInput(inputProducerId, 2);
    const replayedDispatch = await replyIdsForInput(inputProducerId, 2);

    expect(firstDispatch).toEqual([`${ inputProducerId }:r1`, `${ inputProducerId }:r2`]);
    expect(replayedDispatch).toEqual(firstDispatch);
  });

  // risk: duplicate visible replies — distinct input events must never share a logical reply ID.
  it('uses different reply ids for different inputs', async() => {
    const firstInputReply = await replyIdsForInput(InputProducerId.user('message-one'));
    const secondInputReply = await replyIdsForInput(InputProducerId.user('message-two'));

    expect(firstInputReply[0]).not.toBe(secondInputReply[0]);
    expect(firstInputReply[0]).toBe('user:message-one:r1');
    expect(secondInputReply[0]).toBe('user:message-two:r1');
  });

  // risk: deterministic identity fallback — turns without a durable input ID use the graph run ID.
  it('falls back to the run id when the input has no inputProducerId', async() => {
    const replyIds = await replyIdsForInput();

    expect(replyIds).toEqual(['run:fixture-run:r1']);
  });

  // risk: duplicate visible replies — a new turn without an input key must not reuse an older turn's producer identity.
  it('uses only the latest user message when deriving a turn key', async() => {
    const provider = new ScriptedProvider(async(_attempt, callbacks) => {
      callbacks.onToken('Reply for the new turn.');
      return { content: 'Reply for the new turn.', metadata: { tokens_used: 2, time_spent: 1, model: 'fixture-model' } };
    });
    const node = new ReplyRetryProbe(provider);
    const state = createState('relay:c1:r1');
    state.messages.push({ role: 'assistant', content: 'Reply from the earlier turn.' });
    state.messages.push({ role: 'user', content: 'A new turn without a producer ID.' });

    const reply = await node.runChat(state);
    const replyId = (reply.metadata as any).producer.replyId as string;

    expect(replyId).toBe('run:fixture-run:r1');
  });

  // risk: duplicate visible replies — direct streaming callers without a preallocated attempt must use the same deterministic reply derivation.
  it('derives a deterministic reply id in the callLLMStreaming fallback path', async() => {
    const inputProducerId = InputProducerId.user('direct-stream-input');
    const node = new ReplyRetryProbe(new ScriptedProvider(async(_attempt, callbacks) => {
      callbacks.onToken('Direct streaming reply.');
      return { content: 'Direct streaming reply.', metadata: { tokens_used: 2, time_spent: 1, model: 'fixture-model' } };
    }));

    const reply = await node.runStreamingWithoutReplyAttempt(createState(inputProducerId));

    expect((reply.metadata as any).producer.replyId).toBe(`${ inputProducerId }:r1`);
  });

  // risk: data integrity — incorrect prefixes make input replay produce a different reply identity.
  it('builds stable input producer keys for supported input sources', () => {
    expect(InputProducerId.user('message')).toBe('user:message');
    expect(InputProducerId.agentInbox('inbox-message')).toBe('agent-inbox:inbox-message');
    expect(InputProducerId.completion('job', 4)).toBe('completion:job:4');
    expect(InputProducerId.relay('conversation', 'client-run')).toBe('relay:conversation:client-run');
  });

  // risk: duplicate visible replies — a streamed partial attempt must be tied to the successful retry and superseded by identity.
  it('keeps one reply id across streamed failure and streamed retry, with unique attempt streams and a final graph identity', async() => {
    const provider = new ScriptedProvider(async(attempt, callbacks) => {
      callbacks.onToken(attempt === 1 ? 'Partial answer from attempt one.' : 'Final answer from attempt two.');
      if (attempt === 1) throw new TimedOut('fixture-provider');
      return { content: 'Final answer from attempt two.', metadata: { tokens_used: 3, time_spent: 2, model: 'fixture-model' } };
    });
    const node = new ReplyRetryProbe(provider);
    const state = createState();

    const reply = await node.runChat(state);

    expect(provider.calls).toBe(2);
    const assistantEvents = node.assistantEvents();
    const chunks = assistantEvents.filter(({ message }) => message.data?.kind === 'streaming');
    const completions = assistantEvents.filter(({ message }) => message.data?.kind === 'streaming_complete');
    const identities = producers([...chunks, ...completions]);
    expect(identities.length).toBeGreaterThan(0);
    expect(new Set(identities.map(identity => identity.replyId)).size).toBe(1);
    expect(new Set(identities.map(identity => identity.runId))).toEqual(new Set(['fixture-run']));
    expect(identities.every(identity => identity.producerKind === 'assistant_reply' && Number.isInteger(identity.segment))).toBe(true);
    expect(new Set(identities.map(identity => identity.segment))).toEqual(new Set([0]));
    expect(new Set(identities.map(identity => identity.attempt))).toEqual(new Set([1, 2]));
    expect(new Set(identities.map(identity => identity.streamId)).size).toBe(2);
    expect(chunks.every(({ message }) => Boolean(message.data?.producer))).toBe(true);
    expect(completions.every(({ message }) => Boolean(message.data?.producer))).toBe(true);
    expect(completions.map(({ message }) => message.data?.replyDisposition)).toEqual(['interim', 'final']);

    const [superseded] = node.supersededEvents();
    expect(superseded?.message.type).toBe('reply_attempt_superseded');
    expect(superseded?.message.data).toMatchObject({
      replyId: identities[0].replyId,
      producerId: { producerKind: 'assistant_reply', attempt: 1 },
      supersededBy: { producerKind: 'assistant_reply', attempt: 2, streamId: identities.find(identity => identity.attempt === 2)?.streamId },
    });
    expect(assistantEvents.indexOf(superseded!)).toBeLessThan(assistantEvents.indexOf(chunks.find(({ message }) => (message.data?.producer as any)?.attempt === 2)!));
    const graphReply = state.messages.filter((message: any) => message.role === 'assistant').at(-1);
    expect(graphReply.metadata.producer).toMatchObject({ replyId: identities[0].replyId, attempt: 2 });
    expect((reply.metadata as any).producer).toEqual(graphReply.metadata.producer);
    expect(completions.filter(({ message }) => message.data?.replyDisposition === 'final')).toHaveLength(1);
  });

  // risk: duplicate visible replies — a non-streamed successful retry must reconcile to the same logical reply as the failed partial.
  it('carries the stable reply id into AgentNode standalone final when the retry emits no chunks', async() => {
    const provider = new ScriptedProvider(async(attempt, callbacks) => {
      if (attempt === 1) {
        callbacks.onToken('Partial answer from attempt one.');
        throw new TimedOut('fixture-provider');
      }
      return { content: 'Final answer without a stream.', metadata: { tokens_used: 4, time_spent: 2, model: 'fixture-model' } };
    });
    const node = new ReplyRetryProbe(provider);
    const state = createState();
    state.metadata.supportSessionId = 'support-session';
    (node as any).extractAgentOutcome = () => ({ status: 'done', summary: null, statusReport: null, blockerReason: null, unblockRequirements: null });
    (node as any).toUserVisibleAgentMessage = (content: string) => content;
    (node as any).processPendingToolCalls = async() => {};

    const agentResult = await (node as any).executeAgent('', state);

    expect(provider.calls).toBe(2);
    expect(agentResult).toBe('Final answer without a stream.');
    const superseded = node.supersededEvents()[0]?.message.data;
    const assistantMessages = node.assistantEvents().filter(({ message }) => message.data?.kind === 'text');
    expect(assistantMessages).toHaveLength(1);
    expect(assistantMessages[0]?.message.data).toMatchObject({
      standaloneReply: true,
      producer: { runId: 'fixture-run', replyId: superseded?.replyId, attempt: 2, segment: 0, producerKind: 'assistant_reply' },
    });
    expect(assistantMessages[0]?.message.data?.producer).toEqual(superseded?.supersededBy);
    const graphReply = state.messages.filter((message: any) => message.role === 'assistant').at(-1);
    expect(graphReply.metadata.producer).toEqual(assistantMessages[0]?.message.data?.producer);
    expect(node.conversationLogs.at(-1)?.metadata).toEqual({ producer: graphReply.metadata.producer });
  });

  // risk: data accuracy — the last partial must stay interim if no retry succeeds, and must not claim a later producer superseded it.
  it('keeps the last failed attempt interim without superseding it when every attempt fails', async() => {
    const provider = new ScriptedProvider(async(attempt, callbacks) => {
      callbacks.onToken(`Partial answer from attempt ${ attempt }.`);
      throw new TimedOut('fixture-provider');
    });
    const node = new ReplyRetryProbe(provider);
    const state = createState();

    await expect(node.runChat(state)).rejects.toThrow();

    expect(provider.calls).toBe(3);
    const completions = node.assistantEvents().filter(({ message }) => message.data?.kind === 'streaming_complete');
    expect(completions).toHaveLength(3);
    expect(completions.map(({ message }) => message.data?.replyDisposition)).toEqual(['interim', 'interim', 'interim']);
    const lastProducerId = completions.at(-1)?.message.data?.producer as any;
    expect(lastProducerId).toMatchObject({ runId: 'fixture-run', replyId: expect.any(String), attempt: 3, segment: 0, producerKind: 'assistant_reply' });
    expect(node.supersededEvents()).toHaveLength(2);
    expect(node.supersededEvents().some(({ message }) => (message.data?.producerId as any)?.attempt === lastProducerId.attempt)).toBe(false);
  });
});
