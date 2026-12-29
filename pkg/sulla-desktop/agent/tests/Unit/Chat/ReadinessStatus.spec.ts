// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from 'vitest';

import { BackendMessageProjector } from '@pkg/shared/BackendMessageProjector';
import { AgentReadinessStatus, MemoryWaitNoticeStatus } from '@pkg/shared/agentReadinessStatus';
import { TranscriptReporting } from '@pkg/pages/chat/components/transcript/toolGroups';
import { threadStateToRows } from '../../../database/models/ConversationThreadStore';

const id = 'readiness-00000000-0000-4000-8000-000000000001';
describe('transient readiness messages', () => {
  it('updates one wait, clears it on resume and preserves other chats and ordinary messages', () => {
    const messages = [
      { id: 'legacy', channelId: 'chat', threadId: 'one', role: 'assistant', kind: 'progress', content: 'Waiting for Password Vault. Work will continue when it is ready.' },
      { id: 'other', channelId: 'chat', threadId: 'two', role: 'assistant', kind: 'progress', content: 'Waiting for Password Vault. Work will continue when it is ready.' },
      { id: 'answer', channelId: 'chat', threadId: 'one', role: 'assistant', content: 'An ordinary answer' },
    ];
    AgentReadinessStatus.apply(messages, 'chat', 'one', { readinessWaitId: id, readinessState: 'waiting', content: 'Connecting' });
    AgentReadinessStatus.apply(messages, 'chat', 'one', { readinessWaitId: id, readinessState: 'waiting', content: 'Retrying' });
    expect(messages.filter(message => message.id === id)).toHaveLength(1);
    expect(messages.find(message => message.id === id)?.content).toBe('Retrying');
    AgentReadinessStatus.apply(messages, 'chat', 'one', { readinessWaitId: id, readinessState: 'resumed' });
    expect(messages.filter(message => !(message as any).readinessCleared).map(message => message.id)).toEqual(['other', 'answer']);
  });
  it('publishes recovery after a delayed waiting delivery and differentiates connection from locked', async() => {
    const messages: { content: string; state: string }[] = [];
    await AgentReadinessStatus.wait(async(_signal, waiting) => { await Promise.resolve(); waiting('Password Vault'); waiting('vault unlock') }, undefined,
      async(content, status) => { await Promise.resolve(); messages.push({ content, state: status.readinessState }) });
    expect(messages.map(message => message.state)).toEqual(['waiting', 'waiting', 'resumed']);
    expect(messages[0].content).toContain('does not mean the vault is locked');
    expect(messages[1].content).toContain('is locked');
  });
  it('clears a cancelled check without claiming recovery or suppressing the abort', async() => {
    const states: string[] = [];
    await expect(AgentReadinessStatus.wait(async(_signal, waiting) => { await Promise.resolve(); waiting('Password Vault'); throw Object.assign(new Error(), { name: 'AbortError' }) }, undefined,
      async(_content, status) => { await Promise.resolve(); states.push(status.readinessState) })).rejects.toMatchObject({ name: 'AbortError' });
    expect(states).toEqual(['waiting', 'cancelled']);
  });
  it('clears through the real dispatcher without reopening a completed chat', async() => {
    const { createMessageDispatcher } = await import('../../../database/models/MessageDispatcher');
    const ctx = { messages: [], graphRunning: { value: false } } as any;
    const dispatcher = createMessageDispatcher();
    dispatcher.dispatch(ctx, 'chat', 'one', { type: 'assistant_message', data: { readinessWaitId: id, readinessState: 'waiting', content: 'Connecting' } } as any);
    expect(ctx.messages).toHaveLength(1); expect(ctx.graphRunning.value).toBe(false);
    dispatcher.dispatch(ctx, 'chat', 'one', { type: 'assistant_message', data: { readinessWaitId: id, readinessState: 'resumed', content: '' } } as any);
    expect(ctx.messages[0].readinessCleared).toBe(true); expect(ctx.graphRunning.value).toBe(false);
  });
});

