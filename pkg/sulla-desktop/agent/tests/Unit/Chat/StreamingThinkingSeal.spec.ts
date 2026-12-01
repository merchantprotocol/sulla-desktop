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

  assistant(agentId: string, data: Record<string, unknown>, event?: { id: string; timestamp: number }): void {
    this.dispatcher.dispatch(this.context as any, agentId, this.threadId, {
      type: 'assistant_message', data: { ...data, thread_id: this.threadId }, ...event,
    } as any);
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

describe('MessageDispatcher: event identity', () => {
  const timestamp = 1796000000000;

  it('ignores a redelivered reply or thought and keeps the same words from distinct events', () => {
    const thread = new ThreadFixture();
    const firstThought = { id: 'thought-1', timestamp };
    const secondThought = { id: 'thought-2', timestamp };
    const firstReply = { id: 'reply-1', timestamp: timestamp + 1 };
    const thought = { kind: 'thinking', content: 'Checking the file' };
    const reply = { kind: 'text', content: 'Ready.' };

    thread.assistant('root', thought, firstThought);
    thread.assistant('root', thought, secondThought);
    thread.assistant('root', thought, secondThought);
    thread.assistant('root', reply, firstReply);
    thread.assistant('root', thought, firstThought);
    thread.assistant('root', reply, firstReply);
    thread.assistant('root', reply, { id: 'reply-2', timestamp: timestamp + 2 });

    expect(thread.context.messages.map(({ kind, content }) => ({ kind, content }))).toEqual([
      { kind: 'thinking', content: 'Checking the file\n\nChecking the file' },
      reply,
      reply,
    ]);
  });

  it('rejects replayed text and thought chunks after a renderer restores its raw chat buffer', () => {
    const beforeReload = new ThreadFixture();
    const firstThought = { id: 'first-thought', timestamp };
    const laterThought = { id: 'later-thought', timestamp: timestamp + 1 };
    const text = { id: 'text', timestamp: timestamp + 2 };
    const reply = { kind: 'text', content: 'Done.' };
    const thought = { kind: 'thinking', content: 'Still working.' };

    beforeReload.assistant('root', { kind: 'thinking', content: 'Starting.' }, firstThought);
    beforeReload.assistant('root', thought, laterThought);
    beforeReload.assistant('root', reply, text);

    const afterReload = new ThreadFixture();
    afterReload.context.messages.push(...JSON.parse(JSON.stringify(beforeReload.context.messages)));
    afterReload.assistant('root', thought, { ...laterThought, timestamp: timestamp + 2000 });
    afterReload.assistant('root', reply, { ...text, timestamp: timestamp + 2001 });

    expect(afterReload.context.messages).toEqual(beforeReload.context.messages);
    expect(afterReload.context.messages).toHaveLength(2);
  });

  it('gives two renderers the same saved IDs even if one joins mid-stream', () => {
    const first = new ThreadFixture();
    const second = new ThreadFixture();
    const thought = { kind: 'thinking', content: 'Working', reportingActivity: 'status' };
    const stream = { kind: 'streaming', replyStreamId: 'shared-reply', replySegment: 0 };
    const reply = { kind: 'text', content: 'Files are ready.', standaloneReply: true };
    const replyEvent = { id: 'text', timestamp: timestamp + 3 };

    vi.useFakeTimers();
    try {
      vi.setSystemTime(timestamp);
      first.assistant('root', thought, { id: 'thought', timestamp });
      first.assistant('root', { ...stream, content: 'Files are' }, { id: 'first-packet', timestamp });
      first.assistant('root', { ...stream, content: 'Files are ready.' }, { id: 'second-packet', timestamp: timestamp + 2 });
      first.assistant('root', reply, replyEvent);

      vi.setSystemTime(timestamp + 1000);
      second.assistant('root', thought, { id: 'thought', timestamp });
      second.assistant('root', { ...stream, content: 'Files are ready.' }, { id: 'second-packet', timestamp: timestamp + 2 });
      second.assistant('root', reply, replyEvent);
    } finally {
      vi.useRealTimers();
    }

    expect(first.context.messages.map(message => message.id)).toEqual(second.context.messages.map(message => message.id));
    expect(first.context.messages.map(message => message.id)).toHaveLength(3);
    expect(first.context.messages[1].createdAt).toBe(timestamp);
    expect(second.context.messages[1].createdAt).toBe(timestamp + 2);
  });
});
