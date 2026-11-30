// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// A container agent (Claude Code / Codex in an agent container) that writes a
// `<channel:…>` block must have it DELIVERED to the target exactly once, and
// its live bubble must carry the durable A2A marker (hidden in Standard/Brief,
// an agent-message row in Detailed) — never the raw tag, never silent loss.
// Only the external message bus is mocked; the real ChannelTagExtractor routes.
import '../../Support/TestHomeEnv';

import { beforeEach, describe, expect, it, vi } from 'vitest';

const { send } = vi.hoisted(() => ({ send: vi.fn(async(_channel: string, _message: unknown) => true) }));
vi.mock('../../../services/WebSocketClientService', () => ({ getWebSocketClientService: () => ({ send }) }));
vi.mock('electron', () => ({ default: { app: { getVersion: () => 'test' } }, app: { getVersion: () => 'test', getPath: () => '/tmp', isPackaged: false } }));

import { AgentContainerChannelTagStream } from '../../../services/AgentContainerLauncher';
import { ChannelTagExtractor, CHANNEL_TAG_OVERSIZED_MESSAGE } from '../../../controllers/ChannelTagExtractor';
import { ContainerReplyStream } from '../../../services/ContainerReplyStream';
import { StreamSegmentPolicy } from '../../../services/StreamSegmentPolicy';

const MARKER = /⟦SULLA_A2A:([A-Za-z0-9_-]+)⟧/g;
const context = () => ({ state: { metadata: { agentId: 'opus-worker', wsChannel: 'opus-worker', delegatedJobId: 'job-9' } }, threadId: 'child-thread', channel: 'opus-worker' } as any);
const cards = (text: string) => [...text.matchAll(MARKER)].map(m => JSON.parse(Buffer.from(m[1]!, 'base64url').toString('utf8')));
const prose = (text: string) => text.replace(MARKER, '');
const routed = () => send.mock.calls.filter(call => (call[1] as any)?.type === 'agent_inbox_message').map(call => ({ channel: call[0], ...(call[1] as any).data.envelope }));

/** Replays what runAgentContainer's pump does per segment: append, emit visible content, close. */
class ContainerPumpReplay {
  readonly emitted: string[] = [];
  readonly stream = new AgentContainerChannelTagStream(context(), new ChannelTagExtractor());

  delta(text: string): void { this.stream.append(text); this.emit(); }
  closeSegment(): void { this.emit(); this.stream.closeSegment(); }
  codexItem(text: string): void {
    this.stream.append(`${ this.stream.currentText().trim() ? '\n\n' : '' }${ text }`);
    this.closeSegment();
  }

  finish(): void { this.stream.finish(); this.closeSegment(); }
  private emit(): void { const content = this.stream.visibleContent(); if (content.trim()) this.emitted.push(content); }
}

