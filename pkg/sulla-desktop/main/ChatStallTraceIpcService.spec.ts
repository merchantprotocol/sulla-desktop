// SPDX-License-Identifier: GPL-2.0-or-later

import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { ChatStallTraceRecorder } from '@pkg/agent/services/ChatStallTraceRecorder';
import type { ConversationEvent } from '@pkg/agent/services/SullaLogger';
import { ChatStallTraceIpcService, type ChatStallTraceIpcEvent } from './ChatStallTraceIpcService';

const THREAD = 'thread_1700000000000_1';
const PRIVATE_CANARY = 'CANARY_PRIVATE_PROMPT_sk-test_123';

class TraceWriter {
  readonly events: Array<{ threadId: string; event: ConversationEvent }> = [];
  write = (threadId: string, event: ConversationEvent): boolean => {
    this.events.push({ threadId, event });
    return true;
  };
}

function fixture(trusted = true, conversationExists = true, channelId = 'sulla-desktop') {
  const writer = new TraceWriter();
  const recorder = new ChatStallTraceRecorder(writer, () => 1_700_000_000_000);
  const service = new ChatStallTraceIpcService({
    localChatChannelId: 'sulla-desktop',
    isTrustedChatSender: () => trusted,
    resolveConversation: async id => conversationExists && id === THREAD ? { id, type: 'graph', channelId } : null,
    resolveRunId: () => 'canonical-backend-run',
    record: (input, runId) => recorder.record(input, runId),
  });
  return { service, writer };
}

const event = {} as ChatStallTraceIpcEvent;

describe('ChatStallTraceIpcService', () => {
  it('binds renderer-only transitions to a known local chat and resolves backend IDs itself', async() => {
    // risk: privacy and attribution — hostile renderer fields cannot forge phases/IDs or persist prompt data.
    const { service, writer } = fixture();
    await service.record(event, {
      threadId: THREAD,
      phase: 'stall_enter', indicator: 'bubble', transition: 'entered',
      clientRunId: PRIVATE_CANARY, runId: PRIVATE_CANARY, callId: PRIVATE_CANARY,
      providerAck: 'observed', cliReceipt: 'observed', prompt: PRIVATE_CANARY,
      source: 'timer', activitySource: 'tool_start', quietMs: 60_000, lastActivityAt: 10_000,
    });

    expect(writer.events).toHaveLength(1);
    const row = writer.events[0]?.event;
    expect(row).toMatchObject({
      type: 'chat_stall_trace', schemaVersion: 1, phase: 'stall_enter',
      runId: createHash('sha256').update('canonical-backend-run').digest('hex'),
      clientRunId: expect.stringMatching(/^[a-f0-9]{64}$/),
      cliReceipt: 'unknown', providerAck: 'unknown',
    });
    expect(row?.callId).toBeUndefined();
    expect(row?.providerAck).toBe('unknown');
    expect(JSON.stringify(row)).not.toContain(PRIVATE_CANARY);
    expect(row?.threadId).toMatch(/^[a-f0-9]{64}$/);
  });

  it('rejects untrusted senders, unknown threads, and non-renderer phases', async() => {
    // risk: permissions — renderer IPC cannot append backend lifecycle or tool events.
    const untrusted = fixture(false);
    await untrusted.service.record(event, { threadId: THREAD, phase: 'stall_enter', indicator: 'bubble', transition: 'entered' });
    expect(untrusted.writer.events).toHaveLength(0);

    const unknownThread = fixture(true, false);
    await unknownThread.service.record(event, { threadId: THREAD, phase: 'stall_enter', indicator: 'bubble', transition: 'entered' });
    expect(unknownThread.writer.events).toHaveLength(0);

    const remoteChannel = fixture(true, true, 'mobile-relay');
    await remoteChannel.service.record(event, { threadId: THREAD, phase: 'stall_enter', indicator: 'bubble', transition: 'entered' });
    expect(remoteChannel.writer.events).toHaveLength(0);

    const forgedPhase = fixture();
    await forgedPhase.service.record(event, { threadId: THREAD, phase: 'cli_receipt', callId: 'forged-call' });
    expect(forgedPhase.writer.events).toHaveLength(0);

    const forgedTransition = fixture();
    await forgedTransition.service.record(event, { threadId: THREAD, phase: 'stall_enter', indicator: 'bubble', transition: 'cleared' });
    expect(forgedTransition.writer.events).toHaveLength(0);
  });

  it('records Stop from the fixed user source while discarding renderer run and receipt claims', async() => {
    // risk: diagnostics accuracy — user Stop retains source without inferring delivery or receipt.
    const { service, writer } = fixture();
    await service.record(event, {
      threadId: THREAD, phase: 'stop_snapshot', source: 'provider_stream',
      runId: PRIVATE_CANARY, activitySource: 'stream', at: 1_700_000_000_000,
    });
    expect(writer.events[0]?.event).toMatchObject({ phase: 'stop_snapshot', source: 'user_stop', providerAck: 'unknown' });
    expect(JSON.stringify(writer.events[0]?.event)).not.toContain(PRIVATE_CANARY);
  });
});
