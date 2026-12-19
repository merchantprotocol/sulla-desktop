// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

import type { ConversationHistoryEvent } from '@pkg/agent/services/ConversationHistoryReader';
import {
  AgentConversationLogReader,
  type AgentConversationHistorySource,
} from '@pkg/main/agentConversationLog';

class MemoryConversationHistorySource implements AgentConversationHistorySource {
  private nextId = 1;
  private readonly events: ConversationHistoryEvent[] = [];

  append(event: { role: 'user' | 'assistant'; ts: string; content: string }): void {
    const id = this.nextId++;
    this.events.push({
      key: `t:${ id }`,
      source: 'transcript',
      threadId: 'thread-1',
      type: 'message',
      role: event.role,
      ts: event.ts,
      event: { type: 'message', ...event },
    });
  }

  async readConversation(): Promise<ConversationHistoryEvent[]> {
    return [...this.events];
  }

  async latestEvents(): Promise<Map<string, ConversationHistoryEvent[]>> {
    return new Map();
  }

  async firstUserMessages(): Promise<Map<string, ConversationHistoryEvent>> {
    return new Map();
  }
}

describe('AgentConversationLogReader', () => {
  it('keeps transcript entry offsets stable when stored history grows', async() => {
    // risk: activity accuracy — repeated reads need durable identities for each stored transcript record.
    const source = new MemoryConversationHistorySource();
    source.append({ role: 'user', ts: '1', content: 'first' });
    source.append({ role: 'assistant', ts: '2', content: 'second' });
    const reader = new AgentConversationLogReader(source);

    const first = await reader.read('thread-1');

    source.append({ role: 'assistant', ts: '3', content: 'third' });
    const second = await reader.read('thread-1');

    expect(first.entries.map(entry => entry.offset)).toEqual(second.entries.slice(0, 2).map(entry => entry.offset));
    expect(second.entries[2]?.offset).toBeGreaterThan(first.entries[1]?.offset ?? -1);
  });
});
