// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import {
  ToolCallSearchRepository,
  type MessageSearchRow,
  type ToolCallScanCursor,
  type ThreadDescriptionRow,
  type ToolCallCompanionRow,
  type ToolCallRow,
  type ToolCallSearchScope,
} from '../database/models/ToolCallSearchRepository';
import { ToolCallOutcomeClassifier } from './ToolCallOutcomeClassifier';
import { ToolCallSearchRequestParser, type ToolCallSearchRequest } from './ToolCallSearchRequest';
import { ToolCallTextRenderer } from './ToolCallTextRenderer';
import { WalletProvenanceFilter } from './WalletProvenanceFilter';

export type ToolCallOutcome = 'worked' | 'failed' | 'no result recorded' | 'result not stored';

/** Where a hit happened: the conversation or worker thread, with its display facts. */
export interface ToolCallThreadInfo {
  threadId:       string;
  conversationId: string | null;
  title:          string;
  messageCount:   number;
  jobId:          string | null;
  jobLabel:       string | null;
  agentId:        string | null;
}

/** One tool call, ready to show. */
export interface ToolCallHit {
  toolName: string;
  args:     string;
  outcome:  ToolCallOutcome;
  result:   string;
  at:       string | null;
  callId:   string | null;
  source:   ToolCallRow['shape'];
  provider: string | null;
  thread:   ToolCallThreadInfo;
}

/** One conversation whose message text matched. */
export interface MessageConversationHit {
  thread:   ToolCallThreadInfo;
  matches:  number;
  latestAt: string | null;
  snippet:  string;
}

export interface ToolCallSearchResult {
  request:        ToolCallSearchRequest;
  calls:          ToolCallHit[];
  /** Matching tool calls found (after de-duplication and the wallet seal). */
  callTotal:      number;
  /** True when more matches exist than were fetched, so `callTotal` is an estimate from the in-scan match count. */
  callTotalIsMinimum: boolean;
  conversations:  MessageConversationHit[];
  conversationTotal: number;
  conversationTotalIsMinimum: boolean;
  /** Plain notes about coverage, caps and partial failures. */
  notes:          string[];
}

export type ToolCallSearchOutcome =
  | { ok: true; result: ToolCallSearchResult }
  | { ok: false; message: string };

export interface ToolCallSearchServiceOptions {
  /** Overall time budget for one search (the recall lane is awaited). */
  budgetMs:       number;
  /** Time kept back for pairing results and loading titles after the scan. */
  reserveMs:      number;
  /** Once enough matches are found, keep scanning older rows (to count them) only this long. */
  countBudgetMs:  number;
  /** Rows per source in the first chunk; later chunks grow or shrink to fit the budget. */
  firstChunkRows: number;
  minChunkRows:   number;
  maxChunkRows:   number;
  /** Most matched rows kept in memory for de-duplication and display. */
  keepRows:       number;
}

export const DEFAULT_TOOL_CALL_SEARCH_SERVICE_OPTIONS: ToolCallSearchServiceOptions = Object.freeze({
  budgetMs:       8_000,
  reserveMs:      2_000,
  countBudgetMs:  2_500,
  firstChunkRows: 500,
  minChunkRows:   100,
  maxChunkRows:   8_000,
  keepRows:       240,
});

/** What the paged newest-first tool-call scan found within the budget. */
interface ToolCallScanOutcome {
  rows:       ToolCallRow[];
  matchTotal: number;
  scanned:    number;
  exhausted:  boolean;
}

/** Tracks one search's overall time budget. */
class SearchDeadline {
  private readonly endsAt: number;

  constructor(private readonly clock: () => number, budgetMs: number) {
    this.endsAt = clock() + budgetMs;
  }

  remaining(): number {
    return this.endsAt - this.clock();
  }

  elapsedSince(start: number): number {
    return this.clock() - start;
  }

  now(): number {
    return this.clock();
  }
}

