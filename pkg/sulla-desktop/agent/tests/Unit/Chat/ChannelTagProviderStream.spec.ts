// @vitest-environment node
// SPDX-License-Identifier: GPL-2.0-or-later
import '../../Support/TestHomeEnv';

import Module from 'node:module';
import path from 'node:path';

import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';

import { ClaudeCodeService } from '../../../languagemodels/ClaudeCodeService';
import { CodexService } from '../../../languagemodels/CodexService';
import { BaseNode } from '../../../nodes/BaseNode';
import * as ToolStepRecorderModule from '../../../services/ToolStepRecorder';
import { createMessageDispatcher } from '../../../database/models/MessageDispatcher';
import { DetailedTraceProjection } from '../../../../pages/chat/components/transcript/DetailedTraceProjection';
import { TranscriptReporting } from '../../../../pages/chat/components/transcript/toolGroups';
import { asMessageId } from '../../../../pages/chat/types/chat';
import type { Message } from '../../../../pages/chat/models/Message';
import { stripProtocolTagsForUi } from '../../../utils/stripProtocolTags';

import type { BaseThreadState, NodeResult } from '../../../nodes/Graph';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false }, safeStorage: {} }));
vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: { invoke: vi.fn(), send: vi.fn(), sendSync: vi.fn(), on: vi.fn(), removeListener: vi.fn() } }));
vi.mock('@pkg/pages/agent/ChatInterface', () => ({ ChatInterface: class {} }));

const { channelSend } = vi.hoisted(() => ({ channelSend: vi.fn(async(_channel: string, _message: any) => true) }));
vi.mock('@pkg/agent/services/WebSocketClientService', () => ({
  getWebSocketClientService: () => ({ send: channelSend }),
}));

afterEach(() => { vi.restoreAllMocks() });

// BaseNode lazily require()s ToolStepRecorder; vitest's CJS require cannot load
// .ts, so hand it the real module (already loaded through ESM) for that path only.
const moduleExtensions = (Module as any)._extensions as Record<string, unknown>;
const previousTsLoader = moduleExtensions['.ts'];
beforeAll(() => {
  const recorderPath = path.resolve(__dirname, '../../../services/ToolStepRecorder.ts');
  moduleExtensions['.ts'] = (module: any, filename: string) => {
    if (filename !== recorderPath) throw new Error(`Unexpected CommonJS .ts load: ${ filename }`);
    module.exports = ToolStepRecorderModule;
  };
});
afterAll(() => {
  if (previousTsLoader) moduleExtensions['.ts'] = previousTsLoader;
  else delete moduleExtensions['.ts'];
});

class ChannelProbeNode extends BaseNode {
  constructor() { super('sender', 'Channel probe') }
  execute(state: BaseThreadState): Promise<NodeResult<BaseThreadState>> { return Promise.resolve({ state, decision: { type: 'end' } } as any) }
}

/**
 * Drives BaseNode's real callLLMStreaming (its onToken, segment flushes, the
 * finally-block channel flush and processComplete) and replays every WebSocket
 * send through the chat's real MessageDispatcher.
 */
class ProviderStreamHarness {
  readonly sends: Array<{ content: string; kind: string; extras?: Record<string, unknown> }> = [];
  readonly snapshotsAtSend: string[] = [];
  private readonly node = new ChannelProbeNode();
  readonly state = { metadata: { threadId: 'sender-thread', wsChannel: 'sender', agentId: 'sender', options: {} }, messages: [] } as any;

  constructor() {
    vi.spyOn(this.node as any, 'wsChatMessage').mockImplementation((_state: unknown, content: unknown, _role: unknown, kind: unknown, extras: unknown) => {
      this.sends.push({ content: String(content), kind: String(kind), extras: extras as Record<string, unknown> | undefined });
      return Promise.resolve();
    });
  }

  async run(provider: any): Promise<any> {
    return (this.node as any).callLLMStreaming(this.state, [{ role: 'user', content: 'go' }], {}, {}, provider);
  }

  /** Bubbles the chat renders after replaying the sends plus the final reply. */
  renderedStreaming(): string[] {
    const ctx = { messages: [] as any[], graphRunning: { value: true }, registry: { setLoading() {} } };
    const dispatcher = createMessageDispatcher();
    for (const send of this.sends) {
      dispatcher.dispatch(ctx as any, 'sender', 'sender-thread', {
        type: 'assistant_message',
        data: { ...send.extras, content: send.content, role: 'assistant', kind: send.kind, thread_id: 'sender-thread' },
      } as any);
    }
    return ctx.messages.filter(message => message.kind === 'streaming').map(message => String(message.content));
  }
}

function cliProvider(providerId: 'claude-code' | 'codex', script: (callbacks: any) => Promise<string>): any {
  const provider: any = providerId === 'claude-code' ? new ClaudeCodeService() : new CodexService();
  provider.getModel = () => `fixture-${ providerId }`;
  provider.getAccountId = async() => undefined;
  provider.recordMeterableTokens = async() => {};
  provider.usageEventId = () => `fixture-${ providerId }`;
  // Only the CLI process is replaced; the service's own chatStream runs for real.
  const run = async(_messages: unknown, callbacks: any) => ({ text: await script(callbacks), usage: {} });
  if (providerId === 'claude-code') provider.runClaude = run;
  else provider.runCodex = run;
  return provider;
}

