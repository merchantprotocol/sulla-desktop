// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { MemoryTranscriptBuilder } from '../../utils/MemoryTranscriptBuilder';
import type { MemoryDomain } from '../writerInbox/MemoryDomainCatalog';
import { TranscriptMaterialKey } from './TranscriptMaterialKey';
import type { WriterMaterialMessage } from '../../app/Repositories/DomainWriterMaterialRepository';

export interface WriterRangeProvenance {
  domain: MemoryDomain;
  threadId: string;
  conversationId: string;
  agentId: string | null;
  /** Bookmark read before the range: everything up to it was already reviewed. */
  bookmarkSeq: string;
  fromSeq: string;
  toSeq: string;
}

export interface WriterRangePrefixSelection {
  readonly messages:  readonly WriterMaterialMessage[];
  /** Formatted observer message, or null when the selected prefix holds no reviewable text. */
  readonly formatted: string | null;
}

/**
 * Turns persisted conversation_messages into the observer message a writer
 * reviews: a flattened plain-text transcript under the observer framing
 * ("here is a conversation to observe; record memory; take no action"),
 * followed by the exact provenance every write must carry.
 */
export class DomainWriterMaterialFormatter {
  /**
   * Default JSON-encoded UTF-8 byte cap per reviewed range (80 KiB). Leaves
   * headroom below CLI stdin caps (e.g. Antigravity's 128 KiB encoded limit)
   * for the domain system prompt and wrapper framing.
   */
  static readonly DEFAULT_MAX_RANGE_ENCODED_BYTES = 80 * 1024;

  constructor(
    private readonly maxCharsPerMessage = 4_000,
    private readonly transcript = new MemoryTranscriptBuilder(),
    private readonly maxRangeEncodedBytes = DomainWriterMaterialFormatter.DEFAULT_MAX_RANGE_ENCODED_BYTES,
  ) {}

  /** True when the range holds no text worth a model call (only empty or tool-only rows). */
  isEmpty(messages: readonly WriterMaterialMessage[]): boolean {
    return messages.every(message => !this.text(message));
  }

  /** UTF-8 byte length of a prompt when JSON-encoded for stream-json CLI transports. */
  static encodedByteLength(prompt: string): number {
    return Buffer.byteLength(`${ JSON.stringify({ event: 'user', message: { content: prompt } }) }\n`, 'utf8');
  }

  /**
   * Selects the longest leading prefix of `messages` whose formatted observer
   * prompt fits within `maxRangeEncodedBytes` (always at least 1 message so
   * progress never stalls). Empty-only ranges advance in one shot without a
   * model call.
   */
  fitPrefix(
    messages: readonly WriterMaterialMessage[],
    range: Omit<WriterRangeProvenance, 'fromSeq' | 'toSeq'>,
  ): WriterRangePrefixSelection {
    if (!messages.length) return { messages: [], formatted: null };
    if (this.isEmpty(messages)) return { messages, formatted: null };

    const formatCount = (count: number): string => {
      const slice = messages.slice(0, count);
      return this.format(slice, {
        ...range,
        fromSeq: slice[0].seq,
        toSeq:   slice[slice.length - 1].seq,
      });
    };

    const budget = this.maxRangeEncodedBytes;
    const full = formatCount(messages.length);
    if (!Number.isFinite(budget) || budget <= 0 || DomainWriterMaterialFormatter.encodedByteLength(full) <= budget) {
      return { messages, formatted: full };
    }

    // Binary search for the largest prefix count in [1, messages.length - 1]
    // whose JSON-encoded byte length fits within the budget.
    let low = 1;
    let high = messages.length - 1;
    let bestCount = 0;
    let bestFormatted: string | null = null;
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      const candidate = formatCount(mid);
      if (DomainWriterMaterialFormatter.encodedByteLength(candidate) <= budget) {
        bestCount = mid;
        bestFormatted = candidate;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }

    if (bestCount >= 1 && bestFormatted !== null) {
      const prefix = messages.slice(0, bestCount);
      return { messages: prefix, formatted: this.isEmpty(prefix) ? null : bestFormatted };
    }

    // Even a single message exceeded the encoded byte cap (e.g. heavy UTF-8 or
    // JSON escaping). Clip that single message's content so progress never stalls.
    const single = messages[0];
    if (this.isEmpty([single])) return { messages: [single], formatted: null };
    const singleRange: WriterRangeProvenance = { ...range, fromSeq: single.seq, toSeq: single.seq };
    const clippedSingle = this.fitSingleMessage(single, singleRange, budget);
    return { messages: [single], formatted: clippedSingle };
  }

  format(messages: readonly WriterMaterialMessage[], range: WriterRangeProvenance): string {
    const context = messages
      .map(message => ({ role: this.role(message), content: this.text(message), metadata: { source: message.source ?? undefined } }))
      .filter(message => message.content);

    return this.transcript.build(context, this.instruction(range));
  }

  private fitSingleMessage(
    message: WriterMaterialMessage,
    range: WriterRangeProvenance,
    budgetBytes: number,
  ): string {
    const raw = String(message.content ?? '').trim();
    let maxChars = Math.min(raw.length, this.maxCharsPerMessage);
    let formatted = this.format([{ ...message, content: raw.slice(0, maxChars) }], range);
    while (maxChars > 64 && DomainWriterMaterialFormatter.encodedByteLength(formatted) > budgetBytes) {
      maxChars = Math.max(64, Math.floor(maxChars * 0.6));
      const omitted = raw.length - maxChars;
      const truncated = `${ raw.slice(0, maxChars) } [… ${ omitted } chars omitted]`;
      formatted = this.format([{ ...message, content: truncated }], range);
    }
    return formatted;
  }

  private instruction(range: WriterRangeProvenance): string {
    return [
      `Review this range for the ${ range.domain } domain only. Recording memory through the direct domain-memory tools (search_domain_memory, list_domain_memory, add_domain_memory, merge_domain_memory_evidence, supersede_domain_memory, archive_domain_memory) is the one action you may take.`,
      'Search your domain memory first, then add, merge evidence, supersede a correction, archive, or skip. Skipping is the normal outcome.',
      'Provenance for every write in this range:',
      `- source_thread_id: ${ range.threadId }`,
      `- source_conversation_id: ${ range.conversationId }`,
      ...(range.agentId ? [`- source_agent_id: ${ range.agentId }`] : []),
      `- from_seq: ${ range.fromSeq }`,
      `- to_seq: ${ range.toSeq }`,
      `(Messages up to seq ${ range.bookmarkSeq } of this conversation were reviewed earlier.)`,
      ...(TranscriptMaterialKey.isTranscript(range.conversationId)
        ? ['(This is a sub-agent or worker job thread read from its transcript: copy source_conversation_id exactly as given; seqs are transcript row ids.)']
        : []),
    ].join('\n');
  }

  private role(message: WriterMaterialMessage): string {
    if (message.role === 'user' || message.role === 'assistant') return message.role;
    return message.role === 'tool' || message.kind === 'tool' ? 'tool' : message.role;
  }

  private text(message: WriterMaterialMessage): string {
    if (message.role === 'system') return '';
    const raw = String(message.content ?? '').trim();
    if (!raw) return '';
    const clipped = raw.length > this.maxCharsPerMessage
      ? `${ raw.slice(0, this.maxCharsPerMessage) } [… ${ raw.length - this.maxCharsPerMessage } chars omitted]`
      : raw;

    return message.toolName && this.role(message) === 'tool' ? `[tool result ${ message.toolName }] ${ clipped }` : clipped;
  }
}
