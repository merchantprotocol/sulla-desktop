// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../utils/sullaPaths', () => ({ resolveSullaLogsDir: () => `/tmp/sulla-producer-logger-${ process.pid }` }));
vi.mock('../../../services/ConversationTitleService', () => ({ autoTitleAfterMessages: vi.fn(async() => false) }));

import { ConversationHistoryModel } from '../../../database/models/ConversationHistoryModel';
import { SullaLogger, type ConversationEvent } from '../../../services/SullaLogger';
import type { AgentTranscriptRuntimePort } from '../../../services/AgentTranscriptRuntime';
import { AgentTranscriptWalletSeal, type SealedTranscriptEvent } from '../../../services/AgentTranscriptWalletSeal';
import type { ProducerIdentity } from '../../../types/ProducerIdentity';

class MemoryTranscriptRuntime implements AgentTranscriptRuntimePort {
  readonly records: ConversationEvent[] = [];
  private readonly walletSeal = new AgentTranscriptWalletSeal();

  seal(threadId: string, event: Record<string, unknown>): SealedTranscriptEvent {
    return this.walletSeal.seal(threadId, event);
  }

  accept(_threadId: string, sealed: SealedTranscriptEvent): 'queued' | 'excluded' | 'refused' {
    if (!sealed.event) return 'excluded';
    this.records.push(sealed.event as ConversationEvent);
    return 'queued';
  }

  async flushThread(): Promise<boolean> { return true }
  async flushAll(): Promise<boolean> { return true }
  forgetPromptState(): void {}
  async backfill() { return { files: 0, lines: 0, inserted: 0, skipped: 0, malformed: 0, errors: 0 } }
}

const firstAttempt: ProducerIdentity = {
  producerKind: 'assistant_reply', runId: 'run-producer-test', replyId: 'reply-producer-test',
  attempt: 1, streamId: 'stream-first', segment: 0,
};

const secondAttempt: ProducerIdentity = {
  producerKind: 'assistant_reply', runId: 'run-producer-test', replyId: 'reply-producer-test',
  attempt: 2, streamId: 'stream-second', segment: 0,
};

describe('SullaLogger producer metadata', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('writes producer ids and supersession metadata to the transcript without changing legacy message records or duplicating superseded content', () => {
    // risk: data attribution — logs must identify each retry attempt without changing old callers' record shape.
    const runtime = new MemoryTranscriptRuntime();
    const logger = new SullaLogger(runtime);
    vi.spyOn(ConversationHistoryModel, 'updateActivity').mockResolvedValue(undefined);

    logger.logMessage('thread-producer-test', 'assistant', 'partial attempt content', {
      producer: firstAttempt,
      disposition: 'interim',
      supersededBy: secondAttempt,
    });
    logger.logReplyAttemptSuperseded('thread-producer-test', {
      replyId: firstAttempt.replyId,
      producerId: firstAttempt,
      supersededBy: secondAttempt,
    });
    logger.logMessage('thread-producer-test', 'assistant', 'final answer content', {
      producer: secondAttempt,
      disposition: 'final',
    });
    logger.logMessage('thread-producer-test', 'user', 'input question', { inputProducerId: 'user:stable-id' });
    logger.logMessage('thread-producer-test', 'user', 'legacy question');

    const records = runtime.records;
    const messages = records.filter(record => record.type === 'message');
    const partial = messages.find(record => record.content === 'partial attempt content');
    const final = messages.find(record => record.content === 'final answer content');
    const input = messages.find(record => record.content === 'input question');
    const legacy = messages.find(record => record.content === 'legacy question');
    const superseded = records.find(record => record.type === 'reply_attempt_superseded');

    expect(partial).toMatchObject({
      producer: firstAttempt, disposition: 'interim', supersededBy: secondAttempt,
    });
    expect(partial).not.toHaveProperty('producerKind');
    expect(partial).not.toHaveProperty('runId');
    expect(final).toMatchObject({
      producer: secondAttempt, disposition: 'final', content: 'final answer content',
    });
    expect(final).not.toHaveProperty('producerKind');
    expect(input).toMatchObject({ inputProducerId: 'user:stable-id' });
    expect(superseded).toMatchObject({
      type: 'reply_attempt_superseded', disposition: 'superseded',
      replyId: firstAttempt.replyId, producerId: firstAttempt, supersededBy: secondAttempt,
    });
    expect(superseded).not.toHaveProperty('content');
    expect(legacy).toBeDefined();
    expect(Object.keys(legacy ?? {}).sort()).toEqual(['content', 'role', 'ts', 'type']);
  });
});