describe('transient memory admission notices', () => {
  const noticeId = 'memory-wait:chat:one:00000000-0000-4000-8000-000000000002';

  // Story: Jonathon sees an information-level "Waiting for memory" notice while a start is held, including at the default Standard level
  // Asked: 2026-12-22 · Source: wake-safeguards/ACCEPTANCE.md (W7)
  // Catches: the keyed backend status failing to become the NoticeCard model rendered in the Standard transcript
  it('upserts one keyed notice through the real dispatcher and projects it as a Status card', async() => {
    const { createMessageDispatcher } = await import('../../../database/models/MessageDispatcher');
    const ctx = { messages: [], graphRunning: { value: false } } as any;
    const dispatcher = createMessageDispatcher();
    const waiting = { memoryWaitNoticeId: noticeId, memoryWaitNoticeState: 'waiting', kind: 'notice', content: 'Waiting for memory', timestamp: 123 };

    dispatcher.dispatch(ctx, 'chat', 'one', { type: 'assistant_message', data: waiting } as any);
    dispatcher.dispatch(ctx, 'chat', 'one', { type: 'assistant_message', data: waiting } as any);

    expect(ctx.messages).toHaveLength(1);
    const projected = new BackendMessageProjector().project(ctx.messages[0], { graphRunning: false });
    expect(projected).toMatchObject({ handled: true, message: { kind: 'notice', title: 'Status', text: 'Waiting for memory' } });
  });

  // Story: Jonathon's memory-wait notice disappears when the held start proceeds or aborts, without leaving an empty assistant bubble
  // Asked: 2026-12-22 · Source: wake-safeguards/ACCEPTANCE.md (W7)
  // Catches: clear appending blank chat content or leaving the transient row eligible for rendering
  it('marks the keyed row cleared instead of appending an empty assistant message', () => {
    const messages: any[] = [];
    expect(MemoryWaitNoticeStatus.apply(messages, 'chat', 'one', {
      memoryWaitNoticeId: noticeId, memoryWaitNoticeState: 'waiting', content: 'Waiting for memory', timestamp: 123,
    })).toBe(true);
    expect(MemoryWaitNoticeStatus.apply(messages, 'chat', 'one', {
      memoryWaitNoticeId: noticeId, memoryWaitNoticeState: 'cleared', content: '', timestamp: 124,
    })).toBe(true);

    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ id: noticeId, content: '', readinessCleared: true });
    expect(messages.filter(message => !message.readinessCleared && message.content.trim())).toEqual([]);
  });

  // Story: Jonathon sees the memory hold in both Brief and Standard, then no card after it clears
  // Asked: 2026-12-22 · Source: wake-safeguards/ACCEPTANCE.md (W7)
  // Catches: the transient notice being hidden at Brief or an empty Status card surviving clear
  it('is essential at Brief and Standard and projects no card after clear', () => {
    const backend: any = {
      id: noticeId, channelId: 'chat', threadId: 'one', role: 'assistant', kind: 'notice',
      content: 'Waiting for memory', memoryWaitNoticeId: noticeId, createdAt: 123,
    };
    const projector = new BackendMessageProjector();
    const waiting = projector.project(backend, { graphRunning: false });
    expect(waiting.handled && waiting.message).toBeTruthy();
    const message = waiting.handled ? waiting.message : null;
    expect(new TranscriptReporting().standardEntries([message!] as any, 'fatal')).toHaveLength(1);
    expect(new TranscriptReporting().standardEntries([message!] as any, 'info')).toHaveLength(1);

    backend.content = '';
    backend.readinessCleared = true;
    expect(projector.project(backend, { graphRunning: false })).toEqual({ handled: true, message: null });
  });

  // Story: Jonathon never sees an old memory-hold notice after reopening a chat, even if the app quit mid-wait
  // Asked: 2026-12-22 · Source: wake-safeguards/ACCEPTANCE.md (W7)
  // Catches: live-only memory status leaking into conversation rows and reappearing on reload
  it('does not map waiting or cleared memory notices into durable conversation rows', () => {
    const ordinary = { id: 'answer', kind: 'sulla', text: 'Done', createdAt: 122 };
    const waiting = { id: noticeId, kind: 'notice', text: 'Waiting for memory', memoryWait: true, createdAt: 123 };
    const cleared = { ...waiting, text: '', readinessCleared: true };

    expect(threadStateToRows('one', { thread: { messages: [ordinary, waiting] } } as any).map(row => row.payload?.id)).toEqual(['answer']);
    expect(threadStateToRows('one', { thread: { messages: [ordinary, cleared] } } as any).map(row => row.payload?.id)).toEqual(['answer']);
  });
});
