// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../utils/sullaPaths', () => ({ resolveSullaLogsDir: () => '/tmp/sulla-chat-stall-trace-unit-logs' }));

import { ConversationHistoryModel } from '../../../database/models/ConversationHistoryModel';
import { SullaLogger, type ConversationEvent } from '../../../services/SullaLogger';
import type { ConversationEventAppender } from '../../../services/ConversationEventAppender';

class MemoryConversationAppender implements ConversationEventAppender {
  readonly writes: Array<{ path: string; contents: string }> = [];
  append(path: string, contents: string): void { this.writes.push({ path, contents }) }
}

describe('SullaLogger chat stall trace append', () => {
  afterEach(() => vi.restoreAllMocks());

  it('writes diagnostic rows without emitting conversation events or touching activity', () => {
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
    expect(appender.writes).toHaveLength(2);
    expect(appender.writes[0]?.path).toContain('sulla-desktop_');
    expect(appender.writes[1]?.path).toContain('conv_');
    const row = JSON.parse(appender.writes[1]?.contents.trim() ?? '{}') as ConversationEvent;
    expect(row).toMatchObject({ type: 'chat_stall_trace', schemaVersion: 1, phase: 'model_activity' });
    expect(row.threadId).toMatch(/^[a-f0-9]{64}$/);
    expect(conversationEvent).not.toHaveBeenCalled();
    expect(updateActivity).not.toHaveBeenCalled();
  });
});