/**
 * The one search over every agent's stored history, used by both
 * conversation-search tools: tool calls (any agent, sub-agent or worker job,
 * Claude-, Codex-, Grok/API- or Sulla-native-run) and message text, with
 * filters for tool, failed-only, time window, agent, job/conversation and
 * excluded conversations (with every worker they launched).
 *
 * Calls are read newest first from tool_call rows (the canonical record),
 * cli_event rows (only calls that never got a tool_call row: still running or
 * the worker died) and chat tool rows, then de-duplicated, paired with their
 * results by call id, and passed through the wallet seal: wallet call ids
 * saved per thread and any value naming the wallet origin never appear.
 */
export class ToolCallSearchService {
  constructor(
    private readonly repository: ToolCallSearchRepository = new ToolCallSearchRepository(),
    private readonly parser: ToolCallSearchRequestParser = new ToolCallSearchRequestParser(),
    private readonly renderer: ToolCallTextRenderer = new ToolCallTextRenderer(),
    private readonly outcomes: ToolCallOutcomeClassifier = new ToolCallOutcomeClassifier(),
    private readonly wallet: WalletProvenanceFilter = new WalletProvenanceFilter(),
    private readonly options: ToolCallSearchServiceOptions = DEFAULT_TOOL_CALL_SEARCH_SERVICE_OPTIONS,
    private readonly clock: () => number = () => Date.now(),
  ) {}

  /** Parses raw tool input; never throws. */
  async searchInput(input: Record<string, unknown>, options: { includeMessages?: boolean } = {}): Promise<ToolCallSearchOutcome> {
    const parsed = this.parser.parse(input);
    if (!parsed.ok) return parsed;
    return this.search(parsed.request, options);
  }

  /** Runs a parsed request; never throws. Partial failures become notes. */
  async search(request: ToolCallSearchRequest, options: { includeMessages?: boolean } = {}): Promise<ToolCallSearchOutcome> {
    const deadline = new SearchDeadline(this.clock, this.options.budgetMs);
    const notes: string[] = [];
    if (request.queryTrimmed) notes.push(`The query was longer than 500 characters; only the first 500 were searched.`);

    let scope: ToolCallSearchScope;
    try {
      scope = await this.scope(request, notes);
    } catch (error) {
      return { ok: false, message: this.failureMessage('Resolving the conversation filters', error) };
    }
    if (scope.threadIds && scope.threadIds.length === 0) {
      return { ok: false, message: `No conversation or job found for "${ request.conversationId }".` };
    }

    const walletPattern = WalletProvenanceFilter.originPatternSource();
    const wantMessages = options.includeMessages !== false && !this.parser.toolCallsOnly(request);
    const [scan, messagePage] = await Promise.all([
      this.scanToolCalls(scope, walletPattern, request.limit, deadline, notes),
      wantMessages
        ? this.repository.searchMessages(scope, walletPattern, { timeoutMs: Math.max(500, deadline.remaining() - this.options.reserveMs) }).catch((error) => {
            notes.push(this.failureMessage('Message-text search', error));
            return null;
          })
        : Promise.resolve(null),
    ]);

    let calls: ToolCallRow[] = scan.rows;
    const fetchedCount = calls.length;
    let companions: ToolCallCompanionRow[] = [];
    if (calls.length > 0 && deadline.remaining() > 500) {
      companions = await this.companionsFor(calls, deadline).catch((error) => {
        notes.push(this.failureMessage('Pairing calls with their results', error));
        return [];
      });
    } else if (calls.length > 0) {
      notes.push('Ran out of time before pairing calls with results; some calls may show twice or without a result.');
    }
    calls = this.sealed(this.deduplicated(calls, companions), companions);
    if (request.failedOnly) calls = calls.filter(row => this.isFailed(row, companions));

    const messageGroups = this.groupMessages(messagePage?.rows ?? []);
    const shownCalls = calls.slice(0, request.limit);
    const shownGroups = messageGroups.slice(0, request.limit);
    const keys = [...new Set([...shownCalls.map(row => row.threadId), ...shownGroups.map(group => group.threadId)])];
    let threads = new Map<string, ThreadDescriptionRow>();
    if (keys.length > 0 && deadline.remaining() > 300) {
      threads = await this.repository.describeThreads(keys, Math.max(500, deadline.remaining())).catch((error) => {
        notes.push(this.failureMessage('Loading conversation titles', error));
        return new Map<string, ThreadDescriptionRow>();
      });
    }

    if (!scan.exhausted && scan.scanned > 0) {
      notes.push(`Searched the newest ${ scan.scanned.toLocaleString('en-US') } stored tool-call records within the time limit; older ones were not reached. Narrow with since/before, tool, agent or jobId to reach them.`);
    }
    // Matches beyond the kept rows are counted in SQL; subtract what de-duplication and the wallet seal removed from the kept ones.
    const callTotal = Math.max(calls.length, scan.matchTotal - (fetchedCount - calls.length));
    return {
      ok:     true,
      result: {
        request,
        calls:                      shownCalls.map(row => this.hit(row, companions, threads)),
        callTotal,
        callTotalIsMinimum:         !scan.exhausted || callTotal > calls.length,
        conversations:              shownGroups.map(group => this.conversationHit(group, threads)),
        conversationTotal:          messageGroups.length,
        conversationTotalIsMinimum: Boolean(messagePage?.capped),
        notes,
      },
    };
  }

