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
    resolveRunId: (_threadId, expectedClientRunId) => expectedClientRunId === 'renderer-run-1' ? 'canonical-backend-run' : undefined,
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
      clientRunId: 'renderer-run-1', runId: PRIVATE_CANARY, callId: PRIVATE_CANARY,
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

  it('snapshots only a matching canonical run before the deferred conversation lookup', async() => {
    // risk: attribution — a delayed renderer lookup must not attach a transition to a newer graph run.
    const writer = new TraceWriter();
    const recorder = new ChatStallTraceRecorder(writer, () => 1_700_000_000_000);
    let graphRun = { clientRunId: 'client-old', runId: 'backend-old' };
    let releaseLookup!: () => void;
    const lookup = new Promise<void>(resolve => { releaseLookup = resolve; });
    const order: string[] = [];
    const service = new ChatStallTraceIpcService({
      localChatChannelId: 'sulla-desktop',
      isTrustedChatSender: () => true,
      resolveConversation: async id => {
        order.push('lookup');
        await lookup;
        return { id, type: 'graph', channelId: 'sulla-desktop' };
      },
      resolveRunId: (_threadId, expectedClientRunId) => {
        const match = graphRun.clientRunId === expectedClientRunId;
        order.push(match ? `snapshot:${ graphRun.runId }` : 'snapshot:unknown');
        return match ? graphRun.runId : undefined;
      },
      record: (input, runId) => recorder.record(input, runId),
    });

    const pending = service.record(event, {
      threadId: THREAD, phase: 'stall_enter', indicator: 'bubble', transition: 'entered', clientRunId: 'client-old',
      at: 1_700_000_000_000, lastActivityAt: 1_699_999_940_000,
    });
    expect(order).toEqual(['snapshot:backend-old', 'lookup']);
    graphRun = { clientRunId: 'client-new', runId: 'backend-new' };
    releaseLookup();
    await pending;

    expect(writer.events[0]?.event.runId).toBe(createHash('sha256').update('backend-old').digest('hex'));
  });

  it('keeps a client-run mismatch explicitly uncorrelated instead of inheriting current graph metadata', async() => {
    // risk: attribution — stale renderer transitions cannot be assigned to the active run.
    const writer = new TraceWriter();
    const recorder = new ChatStallTraceRecorder(writer, () => 1_700_000_000_000);
    const service = new ChatStallTraceIpcService({
      localChatChannelId: 'sulla-desktop',
      isTrustedChatSender: () => true,
      resolveConversation: async id => ({ id, type: 'graph', channelId: 'sulla-desktop' }),
      resolveRunId: (_threadId, expectedClientRunId) => expectedClientRunId === 'current-client' ? 'current-backend' : undefined,
      record: (input, runId) => recorder.record(input, runId),
    });

    await service.record(event, {
      threadId: THREAD, phase: 'stall_enter', indicator: 'glow', transition: 'entered', clientRunId: 'stale-client',
      at: 1_700_000_000_000, lastActivityAt: 1_699_999_940_000,
    });

    expect(writer.events[0]?.event.runId).toBeNull();
    expect(writer.events[0]?.event.clientRunId).toBe(createHash('sha256').update('stale-client').digest('hex'));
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
