// SPDX-License-Identifier: GPL-2.0-or-later
import '../../Support/TestHomeEnv';

import { describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';

import type { ChatMessage } from '@pkg/agent/database/registry/AgentPersonaRegistry';
import { createMessageDispatcher } from '../../../database/models/MessageDispatcher';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false }, safeStorage: {} }));
vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: { invoke: vi.fn(), send: vi.fn(), sendSync: vi.fn(), on: vi.fn(), removeListener: vi.fn() } }));
vi.mock('@pkg/pages/agent/ChatInterface', () => ({ ChatInterface: class {} }));

/** One chat thread fed through the real dispatcher, as the app's message bus delivers it. */
class ThreadFixture {
  readonly context = {
    messages: ref<ChatMessage[]>([]).value,
    graphRunning: ref(true),
    currentActivity: ref(''),
    toolRunIdToMessageId: new Map(),
    registry: { setLoading() {} },
  };

  private readonly dispatcher = createMessageDispatcher();

  constructor(readonly threadId = 'thread-1') {}

  chunk(content: string, replySegment: number, agentId = 'root'): void {
    this.assistant(agentId, { content, role: 'assistant', kind: 'streaming', replyStreamId: 'reply-1', replySegment });
  }

  thinking(content: string, agentId = 'root'): void {
    this.assistant(agentId, { content, role: 'assistant', kind: 'thinking' });
  }

  toolCard(toolRunId: string): void {
    this.dispatcher.dispatch(this.context as any, 'root', this.threadId, {
      type: 'progress', data: { phase: 'tool_call', toolRunId, toolName: 'read_file', args: { path: 'a.txt' }, thread_id: this.threadId },
    } as any);
  }

  openThinking(): string[] {
    return this.context.messages
      .filter(message => message.kind === 'thinking' && !(message as any)._completed)
      .map(message => message.content);
  }

  private assistant(agentId: string, data: Record<string, unknown>): void {
    this.dispatcher.dispatch(this.context as any, agentId, this.threadId, { type: 'assistant_message', data: { ...data, thread_id: this.threadId } } as any);
  }
}

describe('MessageDispatcher: text resuming after thinking', () => {
  // risk: data accuracy — a late chunk of a segment a tool card already sealed must not end live thinking after that card.
  it('keeps thinking after a tool card open when a late chunk updates the sealed segment before it', () => {
    const thread = new ThreadFixture();
    thread.chunk('Let me check', 0);
    thread.toolCard('run-1');
    thread.thinking('Reading the file now');

    thread.chunk('Let me check the file.', 0);

    expect(thread.context.messages.filter(message => message.kind === 'streaming').map(message => message.content))
      .toEqual(['Let me check the file.']);
    expect(thread.openThinking()).toEqual(['Reading the file now']);
  });

  // risk: data accuracy — one agent's text must never end another agent's live thinking in the same thread.
  it('ends only the same agent\'s thinking when its open bubble resumes', () => {
    const thread = new ThreadFixture();
    thread.chunk('Working on it', 0);
    thread.thinking('Root thought');
    thread.thinking('Worker thought', 'worker');

    thread.chunk('Working on it, nearly there', 0);

    expect(thread.openThinking()).toEqual(['Worker thought']);
  });
});