it('keeps the durable A2A marker intact at BaseNode’s streaming WebSocket boundary', async() => { // risk: A2A body leaks into a Standard/Brief bubble after successful filtering
  const marker = `⟦SULLA_A2A:${ Buffer.from(JSON.stringify({ id: 'm-1', to: 'account-manager', body: 'private payload', status: 'sent' })).toString('base64url') }⟧`;
  const node = Object.create(BaseNode.prototype) as any;
  const sent: Array<{ data: Record<string, unknown> }> = [];
  node.name = 'sender';
  node.isWebSocketConnected = () => true;
  node.dispatchToWebSocket = async(_connectionId: string, message: { data: Record<string, unknown> }) => { sent.push(message); return true; };
  node.logConversationMessage = () => {};
  node.voiceLog = () => {};

  await node.wsChatMessage({ metadata: { threadId: 'sender-thread', wsChannel: 'sender' } } as any,
    marker, 'assistant', 'streaming');

  expect(sent).toHaveLength(1);
  expect(sent[0]?.data.content).toBe(marker);
});

// risk: private A2A data — tags split across provider chunks, a long held block followed by a second block
// in one chunk, and a legacy bare closer must never reach the live bubble; each is routed exactly once and
// projected as a Detailed-only Sent row; a tag-only reply leaves no empty bubble.
it.each(['claude-code', 'codex'] as const)('filters and routes channel blocks through the real %s BaseNode stream and final reply', async providerId => {
  channelSend.mockReset();
  const harness = new ProviderStreamHarness();
  const targetId = 'thread_1795978651107_mc9l63';
  const longBody = `private ${ providerId } review ${ 'x'.repeat(4000) }`;
  const secondBody = `second ${ providerId } payload`;
  const legacyBody = `legacy ${ providerId } payload`;
  const raw = `<channel:account-manager#${ targetId }>${ longBody }</channel:account-manager#${ targetId }>`
    + `<channel:heartbeat>${ secondBody }</channel:heartbeat>`
    + `<channel:coding-manager#job-7>${ legacyBody }</channel:coding-manager>`;
  const provider = cliProvider(providerId, async callbacks => {
    callbacks.onToken('<channel:account-manager#');
    callbacks.onToken(`${ targetId }>`);
    callbacks.onToken(longBody.slice(0, 2000));
    callbacks.onMessageBoundary?.();
    callbacks.onToken(longBody.slice(2000));
    // The first closer, the whole second block and the legacy third block arrive in one chunk.
    callbacks.onToken(raw.slice(raw.indexOf(`</channel:account-manager#${ targetId }>`)));
    return raw;
  });

  const reply = await harness.run(provider);
  const streamed = harness.sends.filter(send => send.kind === 'streaming').map(send => send.content);
  for (const content of [...streamed, ...harness.renderedStreaming()]) {
    expect(content).not.toContain('<channel:');
    expect(content).not.toContain('</channel:');
    expect(content).not.toContain(longBody.slice(0, 40));
    expect(content).not.toContain(secondBody);
    expect(content).not.toContain(legacyBody);
  }
  expect(harness.renderedStreaming().every(content => content.trim().length > 0)).toBe(true);
  expect(reply.content).not.toContain('<channel:');
  expect(reply.content.match(/⟦SULLA_A2A:/g)).toHaveLength(3);

  // Exactly once each, across the live stream and the final processComplete pass.
  expect(channelSend).toHaveBeenCalledTimes(3);
  expect(channelSend.mock.calls.map(call => call[0])).toEqual(['account-manager', 'heartbeat', 'coding-manager']);
  expect(channelSend.mock.calls[0]![1].data.envelope).toMatchObject({ targetId, body: longBody });
  expect(channelSend.mock.calls[2]![1].data.envelope).toMatchObject({ targetId: 'job-7', body: legacyBody });

  const persistedText = stripProtocolTagsForUi(reply.content);
  const storedReply = { id: asMessageId(`provider-${ providerId }`), kind: 'sulla', createdAt: 10, text: persistedText } satisfies Message;
  const reporting = new TranscriptReporting();
  const standard = reporting.standardEntries([storedReply], 'info');
  expect(standard).toEqual([]);
  expect(reporting.standardEntries([storedReply], 'fatal')).toEqual([]);
  const detailedRows = new DetailedTraceProjection().project([storedReply], standard).flatMap(turn => turn.rows);
  expect(detailedRows).toMatchObject([
    { verb: 'Sent', target: `account-manager · ${ targetId }` },
    { verb: 'Sent', target: 'heartbeat' },
    { verb: 'Sent', target: 'coding-manager · job-7', note: legacyBody },
  ]);
});

// risk: private A2A data — an unclosed candidate at the end of a turn is released by the finally-block flush
// as literal text (it was never a valid block), while surrounding prose and code examples stay intact.
it.each(['claude-code', 'codex'] as const)('releases unclosed syntax and code examples literally at the end of a real %s stream', async providerId => {
  channelSend.mockReset();
  const harness = new ProviderStreamHarness();
  const text = 'Use `<channel:x>hi</channel:x>` like this. Then <channel:broken>never closed';
  const provider = cliProvider(providerId, async callbacks => {
    for (const part of text.match(/.{1,7}/gs)!) callbacks.onToken(part);
    return text;
  });

  const reply = await harness.run(provider);
  const rendered = harness.renderedStreaming();
  expect(rendered.at(-1)).toContain('Use `<channel:x>hi</channel:x>` like this.');
  expect(rendered.at(-1)).toContain('<channel:broken>never closed');
  expect(reply.content).toBe(text);
  expect(channelSend).not.toHaveBeenCalled();
});
