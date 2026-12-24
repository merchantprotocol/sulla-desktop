// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import * as crypto from 'crypto';
import { getWebSocketClientService } from '../services/WebSocketClientService';
import { resolveAgentIdentity } from '../utils/agentIdentity';
import { PeerReplyResolver } from '../services/PeerReplyResolver';

import type { Extractor, StreamContext } from './Extractor';
import type { NormalizedResponse } from '../languagemodels/BaseLanguageModel';

const OPEN = '<channel:';
const OPENING = /^<channel:([\w.-]+(?:#[\w.-]+)?)([^>]*)>/i;
const MAX_PARTIAL_OPENING = 200;
const MAX_HELD_BLOCK = 64 * 1024;
export const CHANNEL_TAG_OVERSIZED_MESSAGE = '[Channel message was not delivered because it exceeded the 64 KiB limit.]';
export const A2A_CARD_MARKER = '⟦SULLA_A2A:';

interface ChannelCard { id: string; to: string; targetId?: string; body: string; status: 'sent'; }

export interface ChannelTagStreamCheckpoint {
  pending: string;
  discardingOversizedBlock: boolean;
  discardedBlockTail: string;
  fenced: boolean;
  inlineTicks: number;
  lastProcessedCharacter: string;
}


/**
 * Buffers a possible agent-to-agent block until it can be classified. In
 * particular, seeing `>` in `<channel:target>` is not enough to publish it:
 * the body remains private until the matching closing tag arrives. An
 * incomplete/malformed candidate is emitted literally when the stream ends;
 * blocks over 64 KiB are malformed and fail open as plain text to bound RAM.
 */
export class ChannelTagStreamFilter {
  private pending = '';
  private discardingOversizedBlock = false;
  private discardedBlockTail = '';
  private fenced = false;
  private inlineTicks = 0;
  private lastProcessedCharacter = '';

  constructor(
    private readonly onBlock: (target: string, attributes: string, body: string, ctx: StreamContext) => string,
    private readonly onOversizedBlock: () => string = () => CHANNEL_TAG_OVERSIZED_MESSAGE,
  ) {}

  processChunk(chunk: string, ctx: StreamContext): string {
    if (this.discardingOversizedBlock) {
      const combined = this.discardedBlockTail + chunk;
      const closing = this.findClosingTag(combined, 0);
      if (!closing) {
        // Keep a bounded suffix so a closer split over provider chunks is still recognized.
        this.discardedBlockTail = combined.slice(-(MAX_HELD_BLOCK - 1));
        return '';
      }
      this.discardingOversizedBlock = false;
      this.discardedBlockTail = '';
      chunk = combined.slice(closing.index + closing.length);
    }

    this.pending += chunk;
    const { output, remainder } = this.consume(this.pending, ctx, false);
    this.pending = remainder;
    return output;
  }

  processComplete(text: string, ctx: StreamContext): string {
    this.reset();
    return this.consume(text, ctx, true).output;
  }

  /** Whether a possible `<channel:…>` block is open (held back, not yet classified). */
  get holding(): boolean {
    return this.pending.length > 0 || this.discardingOversizedBlock;
  }

  checkpoint(): ChannelTagStreamCheckpoint {
    return {
      pending: this.pending,
      discardingOversizedBlock: this.discardingOversizedBlock,
      discardedBlockTail: this.discardedBlockTail,
      fenced: this.fenced,
      inlineTicks: this.inlineTicks,
      lastProcessedCharacter: this.lastProcessedCharacter,
    };
  }

  restore(checkpoint: ChannelTagStreamCheckpoint): void {
    this.pending = checkpoint.pending;
    this.discardingOversizedBlock = checkpoint.discardingOversizedBlock;
    this.discardedBlockTail = checkpoint.discardedBlockTail;
    this.fenced = checkpoint.fenced;
    this.inlineTicks = checkpoint.inlineTicks;
    this.lastProcessedCharacter = checkpoint.lastProcessedCharacter;
  }

  /** Release an unfinished candidate as ordinary text at the end of a turn. */
  flush(): string {
    // Once a block crosses the cap its body is intentionally lost; never turn a
    // later final flush into a path for publishing that private text.
    const remainder = this.discardingOversizedBlock ? '' : this.pending;
    this.reset();
    return remainder;
  }

  reset(): void {
    this.pending = '';
    this.discardingOversizedBlock = false;
    this.discardedBlockTail = '';
    this.fenced = false;
    this.inlineTicks = 0;
    this.lastProcessedCharacter = '';
  }

  private consume(
    input: string,
    ctx: StreamContext,
    final: boolean,
  ): { output: string; remainder: string } {
    let output = '';
    let i = 0;
    const append = (text: string): void => {
      output += text;
      if (text) this.lastProcessedCharacter = text.at(-1) ?? this.lastProcessedCharacter;
    };

    while (i < input.length) {
      if (!this.inlineTicks && input.startsWith('```', i)) {
        this.fenced = !this.fenced;
        append('```'); i += 3; continue;
      }
      if (!this.fenced && input[i] === '`') {
        let ticks = 1;
        while (input[i + ticks] === '`') ticks++;
        this.inlineTicks = this.inlineTicks ? (this.inlineTicks === ticks ? 0 : this.inlineTicks) : ticks;
        append('`'.repeat(ticks)); i += ticks; continue;
      }
      if (!this.fenced && !this.inlineTicks && input[i] === '<') {
        const tail = input.slice(i);
        if (OPEN.toLowerCase().startsWith(tail.toLowerCase()) && !final) return { output, remainder: tail };

        if (tail.toLowerCase().startsWith(OPEN)) {
          const opening = OPENING.exec(tail);
          if (!opening) {
            if (!final && !tail.includes('>') && tail.length <= MAX_PARTIAL_OPENING) return { output, remainder: tail };
            append(input[i++]);
            continue;
          }

          const target = opening[1]!;
          const attributes = opening[2] ?? '';
          const closing = this.findClosingTag(tail, opening[0].length);
          const closeAt = closing?.index ?? -1;
          if (!closing) {
            // A nested opener invalidates the outer candidate. Preserve its
            // literal prefix, then allow the inner candidate to be classified.
            const nestedAt = tail.toLowerCase().indexOf(OPEN, opening[0].length);
            if (!final && nestedAt >= 0) {
              append(tail.slice(0, nestedAt));
              i += nestedAt;
              continue;
            }
            if (!final && tail.length <= MAX_HELD_BLOCK) return { output, remainder: tail };
            if (tail.length > MAX_HELD_BLOCK) {
              // Oversized candidates are not safe to deliver or display. Tell
              // the user without exposing the body, then discard through the
              // eventual closer using bounded memory.
              append(this.onOversizedBlock());
              if (!final) {
                this.discardingOversizedBlock = true;
                this.discardedBlockTail = tail.slice(-(MAX_HELD_BLOCK - 1));
              }
              i = input.length;
              continue;
            }
            // End-of-reply malformed tags are plain text, never routing syntax.
            append(input[i++]);
            continue;
          }

          const blockLength = closeAt + closing.length;
          const raw = tail.slice(0, blockLength);
          if (blockLength > MAX_HELD_BLOCK) {
            // Oversized blocks are never routed or shown as raw protocol text.
            append(this.onOversizedBlock());
            i += blockLength;
            continue;
          }
          const openingQuote = i > 0 ? input[i - 1] : this.lastProcessedCharacter;
          const following = tail[blockLength];
          if ((openingQuote === '"' || openingQuote === "'") && following === undefined && !final) {
            // Wait one character to tell a quoted example from a real message.
            return { output, remainder: tail };
          }
          if ((openingQuote === '"' || openingQuote === "'") && following === openingQuote) {
            append(raw);
            i += blockLength;
            continue;
          }

          const body = tail.slice(opening[0].length, closeAt);
          append(this.onBlock(target, attributes, body, ctx));
          i += blockLength;
          continue;
        }
      }
      append(input[i++]);
    }
    return { output, remainder: '' };
  }

  private findClosingTag(text: string, from: number): { index: number; length: number } | undefined {
    // Keep the historical closer grammar (its channel/id need not repeat the
    // opener's selector); routing always uses the opener target above.
    const closingPattern = /<\/channel:[\w.-]+(?:#[\w.-]+)?>/ig;
    closingPattern.lastIndex = from;
    const match = closingPattern.exec(text);
    return match ? { index: match.index, length: match[0].length } : undefined;
  }
}

/** Routes completed channel blocks while the filter keeps their live body private. */
export class ChannelTagExtractor implements Extractor {
  readonly name = 'channel';
  private streamFilter: ChannelTagStreamFilter;
  private dispatchedBodies = new Map<string, string>();

  constructor(private readonly peerReplies = new PeerReplyResolver()) {
    this.streamFilter = new ChannelTagStreamFilter((target, attrs, body, ctx) => this.extractBlock(target, attrs, body, ctx));
  }

  enrichPrompt(systemPrompt: string): string { return systemPrompt; }

  processChunk(chunk: string, ctx: StreamContext): string {
    return this.streamFilter.processChunk(chunk, ctx);
  }

  processComplete(reply: NormalizedResponse, ctx: StreamContext): string {
    reply.content = this.streamFilter.processComplete(reply.content, ctx).trim();
    return reply.content;
  }

  flushStream(): string { return this.streamFilter.flush(); }

  reset(): void {
    this.streamFilter.reset();
    this.dispatchedBodies.clear();
  }

  checkpointStream(): ChannelTagStreamCheckpoint {
    return this.streamFilter.checkpoint();
  }

  restoreStream(checkpoint: unknown): void {
    this.streamFilter.restore(checkpoint as ChannelTagStreamCheckpoint);
  }

  private extractBlock(rawTarget: string, attrs: string, rawBody: string, ctx: StreamContext): string {
    const [rawChannel, targetId] = String(rawTarget).trim().split('#', 2);
    const target = rawChannel!.toLowerCase();
    const body = rawBody.trim();
    if (!body) return '';

    const key = `${target}#${targetId || ''}::${body}`;
    let cardMarker = this.dispatchedBodies.get(key);
    if (!cardMarker) {
      const messageId = crypto.randomUUID();
      cardMarker = `${ A2A_CARD_MARKER }${ Buffer.from(JSON.stringify({ id: messageId, to: target, targetId, body, status: 'sent' } satisfies ChannelCard)).toString('base64url') }⟧`;
      this.dispatchedBodies.set(key, cardMarker);
      this.dispatchChannel(ctx, target, body, attrs, targetId, messageId);
    }
    return cardMarker;
  }

  private dispatchChannel(ctx: StreamContext, targetChannel: string, body: string, attrs: string, targetId?: string, messageId = crypto.randomUUID()): void {
    try {
      const senderChannel = ctx.channel || (ctx.state as any)?.metadata?.wsChannel || 'unknown';
      const senderId = resolveAgentIdentity((ctx.state as any)?.metadata) || senderChannel;
      const metadata = (ctx.state as any)?.metadata || {};
      const senderJobId = String(metadata.delegatedJobId || metadata.jobId || '');
      const senderLabel = String(metadata.delegatedTaskLabel || metadata.agentLabel || metadata.agent?.name || senderId);
      const replyToThread: string = metadata.replyToThread || '';
      const fromThreadId: string = ctx.threadId || '';
      // A spawned child reports to its parent's exact session thread, not a same-channel sibling.
      const parentThreadId: string = metadata.isSubAgent
        && String(metadata.workflowParentChannel || '') === targetChannel
        ? String(metadata.parentConversationId || '')
        : '';
      const replyThreadId: string = parentThreadId || replyToThread;
      // The receive side owns hop counting; the sender only names the peer
      // message it is answering so the exchange can be followed.
      const inReplyTo = this.peerReplies.inReplyTo((ctx.state as any)?.messages);
      const ws = getWebSocketClientService();
      Promise.resolve(ws.send(targetChannel, { type: 'agent_inbox_message', data: { receiverChannel: targetChannel, targetThreadId: !targetId && parentThreadId ? parentThreadId : undefined, envelope: { from: senderId, kind: 'peer', body, senderChannel, senderThreadId: fromThreadId || undefined, senderJobId: senderJobId || undefined, senderLabel, targetId, replyToThreadId: !targetId && replyThreadId ? replyThreadId : undefined, ids: { messageId, threadId: fromThreadId || undefined, jobId: senderJobId || undefined, ...(inReplyTo ? { peerExchange: { inReplyTo } } : {}) } } } }))
        .then(delivered => { if (delivered === false) console.warn(`[ChannelTagExtractor] message ${ messageId } to "${ targetChannel }" was not accepted by the message bus`); })
        .catch(err => console.warn(`[ChannelTagExtractor] message ${ messageId } to "${ targetChannel }" failed to send:`, err));
      const action = /\b(?:interrupt|wake)\b/i.test(attrs) ? 'inbox (legacy modifier ignored)' : 'inbox';
      console.log(`[ChannelTagExtractor] routed → channel="${ targetChannel }" from="${ senderChannel }" action=${ action } fromThread=${ fromThreadId.slice(-8) } replyThread=${ replyThreadId.slice(-8) } inReplyTo=${ inReplyTo ? inReplyTo.slice(-8) : '-' } chars=${ body.length }`);
    } catch (err) { console.warn('[ChannelTagExtractor] dispatch failed:', err); }
  }
}
