// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** A validated tool-call / message search request shared by both conversation-search tools. */
export interface ToolCallSearchRequest {
  query:                  string;
  terms:                  string[];
  /** The query was longer than the cap and was cut. */
  queryTrimmed:           boolean;
  limit:                  number;
  tool?:                  string;
  failedOnly:             boolean;
  since?:                 Date;
  before?:                Date;
  agent?:                 string;
  jobId?:                 string;
  conversationId?:        string;
  tag?:                   string;
  excludeConversationIds: string[];
}

export type ToolCallSearchRequestParse =
  | { ok: true; request: ToolCallSearchRequest }
  | { ok: false; message: string };

export interface ToolCallSearchRequestLimits {
  maxQueryChars: number;
  maxTerms:      number;
  defaultLimit:  number;
  maxLimit:      number;
  maxExcluded:   number;
}

export const DEFAULT_TOOL_CALL_SEARCH_REQUEST_LIMITS: ToolCallSearchRequestLimits = Object.freeze({
  maxQueryChars: 500,
  maxTerms:      8,
  defaultLimit:  10,
  maxLimit:      50,
  maxExcluded:   20,
});

/**
 * Turns raw tool input into a ToolCallSearchRequest: caps the query, splits
 * it into terms, parses ISO or relative times ("7d", "24h", "30m", "2w"),
 * and refuses an empty query with no filter with a clear message.
 */
export class ToolCallSearchRequestParser {
  constructor(
    private readonly limits: ToolCallSearchRequestLimits = DEFAULT_TOOL_CALL_SEARCH_REQUEST_LIMITS,
    private readonly now: () => number = () => Date.now(),
  ) {}

  parse(input: Record<string, unknown>): ToolCallSearchRequestParse {
    const rawQuery = typeof input.query === 'string' ? input.query : input.query === undefined || input.query === null ? '' : String(input.query);
    const flat = rawQuery.replace(/\s+/g, ' ').trim();
    const queryTrimmed = flat.length > this.limits.maxQueryChars;
    const query = queryTrimmed ? flat.slice(0, this.limits.maxQueryChars) : flat;
    const terms = [...new Set(query.toLowerCase().split(' ').filter(Boolean))].slice(0, this.limits.maxTerms);

    const since = this.time(input.since, 'since');
    if (since.error) return { ok: false, message: since.error };
    const before = this.time(input.before, 'before');
    if (before.error) return { ok: false, message: before.error };
    if (since.value && before.value && since.value >= before.value) {
      return { ok: false, message: '"since" must be earlier than "before".' };
    }

    const request: ToolCallSearchRequest = {
      query,
      terms,
      queryTrimmed,
      limit:                  this.limit(input.limit),
      tool:                   this.text(input.tool),
      failedOnly:             input.failedOnly === true || input.failedOnly === 'true',
      since:                  since.value,
      before:                 before.value,
      agent:                  this.text(input.agent),
      jobId:                  this.text(input.jobId),
      conversationId:         this.text(input.conversationId),
      tag:                    this.text(input.tag),
      excludeConversationIds: this.idList(input.excludeConversationIds),
    };
    if (terms.length === 0 && !this.hasFilter(request)) {
      return {
        ok:      false,
        message: 'Give a "query", or at least one filter (tool, failedOnly, since, before, agent, jobId, conversationId, tag) to search with an empty query.',
      };
    }
    return { ok: true, request };
  }

  /** True when the request narrows tool calls by anything other than text. */
  hasFilter(request: ToolCallSearchRequest): boolean {
    return Boolean(request.tool || request.failedOnly || request.since || request.before || request.agent || request.jobId || request.conversationId || request.tag);
  }

  /** True when only tool calls can match (message text has no tool name or outcome). */
  toolCallsOnly(request: ToolCallSearchRequest): boolean {
    return Boolean(request.tool || request.failedOnly) || (request.terms.length === 0 && !request.tag);
  }

  private limit(value: unknown): number {
    const number = Number(value);
    if (!Number.isFinite(number) || number <= 0) return this.limits.defaultLimit;
    return Math.max(1, Math.min(Math.floor(number), this.limits.maxLimit));
  }

  private text(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    return trimmed ? trimmed.slice(0, 200) : undefined;
  }

  private idList(value: unknown): string[] {
    const list = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : [];
    return [...new Set(list.map(item => String(item ?? '').trim()).filter(Boolean))].slice(0, this.limits.maxExcluded);
  }

  private time(value: unknown, name: string): { value?: Date; error?: string } {
    if (value === undefined || value === null || value === '') return {};
    const text = String(value).trim().toLowerCase();
    const relative = /^(\d+(?:\.\d+)?)\s*(m|min|mins|minutes?|h|hr|hrs|hours?|d|days?|w|wk|weeks?)(?:\s*ago)?$/.exec(text);
    if (relative) {
      const amount = Number(relative[1]);
      const unit = relative[2][0];
      const millis = unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : unit === 'd' ? 86_400_000 : 7 * 86_400_000;
      return { value: new Date(this.now() - amount * millis) };
    }
    const parsed = Date.parse(String(value));
    if (Number.isFinite(parsed)) return { value: new Date(parsed) };
    return { error: `"${ name }" must be an ISO date/time or a relative time like "7d", "24h", "30m" or "2w".` };
  }
}
