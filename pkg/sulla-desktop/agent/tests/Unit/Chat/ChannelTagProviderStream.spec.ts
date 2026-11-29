// @vitest-environment node
// SPDX-License-Identifier: GPL-2.0-or-later
import '../../Support/TestHomeEnv';

import { expect, it, vi } from 'vitest';

import { ChatController as StreamChatController } from '../../../controllers/ChatController';
import { ClaudeCodeService } from '../../../languagemodels/ClaudeCodeService';
import { CodexService } from '../../../languagemodels/CodexService';
import { BaseNode } from '../../../nodes/BaseNode';
import { DetailedTraceProjection } from '../../../../pages/chat/components/transcript/DetailedTraceProjection';
import { TranscriptReporting } from '../../../../pages/chat/components/transcript/toolGroups';
import { asMessageId } from '../../../../pages/chat/types/chat';
import type { Message } from '../../../../pages/chat/models/Message';
import { stripProtocolTagsForUi, stripProtocolTagsStreaming } from '../../../utils/stripProtocolTags';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false }, safeStorage: {} }));
vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: { invoke: vi.fn(), send: vi.fn(), sendSync: vi.fn(), on: vi.fn(), removeListener: vi.fn() } }));
vi.mock('@pkg/pages/agent/ChatInterface', () => ({ ChatInterface: class {} }));

const { channelSend } = vi.hoisted(() => ({ channelSend: vi.fn(async() => true) }));
vi.mock('@pkg/agent/services/WebSocketClientService', () => ({
  getWebSocketClientService: () => ({ send: channelSend }),
}));

class ProviderStreamFixture {
  readonly snapshots: string[] = [];
  readonly controller = new StreamChatController({
    dispatch: async() => true,
    sendChatMessage: async() => true,
    voiceLog: () => {},
  });
  readonly state = {
    metadata: { threadId: 'sender-thread', wsChannel: 'sender', agentId: 'sender' },
  } as any;

  async run(provider: any): Promise<{ reply: any; persistedText: string }> {
    this.controller.reset();
    const context = this.controller.buildContext(this.state);
    let displayBuffer = '';
    const reply = await provider.chatStream([], {
      onToken: (token: string) => {
        displayBuffer += this.controller.processChunk(token, context);
        this.snapshots.push(stripProtocolTagsStreaming(displayBuffer));
      },
    }, { state: this.state });
    this.controller.processComplete(reply, context);
    return { reply, persistedText: stripProtocolTagsForUi(reply.content) };
  }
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

// risk: private A2A data — a tag split across provider chunks must never appear in the user-facing stream,
// and the delivery must be preserved once in the renderer's Detailed-only row and in persisted history.
it.each(['claude-code', 'codex'] as const)('filters and routes channel blocks through the %s CLI stream and persisted transcript', async providerId => {
  channelSend.mockReset();
  const fixture = new ProviderStreamFixture();
  const targetId = 'thread_1795978651107_mc9l63';
  const body = `private ${ providerId } review payload`;
  const raw = `<channel:account-manager#${ targetId }>${ body }</channel:account-manager#${ targetId }>`;
  let beforeCloseContent: string[] = [];

  const provider: any = providerId === 'claude-code' ? new ClaudeCodeService() : new CodexService('gpt-5.5', 'medium');
  provider.getModel = () => `fixture-${ providerId }`;
  provider.recordMeterableTokens = async() => {};
  provider.usageEventId = () => `fixture-${ providerId }`;
  const emitParts = async(_messages: unknown[], callbacks: any) => {
    callbacks.onToken('<channel:account-manager#');
    callbacks.onToken(`${ targetId }>`);
    callbacks.onToken(body);
    beforeCloseContent = fixture.snapshots.slice();
    callbacks.onToken(`</channel:account-manager#${ targetId }>`);
    return { text: raw, usage: {} };
  };
  if (providerId === 'claude-code') provider.runClaude = emitParts;
  else provider.runCodex = emitParts;

  const { reply, persistedText } = await fixture.run(provider);
  const streamed = fixture.snapshots;

  expect(beforeCloseContent.every(content => !content.includes('<channel:') && !content.includes(body))).toBe(true);
  expect(streamed.length).toBeGreaterThan(0);
  expect(streamed.every(content => !content.includes('<channel:') && !content.includes(body))).toBe(true);
  expect(reply.content).toContain('⟦SULLA_A2A:');
  expect(reply.content).not.toContain('<channel:');
  expect(persistedText).toBe(reply.content);
  expect(channelSend).toHaveBeenCalledTimes(1);
  expect(channelSend.mock.calls[0][0]).toBe('account-manager');
  expect(channelSend.mock.calls[0][1].data.envelope).toMatchObject({ targetId, body });

  const storedReply = {
    id: asMessageId(`provider-${ providerId }`),
    kind: 'sulla',
    createdAt: 10,
    text: persistedText,
  } satisfies Message;
  const reporting = new TranscriptReporting();
  const standard = reporting.standardEntries([storedReply], 'info');
  const brief = reporting.standardEntries([storedReply], 'fatal');
  expect(standard).toEqual([]);
  expect(brief).toEqual([]);
  const detailedRows = new DetailedTraceProjection().project([storedReply], standard).flatMap(turn => turn.rows);
  expect(detailedRows).toMatchObject([{ verb: 'Sent', target: `account-manager · ${ targetId }`, note: body }]);
});
