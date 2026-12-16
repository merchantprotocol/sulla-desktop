// SPDX-License-Identifier: GPL-2.0-or-later

import fs from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../utils/sullaPaths', () => ({ resolveSullaLogsDir: () => '/tmp/sulla-chat-stall-trace-unit-logs' }));

import { ConversationHistoryModel } from '../../../database/models/ConversationHistoryModel';
import { SullaLogger, type ConversationEvent } from '../../../services/SullaLogger';
import { OrderedDiagnosticAppendQueue, type ConversationEventAppender } from '../../../services/ConversationEventAppender';

class MemoryConversationAppender implements ConversationEventAppender {
  readonly writes: Array<{ path: string; contents: string }> = [];
  readonly writesCompleted: Promise<void>;
  private resolveWritesCompleted!: () => void;
  constructor() { this.writesCompleted = new Promise(resolve => { this.resolveWritesCompleted = resolve }) }
  append(path: string, contents: string): void { this.writes.push({ path, contents }) }
  async appendDiagnostic(path: string, contents: string): Promise<void> {
    this.writes.push({ path, contents });
    if (this.writes.length === 2) this.resolveWritesCompleted();
  }
}

describe('SullaLogger chat stall trace append', () => {
  afterEach(() => vi.restoreAllMocks());

  it('constructs the lazy logger without synchronous filesystem access', () => {
    // risk: cancellation — a cold Stop must not block on log-directory creation before aborting.
    const mkdirSync = vi.spyOn(fs, 'mkdirSync');
    new SullaLogger(new MemoryConversationAppender());
    expect(mkdirSync).not.toHaveBeenCalled();
  });

  it('bounds accepted diagnostic writes while a persistence operation is pending', async() => {
    // risk: resource exhaustion — stalled storage cannot grow the in-memory diagnostics queue without limit.
    const writes: string[] = [];
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    let notifyFirstStarted!: () => void;
    let notifySecondStarted!: () => void;
    const firstWriteStarted = new Promise<void>(resolve => { notifyFirstStarted = resolve });
    const secondWriteStarted = new Promise<void>(resolve => { notifySecondStarted = resolve });
    const queue = new OrderedDiagnosticAppendQueue({
      append: () => undefined,
      appendDiagnostic: async(_path, contents) => {
        writes.push(contents);
        if (writes.length === 1) {
          notifyFirstStarted();
          await new Promise<void>(resolve => { releaseFirst = resolve });
        } else if (writes.length === 2) {
          notifySecondStarted();
          await new Promise<void>(resolve => { releaseSecond = resolve });
        }
      },
    }, async() => undefined, () => undefined, 2);

    expect(queue.enqueue([{ filePath: '/synthetic/first', contents: 'first' }])).toBe(true);
    expect(queue.enqueue([{ filePath: '/synthetic/second', contents: 'second' }])).toBe(true);
    expect(queue.enqueue([{ filePath: '/synthetic/overflow', contents: 'overflow' }])).toBe(false);
    await firstWriteStarted;
    expect(writes).toEqual(['first']);
    releaseFirst();
    await secondWriteStarted;
    expect(writes).toEqual(['first', 'second']);
    releaseSecond();
  });

  it('queues diagnostic rows without emitting conversation events or touching activity', async() => {
    // risk: UX and liveness — diagnostics cannot make a chat appear newly active or alter the stall it observes.
    const appender = new MemoryConversationAppender();
    const logger = new SullaLogger(appender);
    const conversationEvent = vi.fn();
    const updateActivity = vi.spyOn(ConversationHistoryModel, 'updateActivity');
    logger.on('event', conversationEvent);

    const result = logger.recordChatStallTrace({
      threadId: 'thread_1700000000000_1', runId: 'graph-run-1',
      phase: 'model_activity', source: 'provider_stream', at: 1_700_000_000_000,
    });

    expect(result).toBe('written');
    expect(appender.writes).toHaveLength(0);
    await appender.writesCompleted;
    expect(appender.writes).toHaveLength(2);
    // The canonical JSONL transcript row is persisted before the diagnostic
    // .log row (06dd3296c); find each write by its file type, not its index.
    const diagnostic = appender.writes.find(write => write.path.endsWith('.log'));
    const transcript = appender.writes.find(write => write.path.endsWith('.jsonl'));
    expect(diagnostic?.path).toContain('sulla-desktop_');
    expect(transcript?.path).toContain('conv_');
    const row = JSON.parse(transcript?.contents.trim() ?? '{}') as ConversationEvent;
    expect(row).toMatchObject({ type: 'chat_stall_trace', schemaVersion: 1, phase: 'model_activity' });
    expect(row.threadId).toMatch(/^[a-f0-9]{64}$/);
    expect(conversationEvent).not.toHaveBeenCalled();
    expect(updateActivity).not.toHaveBeenCalled();
  });
});