  /**
   * Pages newest-first through the stored tool calls in chunks sized to the
   * time budget: a chunk that ran fast doubles the next one, a slow one halves
   * it. Stops when every source is exhausted, the budget (less the reserve) is
   * spent, or enough matches were found and the extra counting time is used.
   * A chunk that fails or times out ends the scan with a note.
   */
  private async scanToolCalls(
    scope: ToolCallSearchScope, walletPattern: string, limit: number, deadline: SearchDeadline, notes: string[],
  ): Promise<ToolCallScanOutcome> {
    const outcome: ToolCallScanOutcome = { rows: [], matchTotal: 0, scanned: 0, exhausted: false };
    let cursor: ToolCallScanCursor = {};
    let chunkRows = this.options.firstChunkRows;
    let enoughAt: number | null = null;
    for (;;) {
      const available = deadline.remaining() - this.options.reserveMs;
      if (available < 250) break;
      if (enoughAt !== null && deadline.elapsedSince(enoughAt) >= this.options.countBudgetMs) break;
      const started = deadline.now();
      let page;
      try {
        page = await this.repository.searchToolCalls(scope, walletPattern, { cursor, chunkRows, timeoutMs: available });
      } catch (error) {
        notes.push(this.failureMessage('Tool-call search', error));
        break;
      }
      const room = Math.max(0, this.options.keepRows - outcome.rows.length);
      outcome.rows.push(...page.rows.slice(0, room));
      outcome.matchTotal += page.matchTotal;
      outcome.scanned += page.scanned;
      cursor = page.next;
      if (page.exhausted) {
        outcome.exhausted = true;
        break;
      }
      if (enoughAt === null && outcome.matchTotal > limit) enoughAt = deadline.now();
      const took = deadline.elapsedSince(started);
      if (took < 400) chunkRows = Math.min(this.options.maxChunkRows, chunkRows * 2);
      else if (took > 1_500) chunkRows = Math.max(this.options.minChunkRows, Math.floor(chunkRows / 2));
    }
    return outcome;
  }

  private async scope(request: ToolCallSearchRequest, notes: string[]): Promise<ToolCallSearchScope> {
    const [threadIds, excluded] = await Promise.all([
      request.conversationId ? this.repository.resolveConversation(request.conversationId) : Promise.resolve(undefined),
      request.excludeConversationIds.length ? this.repository.resolveDescendants(request.excludeConversationIds) : Promise.resolve(undefined),
    ]);
    if (excluded?.capped) notes.push('The excluded conversations launched more workers than could be listed; some of their calls may still appear.');
    return {
      terms:            request.terms,
      tool:             request.tool,
      failedOnly:       request.failedOnly,
      since:            request.since,
      before:           request.before,
      agent:            request.agent,
      jobId:            request.jobId,
      threadIds,
      excludeThreadIds: excluded?.threadIds,
      excludeJobIds:    excluded?.jobIds,
    };
  }

