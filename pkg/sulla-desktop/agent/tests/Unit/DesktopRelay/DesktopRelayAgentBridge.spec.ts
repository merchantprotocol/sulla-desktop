// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import { DesktopRelayAgentBridge } from '../../../../main/cloud/relay/DesktopRelayAgentBridge';
import { DesktopRelayConversationOutbox } from '../../../../main/cloud/relay/DesktopRelayConversationOutbox';
import type { DesktopRelayHistoryPorts, DesktopRelayTimers, RelayFrame } from '../../../../main/cloud/relay/DesktopRelayPorts';
import { DesktopRelayTurnScribe } from '../../../../main/cloud/relay/DesktopRelayTurnScribe';

type AgentMessage = { type: string; data?: unknown };

class BridgeHarness {
  readonly frames: RelayFrame[] = [];
  readonly scribed: { conversationId: string; role: string; content: string; id?: string }[] = [];
  handler: ((message: AgentMessage) => unknown) | null = null;
  readonly channel = {
    connect:   vi.fn(),
    send:      vi.fn(),
    onMessage: vi.fn((_channel: string, handler: (message: AgentMessage) => unknown) => { this.handler = handler }),
  };

  readonly history: DesktopRelayHistoryPorts = {
    scribe:          vi.fn(async(turn) => { this.scribed.push(turn) }),
    acceptUserTurn:  vi.fn().mockResolvedValue('accepted'),
    deriveMessageId: (conversationId, role, content) => `id:${ role }:${ content }`,
  };

