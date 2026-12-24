// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatWindowHistoryRecorder } from '@pkg/main/ChatWindowHistoryRecorder';
import { BackendMessageProjector } from '@pkg/shared/BackendMessageProjector';
import type { Message } from '@pkg/pages/chat/models/Message';

class AppendStore {
  readonly rows = new Map<string, Message>();
  readonly writes: Message[][] = [];
  async appendMessages(_threadId: string, messages: readonly Message[]): Promise<string> {
    this.writes.push([...messages]);
    for (const message of messages) this.rows.set(String(message.id), message);
    return 'tab_Y';
  }
}

const logger = { debug: vi.fn(), warn: vi.fn() };
const frame = (type: string, id: string, timestamp: number, data: Record<string, unknown>) => ({ type, id, timestamp, data: { thread_id: 'thread_X', ...data } });

describe('main-process closed-chat history recorder', () => {
  afterEach(() => { vi.useRealTimers(); vi.clearAllMocks() });

  // Story: Jonathon's closed chat persists each heartbeat card and agent reply exactly once without a mounted renderer
  // Asked: 2026-12-09 · Source: ACCEPTANCE-chat-history-gap.md S1
  // Catches: heartbeat/reply fan-out succeeding live while durable history silently misses or duplicates the rows
  it('records a deterministic heartbeat and de-duplicates repeated terminal reply frames', async() => {
    const store = new AppendStore();
    const recorder = new ChatWindowHistoryRecorder(store, new BackendMessageProjector(), logger);
    await recorder.recordHeartbeat({ id: 'heartbeat:thread_X:100', threadId: 'thread_X', createdAt: 100, intervalMinutes: 5, message: 'Keep going' });
    const reply = frame('assistant_message', 'reply-frame', 200, { role: 'assistant', kind: 'text', content: 'Finished.', standaloneReply: true });
    await recorder.recordOutbound('sulla-desktop', reply);
    await recorder.recordOutbound('sulla-desktop', reply);

    const persisted = [...store.rows.values()];
    expect(persisted.map(row => row.kind)).toEqual(['heartbeat', 'sulla']);
    expect(new Set(persisted.map(row => row.id)).size).toBe(2);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  // Story: Jonathon's sub-agent result that wakes a closed chat persists its result card and following reply
  // Asked: 2026-12-09 · Source: ACCEPTANCE-chat-history-gap.md S2
  // Catches: a closed renderer losing the worker completion turn even though the backend delivered it
  it('persists a completed sub-agent card and the reply that follows it', async() => {
    vi.useFakeTimers();
    const store = new AppendStore();
    const recorder = new ChatWindowHistoryRecorder(store, new BackendMessageProjector(), logger);
    await recorder.recordOutbound('sulla-desktop', frame('workflow_execution_event', 'worker-start', 100, {
      type: 'node_thinking', nodeId: 'worker-1', nodeLabel: 'Worker', content: 'Checking',
    }));
    await recorder.recordOutbound('sulla-desktop', frame('workflow_execution_event', 'worker-done', 150, {
      type: 'sub_agent_completed', nodeId: 'worker-1', nodeLabel: 'Worker', output: 'Result ready',
    }));
    await recorder.recordOutbound('sulla-desktop', frame('assistant_message', 'reply-after-worker', 200, {
      role: 'assistant', kind: 'text', content: 'I incorporated the result.', standaloneReply: true,
    }));

    expect([...store.rows.values()].map(row => [row.kind, 'status' in row ? row.status : undefined])).toEqual([
      ['subagent', 'done'], ['sulla', undefined],
    ]);
  });

  // Story: Jonathon never sees a stale memory-hold notice after reopening a chat that quit mid-wait or cleared normally
  // Asked: 2026-12-22 · Source: wake-safeguards/ACCEPTANCE.md (W7)
  // Catches: the main-process closed-chat recorder persisting either phase of the transient memory status
  it('never persists waiting or cleared memory admission frames', async() => {
    const store = new AppendStore();
    const recorder = new ChatWindowHistoryRecorder(store, new BackendMessageProjector(), logger);
    const noticeId = 'memory-wait:sulla-desktop:thread_X:00000000-0000-4000-8000-000000000005';
    await recorder.recordOutbound('sulla-desktop', frame('assistant_message', 'wait-frame', 100, {
      role: 'assistant', kind: 'notice', content: 'Waiting for memory', memoryWaitNoticeId: noticeId, memoryWaitNoticeState: 'waiting',
    }));
    await recorder.recordOutbound('sulla-desktop', frame('assistant_message', 'clear-frame', 200, {
      role: 'assistant', kind: 'notice', content: '', memoryWaitNoticeId: noticeId, memoryWaitNoticeState: 'cleared',
    }));

    expect(store.writes).toEqual([]);
    expect([...store.rows.values()]).toEqual([]);
  });
});