describe('container provider stream channel delivery', () => {
  beforeEach(() => send.mockClear());

  // risk: lost agent messages — Claude text_delta chunks split a block across a tool (segment) boundary.
  it('routes a Claude block split over deltas and a segment exactly once and shows only its marker', () => {
    const pump = new ContainerPumpReplay();
    pump.delta('Handing off. <channel:account-manager#thr');
    pump.closeSegment();
    pump.delta('_1>private body');
    pump.delta('</channel:account-manager> Done.');
    pump.finish();

    expect(routed()).toEqual([expect.objectContaining({ channel: 'account-manager', targetId: 'thr_1', body: 'private body', from: 'opus-worker', senderJobId: 'job-9' })]);
    const all = pump.emitted.join('|');
    expect(all).not.toMatch(/<\/?channel:/);
    expect(prose(all)).not.toContain('private body');
    expect(cards(all)).toEqual(expect.arrayContaining([expect.objectContaining({ to: 'account-manager', targetId: 'thr_1', body: 'private body', status: 'sent' })]));
    expect(pump.emitted[0]).toBe('Handing off.');
  });

  // risk: duplicate delivery — the same block re-seen at finish or in a later segment is not re-sent.
  it('keeps one delivery per block across segments and the terminal flush', () => {
    const pump = new ContainerPumpReplay();
    pump.codexItem('<channel:heartbeat>ping</channel:heartbeat>');
    pump.codexItem('again <channel:heartbeat>ping</channel:heartbeat>');
    pump.finish();
    expect(routed()).toHaveLength(1);
    const [first, second] = pump.emitted.map(cards);
    expect(first![0].id).toBe(second![0].id);
  });

  // risk: lost agent messages / empty bubble — a Codex tag-only agent_message is routed and leaves only its marker.
  it('routes a Codex tag-only agent message and emits no visible prose', () => {
    const pump = new ContainerPumpReplay();
    pump.codexItem('<channel:coding-manager#job-1>status ok</channel:coding-manager#job-1>');
    pump.finish();

    expect(routed()).toEqual([expect.objectContaining({ channel: 'coding-manager', targetId: 'job-1', body: 'status ok' })]);
    expect(pump.emitted).toHaveLength(1);
    expect(prose(pump.emitted[0]!).trim()).toBe('');
    expect(cards(pump.emitted[0]!)).toEqual([expect.objectContaining({ to: 'coding-manager', body: 'status ok' })]);
  });

  // risk: private A2A data — an oversized block is neither routed nor leaked at overflow or final flush.
  it('replaces an oversized block with the safe notice, routes nothing, releases nothing at finish', () => {
    const stream = new AgentContainerChannelTagStream(context(), new ChannelTagExtractor());
    stream.append('<channel:heartbeat>');
    for (let i = 0; i < 70; i++) stream.append('s'.repeat(1024));
    stream.finish();
    expect(stream.currentText()).toBe(CHANNEL_TAG_OVERSIZED_MESSAGE);
    expect(routed()).toHaveLength(0);
  });

  // risk: data accuracy — malformed, never-closed syntax is ordinary text, released only at the terminal flush, never routed.
  it('releases an unclosed candidate literally only at finish', () => {
    const stream = new AgentContainerChannelTagStream(context(), new ChannelTagExtractor());
    stream.append('See <channel:x> without a closer');
    expect(stream.currentText()).toBe('See ');
    stream.finish();
    expect(stream.currentText()).toBe('See <channel:x> without a closer');
    expect(routed()).toHaveLength(0);
  });

  // risk: lost/leaked agent messages — the real one-bubble container stream (main #2960) must route
  // through the run's channel router: a block split across a tool split is delivered once, and no
  // emitted bubble ever carries the raw tag or its private body.
  describe('through the one-bubble ContainerReplyStream', () => {
    const run = (events: unknown[]) => {
      const emitted: { content: string; kind: string; disposition?: string }[] = [];
      let ids = 0;
      const stream = new ContainerReplyStream(
        (content, kind, _id, disposition) => emitted.push({ content, kind, disposition }),
        new StreamSegmentPolicy(() => `seg-${ ++ids }`),
        () => 0,
        new AgentContainerChannelTagStream(context(), new ChannelTagExtractor()),
      );
      for (const event of events) stream.handleProviderEvent(event);
      stream.close('completed');
      return emitted;
    };
    const text = (t: string) => ({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: t } } });
    const tool = { type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'tool_use', id: 't1', name: 'Read' } } };

    it('delivers a Claude block split across tool work once and never shows it raw', () => {
      const emitted = run([text('Handing off. <channel:account-manager#thr'), tool, text('_1>private body'), text('</channel:account-manager> Done.')]);
      expect(routed()).toEqual([expect.objectContaining({ channel: 'account-manager', targetId: 'thr_1', body: 'private body' })]);
      const bubbles = emitted.filter(e => e.kind === 'streaming').map(e => e.content);
      expect(bubbles.join('|')).not.toMatch(/<\/?channel:/);
      expect(prose(bubbles.join('|'))).not.toContain('private body');
      expect(bubbles[0]).toBe('Handing off.');
      expect(prose(bubbles.at(-1)!).trim()).toBe('Done.');
      expect(emitted.filter(e => e.kind === 'streaming_complete').map(e => e.disposition)).toEqual(['interim', 'final']);
    });

    it('delivers a Codex tag-only message once and leaves no visible prose', () => {
      const emitted = run([{ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: '<channel:coding-manager#job-1>status ok</channel:coding-manager#job-1>' } }]);
      expect(routed()).toEqual([expect.objectContaining({ channel: 'coding-manager', targetId: 'job-1', body: 'status ok' })]);
      for (const bubble of emitted.filter(e => e.kind === 'streaming')) expect(prose(bubble.content).trim()).toBe('');
    });
  });
});
