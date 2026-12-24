// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { MessageConversationHit, ToolCallHit, ToolCallSearchResult, ToolCallThreadInfo } from './ToolCallSearchService';

/** Renders a ToolCallSearchResult as the readable text both conversation-search tools return. */
export class ToolCallSearchFormatter {
  constructor(private readonly readAction: string) {}

  /** The full answer: tool-call hits, then conversations whose messages matched, then notes. */
  format(result: ToolCallSearchResult): string {
    const sections = [this.heading(result), this.callSection(result)];
    const conversations = this.conversationSection(result);
    if (conversations) sections.push(conversations);
    if (result.notes.length) sections.push(`Notes:\n${ result.notes.map(note => `- ${ note }`).join('\n') }`);
    return sections.filter(Boolean).join('\n\n');
  }

  /** True when the search found nothing at all. */
  isEmpty(result: ToolCallSearchResult): boolean {
    return result.calls.length === 0 && result.conversations.length === 0;
  }

  /** A one-line description of what was searched. */
  describe(result: ToolCallSearchResult): string {
    const request = result.request;
    const parts: string[] = [];
    if (request.query) parts.push(`"${ request.query }"`);
    if (request.tool) parts.push(`tool ${ request.tool }`);
    if (request.failedOnly) parts.push('failed only');
    if (request.since) parts.push(`since ${ this.when(request.since.toISOString()) }`);
    if (request.before) parts.push(`before ${ this.when(request.before.toISOString()) }`);
    if (request.agent) parts.push(`agent ${ request.agent }`);
    if (request.jobId) parts.push(`job ${ request.jobId }`);
    if (request.conversationId) parts.push(`conversation ${ request.conversationId }`);
    if (request.tag) parts.push(`tag ${ request.tag }`);
    if (request.excludeConversationIds.length) parts.push(`excluding ${ request.excludeConversationIds.join(', ') } and their workers`);
    return parts.join(' · ');
  }

  private heading(result: ToolCallSearchResult): string {
    return `Search: ${ this.describe(result) }`;
  }

  private callSection(result: ToolCallSearchResult): string {
    if (result.calls.length === 0) return 'Tool calls: none found.';
    const total = `${ result.callTotalIsMinimum ? 'at least ' : '' }${ result.callTotal.toLocaleString('en-US') }`;
    const more = result.callTotal - result.calls.length;
    const moreText = more > 0
      ? ` ${ result.callTotalIsMinimum ? 'About ' : '' }${ more.toLocaleString('en-US') } more not shown; raise "limit" (max 50) or add filters.`
      : '';
    const lines = result.calls.map((hit, index) => this.call(hit, index + 1));
    return `Tool calls: showing ${ result.calls.length } of ${ total }, newest first.${ moreText }\n\n${ lines.join('\n\n') }`;
  }

  private call(hit: ToolCallHit, index: number): string {
    const status = hit.outcome === 'failed' ? 'FAILED' : hit.outcome;
    const lines = [
      `[${ index }] ${ hit.toolName } — ${ status } — ${ this.when(hit.at) }`,
      `    where: ${ this.where(hit.thread) }`,
      ...(hit.tags.length ? [`    tags: ${ hit.tags.join(', ') }`] : []),
      `    args:\n${ this.indent(hit.args, 6) }`,
    ];
    if (hit.outcome === 'no result recorded') lines.push('    result: no result recorded (still running, or the worker stopped before it finished)');
    else lines.push(`    result:\n${ this.indent(hit.result || '(empty)', 6) }`);
    return lines.join('\n');
  }

  private conversationSection(result: ToolCallSearchResult): string {
    if (result.conversations.length === 0) return '';
    const total = `${ result.conversationTotalIsMinimum ? 'at least ' : '' }${ result.conversationTotal }`;
    const lines = result.conversations.map(hit => this.conversation(hit));
    return `Conversations whose messages match: showing ${ result.conversations.length } of ${ total }. Call ${ this.readAction } with an id to read one:\n${ lines.join('\n') }`;
  }

  private conversation(hit: MessageConversationHit): string {
    const words = hit.totalTerms > 1 ? `, ${ hit.matchedTerms }/${ hit.totalTerms } words` : '';
    const tags = hit.tags.length ? ` · tags ${ hit.tags.join(', ') }` : '';
    return `- ${ this.where(hit.thread) } — ${ this.when(hit.latestAt) } (${ hit.matches } matching message${ hit.matches === 1 ? '' : 's' }${ words })${ tags }\n    …${ hit.snippet }…`;
  }

  private where(thread: ToolCallThreadInfo): string {
    const worker = thread.jobId || thread.jobLabel
      ? ` · worker${ thread.jobLabel ? ` "${ thread.jobLabel }"` : '' }${ thread.agentId ? ` (agent ${ thread.agentId })` : '' }${ thread.jobId ? ` job ${ thread.jobId }` : '' }`
      : thread.agentId ? ` · agent ${ thread.agentId }` : '';
    const conversation = thread.conversationId && thread.conversationId !== thread.threadId ? ` (conversation ${ thread.conversationId })` : '';
    const count = thread.messageCount > 0 ? ` · ${ thread.messageCount } msgs` : '';
    return `id=${ thread.threadId }${ conversation }${ worker } · "${ thread.title }"${ count }`;
  }

  private when(ts: string | null | undefined): string {
    if (!ts) return 'unknown time';
    const millis = Date.parse(ts);
    return Number.isFinite(millis) ? new Date(millis).toLocaleString() : 'unknown time';
  }

  private indent(text: string, spaces: number): string {
    const pad = ' '.repeat(spaces);
    return text.split('\n').map(line => `${ pad }${ line }`).join('\n');
  }
}
