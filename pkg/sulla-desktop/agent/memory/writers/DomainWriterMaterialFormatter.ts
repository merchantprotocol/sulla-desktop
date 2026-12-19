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

/**
 * Turns persisted conversation_messages into the observer message a writer
 * reviews: a flattened plain-text transcript under the observer framing
 * ("here is a conversation to observe; record memory; take no action"),
 * followed by the exact provenance every write must carry.
 */
export class DomainWriterMaterialFormatter {
  constructor(
    private readonly maxCharsPerMessage = 4_000,
    private readonly transcript = new MemoryTranscriptBuilder(),
  ) {}

  /** True when the range holds no text worth a model call (only empty or tool-only rows). */
  isEmpty(messages: readonly WriterMaterialMessage[]): boolean {
    return messages.every(message => !this.text(message));
  }

  format(messages: readonly WriterMaterialMessage[], range: WriterRangeProvenance): string {
    const context = messages
      .map(message => ({ role: this.role(message), content: this.text(message), metadata: { source: message.source ?? undefined } }))
      .filter(message => message.content);

    return this.transcript.build(context, this.instruction(range));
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
