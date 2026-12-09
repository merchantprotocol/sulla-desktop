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

function createState(): any {
  return {
    metadata: {
      threadId: 'retry-identity-thread',
      runId: 'fixture-run',
      conversationId: 'retry-identity-conversation',
      wsChannel: 'retry-identity-agent',
      agentId: 'agent',
      agent: { tools: ['fixture-tool'] },
      options: {},
    },
    messages: [{ role: 'user', content: 'Explain the retry identity behavior.' }],
    llmTools: [],
  };
}

function producerIds(events: CapturedMessage[]): any[] {
  return events.flatMap(({ message }) => {
    const producerId = message.data?.producerId;
    return producerId && typeof producerId === 'object' ? [producerId] : [];
  });
}

describe('BaseNode provider retry producer identity', () => {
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
    const identities = producerIds([...chunks, ...completions]);
    expect(identities.length).toBeGreaterThan(0);
    expect(new Set(identities.map(identity => identity.replyId)).size).toBe(1);
    expect(new Set(identities.map(identity => identity.runId))).toEqual(new Set(['fixture-run']));
    expect(identities.every(identity => identity.producerKind === 'assistant_reply' && Number.isInteger(identity.segment))).toBe(true);
    expect(new Set(identities.map(identity => identity.segment))).toEqual(new Set([0]));
    expect(new Set(identities.map(identity => identity.attempt))).toEqual(new Set([1, 2]));
    expect(new Set(identities.map(identity => identity.streamId)).size).toBe(2);
    expect(chunks.every(({ message }) => Boolean(message.data?.producerId))).toBe(true);
    expect(completions.every(({ message }) => Boolean(message.data?.producerId))).toBe(true);
    expect(completions.map(({ message }) => message.data?.replyDisposition)).toEqual(['interim', 'final']);

    const [superseded] = node.supersededEvents();
    expect(superseded?.message.type).toBe('reply_attempt_superseded');
    expect(superseded?.message.data).toMatchObject({
      replyId: identities[0].replyId,
      producerId: { producerKind: 'assistant_reply', attempt: 1 },
      supersededBy: { producerKind: 'assistant_reply', attempt: 2 },
    });
    const graphReply = state.messages.filter((message: any) => message.role === 'assistant').at(-1);
    expect(graphReply.metadata.producerId).toMatchObject({ replyId: identities[0].replyId, attempt: 2 });
    expect((reply.metadata as any).producerId).toEqual(graphReply.metadata.producerId);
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
      producerId: { runId: 'fixture-run', replyId: superseded?.replyId, attempt: 2, segment: 0, producerKind: 'assistant_reply' },
    });
    expect(assistantMessages[0]?.message.data?.producerId).toEqual(superseded?.supersededBy);
    const graphReply = state.messages.filter((message: any) => message.role === 'assistant').at(-1);
    expect(graphReply.metadata.producerId).toEqual(assistantMessages[0]?.message.data?.producerId);
    expect(node.conversationLogs.at(-1)?.metadata).toEqual({ producerId: graphReply.metadata.producerId });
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
    const lastProducerId = completions.at(-1)?.message.data?.producerId as any;
    expect(lastProducerId).toMatchObject({ runId: 'fixture-run', replyId: expect.any(String), attempt: 3, segment: 0, producerKind: 'assistant_reply' });
    expect(node.supersededEvents()).toHaveLength(2);
    expect(node.supersededEvents().some(({ message }) => (message.data?.producerId as any)?.attempt === lastProducerId.attempt)).toBe(false);
  });
});
