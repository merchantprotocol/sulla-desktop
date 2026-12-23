// SPDX-License-Identifier: GPL-2.0-or-later

import fs from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../utils/sullaPaths', () => ({ resolveSullaLogsDir: () => '/tmp/sulla-chat-stall-trace-unit-logs' }));

import { ConversationHistoryModel } from '../../../database/models/ConversationHistoryModel';
import { SullaLogger, type ConversationEvent } from '../../../services/SullaLogger';
import type { AgentTranscriptRuntimePort } from '../../../services/AgentTranscriptRuntime';
import { AgentTranscriptWalletSeal, type SealedTranscriptEvent } from '../../../services/AgentTranscriptWalletSeal';

class MemoryTranscriptRuntime implements AgentTranscriptRuntimePort {
  readonly accepted: Array<{ threadId: string; event: ConversationEvent }> = [];
  private readonly walletSeal = new AgentTranscriptWalletSeal();

  seal(threadId: string, event: Record<string, unknown>): SealedTranscriptEvent {
    return this.walletSeal.seal(threadId, event);
  }

  accept(threadId: string, sealed: SealedTranscriptEvent): 'queued' | 'excluded' | 'refused' {
    if (!sealed.event) return 'excluded';
    this.accepted.push({ threadId, event: sealed.event as ConversationEvent });
    return 'queued';
  }

  async flushThread(): Promise<boolean> { return true }
  async flushAll(): Promise<boolean> { return true }
  async flushThreadForRead(): Promise<boolean> { return true }
  async flushAllForRead(): Promise<boolean> { return true }
  forgetPromptState(): void {}
  async backfill() { return { files: 0, lines: 0, inserted: 0, skipped: 0, malformed: 0, errors: 0 } }
}

describe('SullaLogger chat stall trace append', () => {
  afterEach(() => vi.restoreAllMocks());

  it('constructs the lazy logger without synchronous filesystem access', () => {
    // risk: cancellation — a cold Stop must not block on log-directory creation before aborting.
    const mkdirSync = vi.spyOn(fs, 'mkdirSync');
    new SullaLogger(new MemoryTranscriptRuntime());
    expect(mkdirSync).not.toHaveBeenCalled();
  });

  it('queues diagnostic rows without emitting conversation events or touching activity', () => {
    // risk: UX and liveness — diagnostics cannot make a chat appear newly active or alter the stall it observes.
    const runtime = new MemoryTranscriptRuntime();
    const logger = new SullaLogger(runtime);
    const conversationEvent = vi.fn();
    const updateActivity = vi.spyOn(ConversationHistoryModel, 'updateActivity');
    logger.on('event', conversationEvent);

    const result = logger.recordChatStallTrace({
      threadId: 'thread_1700000000000_1', runId: 'graph-run-1',
      phase: 'model_activity', source: 'provider_stream', at: 1_700_000_000_000,
    });

    expect(result).toBe('written');
    expect(runtime.accepted).toHaveLength(1);
    expect(runtime.accepted[0]?.threadId).toBe('thread_1700000000000_1');
    const row = runtime.accepted[0]?.event;
    expect(row).toMatchObject({ type: 'chat_stall_trace', schemaVersion: 1, phase: 'model_activity' });
    expect(row?.threadId).toMatch(/^[a-f0-9]{64}$/);
    expect(conversationEvent).not.toHaveBeenCalled();
    expect(updateActivity).not.toHaveBeenCalled();
  });
});