  /**
   * Canonical tool_call rows and Claude results are looked up only for the
   * cli_event / chat candidates (bounded by their threads and earliest time);
   * wallet call ids for every candidate thread.
   */
  private companionsFor(calls: ToolCallRow[], deadline: SearchDeadline): Promise<ToolCallCompanionRow[]> {
    const fallback = calls.filter(row => row.shape !== 'tool_call' && row.callId);
    const earliest = fallback.reduce((min, row) => Math.min(min, row.at ? Date.parse(row.at) : min), Number.POSITIVE_INFINITY);
    return this.repository.findCompanions(
      fallback.map(row => row.threadId),
      fallback.map(row => row.callId as string),
      fallback.map(row => this.scopedSuffix(row.callId as string)),
      {
        since:           Number.isFinite(earliest) ? new Date(earliest - 60_000) : undefined,
        walletThreadIds: calls.map(row => row.threadId),
        timeoutMs:       Math.max(500, deadline.remaining() - 500),
      },
    );
  }

  /**
   * Keeps one record per call: tool_call rows win; a cli_event or chat row is
   * dropped when a tool_call row already records the same call; a Codex
   * started item is dropped when its completed item is present.
   */
  private deduplicated(calls: ToolCallRow[], companions: ToolCallCompanionRow[]): ToolCallRow[] {
    const recorded = new Map<string, string[]>();
    for (const companion of companions.filter(row => row.kind === 'tool_call')) {
      const list = recorded.get(companion.threadId) ?? [];
      list.push(companion.callId);
      recorded.set(companion.threadId, list);
    }
    for (const row of calls.filter(call => call.shape === 'tool_call' && call.callId)) {
      const list = recorded.get(row.threadId) ?? [];
      list.push(row.callId as string);
      recorded.set(row.threadId, list);
    }
    const hasToolCallRow = (row: ToolCallRow) => {
      if (!row.callId) return false;
      const suffix = `-${ this.scopedSuffix(row.callId) }`;
      return (recorded.get(row.threadId) ?? []).some(id => id === row.callId || id.endsWith(suffix));
    };
    const completedCodex = new Set(calls.filter(row => row.shape === 'codex_cli' && row.hasResult).map(row => `${ row.threadId }\u0000${ row.callId }`));
    const seen = new Set<string>();
    return calls.filter((row) => {
      if (row.shape !== 'tool_call' && hasToolCallRow(row)) return false;
      if (row.shape === 'codex_cli' && !row.hasResult && completedCodex.has(`${ row.threadId }\u0000${ row.callId }`)) return false;
      if (!row.callId) return true;
      const key = `${ row.shape === 'tool_call' ? 't' : row.shape }\u0000${ row.threadId }\u0000${ row.callId }`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  /** The wallet seal on read: saved wallet call ids and any value naming the wallet origin. */
  private sealed(calls: ToolCallRow[], companions: ToolCallCompanionRow[]): ToolCallRow[] {
    const walletIds = new Map<string, string[]>();
    for (const companion of companions.filter(row => row.kind === 'wallet')) {
      const list = walletIds.get(companion.threadId) ?? [];
      list.push(companion.callId);
      walletIds.set(companion.threadId, list);
    }
    return calls.filter((row) => {
      if (row.callId) {
        const ids = walletIds.get(row.threadId) ?? [];
        if (ids.some(id => id === row.callId || (row.callId as string).endsWith(`-${ this.scopedSuffix(id) }`))) return false;
      }
      const result = this.claudeResult(row, companions);
      return !this.wallet.touchesWallet([row.argsText, row.resultText, result?.resultText ?? null]);
    });
  }

  private isFailed(row: ToolCallRow, companions: ToolCallCompanionRow[]): boolean {
    return this.outcomeOf(row, companions) === 'failed';
  }

  private outcomeOf(row: ToolCallRow, companions: ToolCallCompanionRow[]): ToolCallOutcome {
    const paired = this.claudeResult(row, companions);
    if (paired) return paired.isError ? 'failed' : 'worked';
    if (row.storage?.truncated === true && !row.hasResult) return 'result not stored';
    if (this.outcomes.isFailed(row.outcome)) return 'failed';
    if (row.hasResult) return 'worked';
    return 'no result recorded';
  }

  private claudeResult(row: ToolCallRow, companions: ToolCallCompanionRow[]): ToolCallCompanionRow | undefined {
    if (row.shape !== 'claude_cli' || !row.callId) return undefined;
    return companions.find(companion => companion.kind === 'claude_result' && companion.threadId === row.threadId && companion.callId === row.callId);
  }

  private hit(row: ToolCallRow, companions: ToolCallCompanionRow[], threads: Map<string, ThreadDescriptionRow>): ToolCallHit {
    const outcome = this.outcomeOf(row, companions);
    const paired = this.claudeResult(row, companions);
    let result = '';
    if (paired) result = this.renderer.result(paired.resultText, paired.resultLength);
    else if (outcome === 'result not stored') {
      const bytes = Number(row.storage?.original_byte_size);
      result = `[result not stored: ${ Number.isFinite(bytes) ? `${ bytes.toLocaleString('en-US') } bytes` : 'too large' }]`;
    } else if (row.hasResult) result = this.renderer.result(row.resultText, row.resultLength);
    return {
      toolName: row.toolName || 'unknown tool',
      args:     row.storage?.truncated === true && !row.argsText ? '[arguments not stored]' : this.renderer.args(row.argsText, row.argsLength),
      outcome,
      result,
      at:       row.at,
      callId:   row.callId,
      source:   row.shape,
      provider: row.provider,
      thread:   this.threadInfo(row.threadId, threads, { jobId: row.jobId, agentId: row.agentId, conversationId: row.conversationId }),
    };
  }

  private groupMessages(rows: MessageSearchRow[]): Array<{ threadId: string; conversationId: string | null; matches: number; latestAt: string | null; snippet: string }> {
    const groups = new Map<string, { threadId: string; conversationId: string | null; matches: number; latestAt: string | null; snippet: string }>();
    for (const row of rows) {
      const group = groups.get(row.threadId) ?? { threadId: row.threadId, conversationId: row.conversationId, matches: 0, latestAt: null, snippet: '' };
      group.matches += 1;
      if (!group.latestAt || (row.at && row.at > group.latestAt)) group.latestAt = row.at ?? group.latestAt;
      if (!group.snippet && row.snippet) group.snippet = row.snippet;
      groups.set(row.threadId, group);
    }
    return [...groups.values()].sort((a, b) => (b.latestAt ?? '').localeCompare(a.latestAt ?? ''));
  }

  private conversationHit(
    group: { threadId: string; conversationId: string | null; matches: number; latestAt: string | null; snippet: string },
    threads: Map<string, ThreadDescriptionRow>,
  ): MessageConversationHit {
    return {
      thread:   this.threadInfo(group.threadId, threads, { conversationId: group.conversationId }),
      matches:  group.matches,
      latestAt: group.latestAt,
      snippet:  this.renderer.line(group.snippet, 300),
    };
  }

  /** Title fallback: conversation title, first user message (transcript, then chat store), worker job label, CLI prompt, thread id. */
  private threadInfo(
    threadId: string,
    threads: Map<string, ThreadDescriptionRow>,
    fallback: { jobId?: string | null; agentId?: string | null; conversationId?: string | null },
  ): ToolCallThreadInfo {
    const described = threads.get(threadId);
    const title = described?.title || described?.firstUser || described?.chatFirstUser || described?.jobLabel || described?.cliPrompt || '';
    return {
      threadId,
      conversationId: described?.conversationId ?? fallback.conversationId ?? null,
      title:          title ? this.renderer.line(title, 120) : `(untitled thread ${ threadId })`,
      messageCount:   Math.max(described?.transcriptCount ?? 0, described?.chatCount ?? 0),
      jobId:          described?.jobId ?? fallback.jobId ?? null,
      jobLabel:       described?.jobLabel ?? null,
      agentId:        described?.agentId ?? fallback.agentId ?? null,
    };
  }

  /** The id form ProviderToolTranscriptSink appends to scoped tool_call ids. */
  private scopedSuffix(callId: string): string {
    return callId.replace(/[^\w.-]/g, '-');
  }

  private failureMessage(step: string, error: unknown): string {
    const text = error instanceof Error ? error.message : String(error);
    const code = (error as { code?: unknown } | null)?.code;
    if (code === '57014' || /statement timeout|canceling statement/i.test(text)) {
      return `${ step } hit its time limit; narrow it with since/before, tool, agent or jobId.`;
    }
    return `${ step } failed: ${ text.slice(0, 200) }`;
  }
}