  readonly log = { log: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  readonly timers = { now: () => 0, setTimeout: vi.fn(), clearTimeout: vi.fn(), setInterval: vi.fn(), clearInterval: vi.fn() } as unknown as DesktopRelayTimers;
  readonly outbox = new DesktopRelayConversationOutbox({ deviceId: 'desk-1', send: frame => this.frames.push(frame), sendUnchecked: vi.fn() }, this.timers, this.log);
  readonly cards = { registerMobileCard: vi.fn().mockResolvedValue(undefined) };
  readonly terminal = { record: vi.fn().mockResolvedValue(true) };
  readonly bridge = new DesktopRelayAgentBridge(() => this.channel, this.outbox, new DesktopRelayTurnScribe(this.history, this.log), this.cards, async() => 'desk-1', this.log, this.terminal);

  emit(type: string, data: Record<string, unknown>): Promise<void> {
    return this.handler!({ type, data }) as Promise<void>;
  }

  assistant(kind: string, content: string, threadId = 'c1'): Promise<void> {
    return this.emit('assistant_message', { kind, content, thread_id: threadId });
  }

  done(threadId = 'c1'): Promise<void> {
    return this.emit('relay_dispatch_complete', { relayRunId: 'r1', outcome: 'accepted', thread_id: threadId });
  }

  framesOf(type: string): RelayFrame[] { return this.frames.filter(frame => frame.type === type) }
}

function bridged(): BridgeHarness {
  const h = new BridgeHarness();
  h.outbox.registerRun('c1', 'r1');
  h.outbox.beginRun('c1');
  h.bridge.ensureBridged();
  h.bridge.ensureBridged();
  expect(h.channel.onMessage).toHaveBeenCalledOnce();
  expect(h.channel.connect).toHaveBeenCalledWith('mobile-relay');
  return h;
}

describe('DesktopRelayAgentBridge', () => {
  it('records only a recognized host outcome for scoped runs; missing completion evidence stays unknown', async() => {
    // risk: a reconnect presents an unknown execution as successfully completed.
    const h = new BridgeHarness();
    const thread = 'remote_fixture_1234';
    const binding = { accountId: 'account', workspaceId: 'workspace', hostDeviceId: 'desk-1', viewerId: 'viewer', viewerKey: 'fixture-key' };
    h.outbox.registerRun(thread, 'r1', binding);
    h.outbox.beginRun(thread);
    h.bridge.ensureBridged();
    await h.done(thread);
    expect(h.framesOf('done')[0]).toMatchObject({ outcome: 'unknown', clientRunId: 'r1' });
    expect(h.scribed).toEqual([]);

    expect(h.terminal.record).not.toHaveBeenCalled();
    h.outbox.registerRun(thread, 'r2', binding);
    h.outbox.beginRun(thread);
    await h.emit('transfer_data', { content: 'graph_execution_complete', stopReason: 'error', thread_id: thread });
    await h.emit('relay_dispatch_complete', { relayRunId: 'r2', outcome: 'accepted', thread_id: thread });
    expect(h.terminal.record).toHaveBeenCalledOnce();
    expect(h.terminal.record).toHaveBeenCalledWith({ ...binding, thread, run: 'r2', outcome: 'failed' });
    expect(h.scribed).toEqual([]);
    expect(h.framesOf('done')[1]).toMatchObject({ outcome: 'failed', clientRunId: 'r2' });
  });

  it('commits each streamed segment at its boundary and reuses the last id for done', async() => {
    // risk: data loss — multi-segment runs used to reach mobile with only their last segment.
    const h = bridged();
    await h.assistant('streaming', 'First part');
    await h.assistant('streaming_complete', '');
    await h.assistant('streaming', 'Second part');
    await h.done();

    expect(h.framesOf('message').map(frame => frame.content)).toEqual(['First part', 'Second part']);
    expect(h.framesOf('done')).toEqual([expect.objectContaining({ type: 'done', content: 'Second part', id: 'id:assistant:Second part', conversationId: 'c1' })]);
    expect(h.scribed.filter(turn => turn.role === 'assistant').map(turn => turn.content)).toEqual(['First part', 'Second part']);
  });

  it('keeps a regenerated logical reply on the same frame id across attempts and timestamps', async() => {
    // risk: duplicate assistant rows — a retry of one mobile run must reuse the same producer key.
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-01T00:00:00.000Z'));
      const first = bridged();
      const second = bridged();
      const legacyId = (conversationId: string, role: string, content: string, ts: string) => `${ conversationId }:${ role }:${ ts }:${ content }`;
      first.history.deriveMessageId = vi.fn(legacyId);
      second.history.deriveMessageId = vi.fn(legacyId);
      const firstProducer = {
        producerKind: 'assistant_reply', runId: 'graph-attempt-1', replyId: 'relay:c1:r1:r1', attempt: 0, streamId: 'stream-1', segment: 0,
      };
      const retryProducer = {
        producerKind: 'assistant_reply', runId: 'graph-attempt-2', replyId: 'relay:c1:r1:r1', attempt: 1, streamId: 'stream-2', segment: 0,
      };

      await first.emit('assistant_message', { kind: 'progress', thread_id: 'c1', content: 'Same logical reply', producer: firstProducer });
      vi.setSystemTime(new Date('2026-12-01T00:00:01.000Z'));
      await second.emit('assistant_message', { kind: 'progress', thread_id: 'c1', content: 'Same logical reply', producer: retryProducer });

      const firstFrame = first.framesOf('message')[0];
      const retryFrame = second.framesOf('message')[0];
      expect(retryFrame.id).toBe(firstFrame.id);
      expect(first.history.deriveMessageId).not.toHaveBeenCalled();
      expect(second.history.deriveMessageId).not.toHaveBeenCalled();
      expect(first.scribed[0]).toMatchObject({ id: firstFrame.id });
      expect(second.scribed[0]).toMatchObject({ id: retryFrame.id });
    } finally {
      vi.useRealTimers();
    }
  });

  it('falls back to top-level producer fields when the producer envelope is absent', async() => {
    // risk: compatibility — graph events using the existing top-level identity shape must remain stable.
    const h = bridged();
    await h.emit('assistant_message', {
      kind: 'progress', thread_id: 'c1', content: 'Top-level identity',
      producerKind: 'assistant_reply', runId: 'graph-run', replyId: 'reply-legacy', attempt: 1, streamId: 'stream-legacy', segment: 2,
    });

    expect(h.framesOf('message')[0].id).toBe('relay-reply:c1:r1:reply-legacy:s2');
  });

  it('preserves a committed frame id when the exact frame is delivered again', async() => {
    // risk: duplicate rows on reconnect — the outbox must not replace a committed producer key.
    const h = bridged();
    await h.emit('assistant_message', {
      kind: 'progress', thread_id: 'c1', content: 'Delivered reply',
      producer: { producerKind: 'assistant_reply', runId: 'graph-run', replyId: 'reply-1', attempt: 1, streamId: 'stream-1', segment: 0 },
    });
    const committed = h.framesOf('message')[0];

    h.outbox.sendChatFrame('c1', committed);

    expect(h.framesOf('message').map(frame => frame.id)).toEqual([committed.id, committed.id]);
  });

  it('keeps distinct replies and segments even when their text is identical', async() => {
    // risk: data loss — text equality must not suppress a different logical reply or segment.
    const h = bridged();
    await h.emit('assistant_message', {
      kind: 'progress', thread_id: 'c1', content: 'Repeated words',
      producer: { producerKind: 'assistant_reply', runId: 'graph-run', replyId: 'reply-1', attempt: 1, streamId: 'stream-1', segment: 0 },
    });
    await h.emit('assistant_message', {
      kind: 'progress', thread_id: 'c1', content: 'Repeated words',
      producer: { producerKind: 'assistant_reply', runId: 'graph-run', replyId: 'reply-1', attempt: 1, streamId: 'stream-2', segment: 1 },
    });
    await h.emit('assistant_message', {
      kind: 'progress', thread_id: 'c1', content: 'Repeated words',
      producer: { producerKind: 'assistant_reply', runId: 'graph-run', replyId: 'reply-2', attempt: 1, streamId: 'stream-3', segment: 0 },
    });

    const frames = h.framesOf('message');
    expect(frames).toHaveLength(3);
    expect(frames.every(frame => frame.content === frames[0].content)).toBe(true);
    expect(new Set(frames.map(frame => frame.id)).size).toBe(3);
  });

  it('reuses the committed producer id when progress after streaming_complete omits its producer', async() => {
    // risk: duplicate assistant rows — Mobile must upsert repeated delivery of one producer identity.
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-01T00:00:00.000Z'));
      const h = bridged();
      h.history.deriveMessageId = (conversationId, role, content, ts) => `${ conversationId }:${ role }:${ ts }:${ content }`;
      const producer = { producerKind: 'assistant_reply', runId: 'graph-run', replyId: 'reply-1', attempt: 1, streamId: 'stream-1', segment: 0 };
      await h.emit('assistant_message', { kind: 'streaming', thread_id: 'c1', content: 'Answer', producer });
      await h.emit('assistant_message', { kind: 'streaming_complete', thread_id: 'c1', producer });
      vi.setSystemTime(new Date('2026-12-01T00:00:01.000Z'));
      await h.emit('assistant_message', { kind: 'progress', thread_id: 'c1', content: 'Answer' });
      await h.done();

      const ids = h.framesOf('message').map(frame => frame.id);
      expect(ids).toEqual(['relay-reply:c1:r1:reply-1:s0', 'relay-reply:c1:r1:reply-1:s0']);
      expect(new Set(ids).size).toBe(1);
      expect(h.scribed.filter(turn => turn.role === 'assistant').map(turn => turn.id)).toEqual(ids);
      expect(h.framesOf('done')[0]).toMatchObject({ content: 'Answer', id: 'relay-reply:c1:r1:reply-1:s0' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('scribes a streaming-only reply once at done', async() => {
    // risk: data loss — a run with no progress message still lands in history.
    const h = bridged();
    await h.assistant('streaming', 'Only');
    await h.assistant('streaming', 'Only streamed');
    await h.done();

    expect(h.framesOf('chunk').map(frame => frame.delta)).toEqual(['Only', 'Only streamed']);
    expect(h.scribed.filter(turn => turn.role === 'assistant')).toEqual([expect.objectContaining({ role: 'assistant', content: 'Only streamed', id: 'id:assistant:Only streamed' })]);
    expect(h.framesOf('done')[0]).toMatchObject({ content: 'Only streamed', id: 'id:assistant:Only streamed' });
  });

  it('de-duplicates consecutive activity and scribes it as a tool turn', async() => {
    // risk: data accuracy — history shows what the agent did, once.
    const h = bridged();
    await h.assistant('thinking', 'Reading files');
    await h.assistant('thinking', 'Reading files');

    expect(h.framesOf('activity')).toEqual([{ type: 'activity', message: 'Reading files', conversationId: 'c1', deviceId: 'desk-1', clientRunId: 'r1', userMessageId: 'r1' }]);
    expect(h.scribed).toEqual([expect.objectContaining({ role: 'tool', content: 'Reading files' })]);
  });

  it('sends rich cards as versioned envelopes without extra event metadata', async() => {
    // risk: privacy — only whitelisted card fields are persisted and relayed.
    const h = bridged();
    await h.emit('assistant_message', { kind: 'tool_question', thread_id: 'c1', content: 'Pick one', toolQuestion: { q: 1 }, secretToken: 'nope' });

    expect(h.cards.registerMobileCard).toHaveBeenCalledWith('c1', 'tool_question', expect.objectContaining({ kind: 'tool_question' }));
    const card = h.framesOf('card')[0];
    expect(JSON.parse(card.content as string)).toEqual({ sullaCard: { version: 1, kind: 'tool_question', deviceId: 'desk-1', content: 'Pick one', toolQuestion: { q: 1 } } });
    expect(card.content).not.toContain('nope');
  });

  it('processes one thread in order even when a scribe is slow', async() => {
    // risk: data accuracy — done must never overtake the segment before it.
    const h = bridged();
    let release!: () => void;
    vi.mocked(h.history.scribe).mockImplementationOnce(async(turn) => {
      await new Promise<void>(resolve => { release = resolve });
      h.scribed.push(turn);
    });
    const slow = h.assistant('progress', 'Slow commit');
    const done = h.done();
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(release).toBeTypeOf('function');
    expect(h.framesOf('done')).toEqual([]);
    release();
    await Promise.all([slow, done]);

    expect(h.frames.map(frame => frame.type)).toEqual(['message', 'done']);
  });

  it('does not publish an unsaved assistant turn or a successful terminal event', async() => {
    // risk: live transcript must not advertise a commit that cannot be recovered.
    const h = bridged();
    vi.mocked(h.history.scribe).mockRejectedValueOnce(new Error('local commit failed'));
    await h.assistant('progress', 'not saved');
    await h.done();
    expect(h.frames.map(frame => frame.type)).toEqual(['error']);
    expect(h.frames[0]).toMatchObject({ reason: 'relay_history_unavailable', clientRunId: 'r1' });
  });

  it('drops assistant frames without a thread id', async() => {
    // risk: privacy — an unroutable reply must not be sent anywhere.
    const h = bridged();
    await h.emit('assistant_message', { kind: 'progress', content: 'orphan' });
    expect(h.frames).toEqual([]);
    expect(h.scribed).toEqual([]);
  });
});
