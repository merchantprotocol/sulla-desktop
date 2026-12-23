// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import {
  ToolCallSearchRepository,
  type MessageSearchPage,
  type MessageSearchRow,
  type ThreadDescriptionRow,
  type ToolCallCompanionRow,
  type ToolCallRow,
  type ToolCallScanCursor,
  type ToolCallSearchPage,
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
  tags:     string[];
  source:   ToolCallRow['shape'];
  provider: string | null;
  thread:   ToolCallThreadInfo;
}

/** One conversation whose message text matched. */
export interface MessageConversationHit {
  thread:       ToolCallThreadInfo;
  matches:      number;
  matchedTerms: number;
  totalTerms:   number;
  latestAt:     string | null;
  snippet:      string;
  tags:         string[];
}

export interface ToolCallSearchResult {
  request:        ToolCallSearchRequest;
  calls:          ToolCallHit[];
  /** Matching tool calls found (after de-duplication and the wallet seal; beyond the kept rows, from the SQL match count). */
  callTotal:      number;
  /** More may exist: a fetch cap or the time budget stopped the scan, or pairing was skipped. Shown as "at least". */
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
  budgetMs:            number;
  /** Time kept back for pairing results and loading titles after the scans. */
  reserveMs:           number;
  /** Once enough matches are found, keep scanning older rows (to count them) only this long. */
  countBudgetMs:       number;
  /** Rows per transcript source in the first chunk; later chunks grow or shrink to fit the budget. */
  firstChunkRows:      number;
  minChunkRows:        number;
  maxChunkRows:        number;
  /** Conversations per chat chunk. */
  firstChunkConversations: number;
  maxChunkConversations:   number;
  /** Most matched rows kept in memory per scan for de-duplication and display. */
  keepRows:            number;
}

export const DEFAULT_TOOL_CALL_SEARCH_SERVICE_OPTIONS: ToolCallSearchServiceOptions = Object.freeze({
  budgetMs:                8_000,
  reserveMs:               2_000,
  countBudgetMs:           2_500,
  firstChunkRows:          250,
  minChunkRows:            100,
  maxChunkRows:            8_000,
  firstChunkConversations: 25,
  maxChunkConversations:   400,
  keepRows:                240,
});

/** Tracks one search's overall time budget. */
class SearchDeadline {
  private readonly endsAt: number;

  constructor(private readonly clock: () => number, budgetMs: number) {
    this.endsAt = clock() + budgetMs;
  }

  remaining(): number {
    return this.endsAt - this.clock();
  }

  now(): number {
    return this.clock();
  }
}

/** What one paged newest-first scan found within the budget. */
interface ScanOutcome {
  rows:        ToolCallRow[];
  matchTotal:  number;
  scanned:     number;
  exhausted:   boolean;
  fetchCapped: boolean;
  failed:      boolean;
}

/** One message-text conversation group. */
interface MessageGroup {
  threadId:       string;
  conversationId: string | null;
  matches:        number;
  terms:          Set<number>;
  latestAt:       string | null;
  snippet:        string;
  tags:           Set<string>;
}

/** Fetches one chunk of a paged scan at `cursor` with `size` rows (or conversations). */
type PageFetcher = (cursor: ToolCallScanCursor, size: number, timeoutMs: number) => Promise<ToolCallSearchPage>;

/**
 * The one search over every agent's stored history, used by both
 * conversation-search tools: tool calls (any agent, sub-agent or worker job,
 * Claude-, Codex-, Grok/API- or Sulla-native-run) and message text, with
 * filters for tool, failed-only, time window, agent, job/conversation and
 * excluded conversations (with every worker they launched).
 *
 * Calls come from tool_call rows (the canonical record), from cli_event and
 * llm_call rows (only calls that never got a tool_call row: still running or
 * the worker died) and from chat-store tool rows (only when the transcript
 * holds no twin); those exclusions, and dropping a Codex started item whose
 * completed item exists, run inside the search statements. Scans page
 * newest-first under one deadline; each statement gets at most the remaining
 * budget. The wallet seal runs inside the search
 * statements (saved wallet call ids, wallet-origin chat rows) and again here
 * on every value shown, including titles.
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
    try {
      return await this.run(request, options);
    } catch (error) {
      return { ok: false, message: this.failureMessage('Search', error) };
    }
  }

  private async run(request: ToolCallSearchRequest, options: { includeMessages?: boolean }): Promise<ToolCallSearchOutcome> {
    const deadline = new SearchDeadline(this.clock, this.options.budgetMs);
    const notes: string[] = [];
    if (request.queryTrimmed) notes.push('The query was longer than 500 characters; only the first 500 were searched.');

    let scope: ToolCallSearchScope;
    try {
      scope = await this.scope(request, notes, deadline);
    } catch (error) {
      return { ok: false, message: this.failureMessage('Resolving the conversation filters', error) };
    }

    const walletPattern = WalletProvenanceFilter.originPatternSource();
    const wantMessages = options.includeMessages !== false && !this.parser.toolCallsOnly(request);
    const [transcript, chat, messagePage] = await Promise.all([
      this.scanPages(
        (cursor, size, timeoutMs) => this.repository.searchTranscriptCalls(scope, { cursor, chunkRows: size, timeoutMs }),
        { first: this.options.firstChunkRows, min: this.options.minChunkRows, max: this.options.maxChunkRows },
        request.limit, deadline, notes, 'Tool-call search', Boolean(request.tag),
      ),
      this.scanPages(
        (cursor, size, timeoutMs) => this.repository.searchChatCalls(scope, walletPattern, { cursor: cursor.chat, conversations: size, timeoutMs }),
        { first: this.options.firstChunkConversations, min: 10, max: this.options.maxChunkConversations },
        request.limit, deadline, notes, 'Chat tool-call search', Boolean(request.tag),
      ),
      wantMessages
        ? this.repository.searchMessages(scope, walletPattern, { timeoutMs: this.statementBudget(deadline) }).catch((error) => {
            notes.push(this.failureMessage('Message-text search', error));
            return null as MessageSearchPage | null;
          })
        : Promise.resolve(null as MessageSearchPage | null),
    ]);

    let calls = this.newestFirst([...transcript.rows, ...chat.rows]);
    const fetchedCount = calls.length;
    let companions: ToolCallCompanionRow[] = [];
    let companionsSkipped = false;
    const needsCompanions = calls.some(row => row.shape === 'claude_cli');
    if (needsCompanions && deadline.remaining() > 500) {
      companions = await this.companionsFor(calls, deadline).catch((error) => {
        notes.push(this.failureMessage('Pairing calls with their results', error));
        companionsSkipped = true;
        return [];
      });
    } else if (needsCompanions) {
      companionsSkipped = true;
      notes.push('Ran out of time before pairing Claude calls with their results; some may show "no result recorded".');
    }
    calls = this.sealed(this.deduplicated(calls), companions);
    if (request.failedOnly) calls = calls.filter(row => this.outcomeOf(row, companions, true) === 'failed');

    const messageGroups = this.groupMessages(messagePage?.rows ?? []);
    const shownCalls = calls.slice(0, request.limit);
    const shownGroups = messageGroups.slice(0, request.limit);
    const keys = [...new Set([...shownCalls.map(row => row.threadId), ...shownGroups.map(group => group.threadId)])];
    let threads = new Map<string, ThreadDescriptionRow>();
    if (keys.length > 0 && deadline.remaining() >= 500) {
      threads = await this.repository.describeThreads(keys, deadline.remaining()).catch((error) => {
        notes.push(this.failureMessage('Loading conversation titles', error));
        return new Map<string, ThreadDescriptionRow>();
      });
    }

    const complete = transcript.exhausted && chat.exhausted;
    if (!complete && (transcript.scanned > 0 || chat.scanned > 0)) {
      notes.push(`Searched the newest ${ transcript.scanned.toLocaleString('en-US') } stored tool-call records and ${ chat.scanned.toLocaleString('en-US') } chat conversations within the time limit; older ones were not reached. Narrow with since/before, tool, agent or jobId to reach them.`);
    }
    if (messagePage?.scanCapped) notes.push('Message text was searched in the most recent messages and conversations only.');
    // When rows were dropped after the SQL count (duplicates, the wallet check, failed-only pairing), the SQL count
    // over-states; then report what was actually kept, as a lower bound.
    const removed = fetchedCount - calls.length;
    const callTotal = removed > 0 ? calls.length : Math.max(calls.length, transcript.matchTotal + chat.matchTotal);
    return {
      ok:     true,
      result: {
        request,
        calls:              shownCalls.map(row => this.hit(row, companions, threads, request.failedOnly)),
        callTotal,
        callTotalIsMinimum: transcript.fetchCapped || chat.fetchCapped || !complete || companionsSkipped || transcript.failed || chat.failed
          || (removed > 0 && transcript.matchTotal + chat.matchTotal > calls.length),
        conversations:      shownGroups.map(group => this.conversationHit(group, threads, scope.messageTerms?.length ?? 0)),
        conversationTotal:  messageGroups.length,
        conversationTotalIsMinimum: Boolean(messagePage?.capped || messagePage?.scanCapped),
        notes,
      },
    };
  }

  /**
   * Pages newest-first through one source in chunks sized to the time
   * budget: a fast chunk doubles the next one, a slow one halves it. Stops
   * when the source is exhausted, the budget (less the reserve) is spent, or
   * enough matches were found and the extra counting time is used. A chunk
   * that hits its statement timeout is retried once at a quarter of the
   * size; any other error, or a second timeout, ends the scan with a note.
   */
  private async scanPages(
    fetch: PageFetcher, sizes: { first: number; min: number; max: number }, limit: number,
    deadline: SearchDeadline, notes: string[], label: string, scanToEnd = false,
  ): Promise<ScanOutcome> {
    const outcome: ScanOutcome = { rows: [], matchTotal: 0, scanned: 0, exhausted: false, fetchCapped: false, failed: false };
    let cursor: ToolCallScanCursor = {};
    let size = sizes.first;
    let enoughAt: number | null = null;
    let retried = false;
    for (;;) {
      const timeoutMs = this.statementBudget(deadline);
      if (timeoutMs < 250) break;
      if (enoughAt !== null && deadline.now() - enoughAt >= this.options.countBudgetMs) break;
      const started = deadline.now();
      let page: ToolCallSearchPage;
      try {
        page = await fetch(cursor, size, timeoutMs);
      } catch (error) {
        // A chunk that timed out on a busy database is retried once, four times smaller, while time remains.
        if (!retried && this.isTimeout(error) && size > sizes.min && this.statementBudget(deadline) >= 1_000) {
          retried = true;
          size = Math.max(sizes.min, Math.floor(size / 4));
          continue;
        }
        notes.push(this.failureMessage(label, error));
        outcome.failed = true;
        break;
      }
      const room = Math.max(0, this.options.keepRows - outcome.rows.length);
      if (page.rows.length > room) outcome.fetchCapped = true;
      outcome.rows.push(...page.rows.slice(0, room));
      outcome.matchTotal += page.matchTotal;
      outcome.scanned += page.scanned;
      outcome.fetchCapped ||= page.fetchCapped;
      cursor = page.next;
      if (page.exhausted) {
        outcome.exhausted = true;
        break;
      }
      if (!scanToEnd && enoughAt === null && outcome.matchTotal > limit) enoughAt = deadline.now();
      const took = deadline.now() - started;
      if (took < 400) size = Math.min(sizes.max, size * 2);
      else if (took > 1_500) size = Math.max(sizes.min, Math.floor(size / 2));
    }
    return outcome;
  }

  /** A statement may use the remaining budget less the reserve (the repository also caps it at its own limit). */
  private statementBudget(deadline: SearchDeadline): number {
    return deadline.remaining() - this.options.reserveMs;
  }

  private async scope(request: ToolCallSearchRequest, notes: string[], deadline: SearchDeadline): Promise<ToolCallSearchScope> {
    const timeoutMs = Math.min(deadline.remaining(), Math.max(500, this.statementBudget(deadline)));
    const [threadIds, excluded] = await Promise.all([
      request.conversationId ? this.repository.resolveConversation(request.conversationId, timeoutMs) : Promise.resolve(undefined),
      request.excludeConversationIds.length ? this.repository.resolveDescendants(request.excludeConversationIds, timeoutMs) : Promise.resolve(undefined),
    ]);
    if (excluded?.capped) notes.push('The excluded conversations launched more workers than could be listed; some of their calls may still appear.');
    const tagOnly = Boolean(request.tag) && request.terms.length === 0;
    const since = request.since ?? (tagOnly ? new Date(this.clock() - 7 * 24 * 60 * 60 * 1000) : undefined);
    if (tagOnly && !request.since) notes.push('Tag-only search defaults to the most recent 7 days; set since explicitly to search older runs.');
    return {
      terms:            request.terms,
      messageTerms:     this.messageTerms(request),
      tool:             request.tool,
      failedOnly:       request.failedOnly,
      since,
      before:           request.before,
      agent:            request.agent,
      jobId:            request.jobId,
      tag:              request.tag,
      threadIds,
      excludeThreadIds: excluded?.threadIds,
      excludeJobIds:    excluded?.jobIds,
    };
  }

  /** Message text matches ANY word of three or more characters (ranked by how many match); a shorter query is matched whole. */
  private messageTerms(request: ToolCallSearchRequest): string[] {
    const long = request.terms.filter(term => term.length >= 3);
    if (long.length > 0) return long;
    return request.query ? [request.query.toLowerCase()] : [];
  }

  /**
   * The tool_result blocks of the Claude cli calls, each looked up around its
   * own time. `calls` is newest first, so the rows shown are paired first; every
   * kept row (both scans) is paired when the statement allows.
   */
  private companionsFor(calls: ToolCallRow[], deadline: SearchDeadline): Promise<ToolCallCompanionRow[]> {
    const claude = calls
      .filter(row => row.shape === 'claude_cli' && row.callId)
      .map(row => ({ threadId: row.threadId, callId: row.callId as string, at: row.at }));
    return this.repository.findClaudeResults(claude, Math.min(deadline.remaining(), 6_000), this.options.keepRows * 2);
  }

  /**
   * Keeps one record per call. The search statements already drop cli/llm
   * rows that have a canonical tool_call row, Codex started items that have a
   * completed item, and chat rows the transcript records; this is the
   * backstop for what slips past them (a fallback row whose id a shown
   * tool_call row carries, a started item whose completion is in the same
   * fetched rows), and repeated rows of the same call collapse.
   */
  private deduplicated(calls: ToolCallRow[]): ToolCallRow[] {
    const recordedIds = new Map<string, string[]>();
    for (const row of calls.filter(call => call.shape === 'tool_call' && call.callId)) {
      recordedIds.set(row.threadId, [...(recordedIds.get(row.threadId) ?? []), row.callId as string]);
    }
    const hasToolCallRow = (row: ToolCallRow) => {
      if (!row.callId) return false;
      const suffix = `-${ this.scopedSuffix(row.callId) }`;
      return (recordedIds.get(row.threadId) ?? []).some(id => id === row.callId || id.endsWith(suffix));
    };
    const completedCodex = new Set(calls.filter(row => row.shape === 'codex_cli' && row.hasResult).map(row => `${ row.threadId }\u0000${ row.callId }`));
    const seen = new Set<string>();
    return calls.filter((row) => {
      if ((row.shape === 'claude_cli' || row.shape === 'codex_cli' || row.shape === 'llm_call') && hasToolCallRow(row)) return false;
      if (row.shape === 'codex_cli' && !row.hasResult && completedCodex.has(`${ row.threadId }\u0000${ row.callId }`)) return false;
      if (!row.callId) return true;
      const key = `${ row.shape }\u0000${ row.threadId }\u0000${ row.callId }`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  /** The Node half of the wallet seal: nothing shown may name the wallet origin. */
  private sealed(calls: ToolCallRow[], companions: ToolCallCompanionRow[]): ToolCallRow[] {
    return calls.filter((row) => {
      const result = this.claudeResult(row, companions);
      return !this.wallet.touchesWallet([row.toolName, row.argsText, row.resultText, result?.resultText ?? null]);
    });
  }

  /**
   * A Claude cli call's outcome comes from its paired tool_result. Under
   * failed-only, an unpaired Claude call is failed: the search statement only
   * admits one whose tool_result has is_error (pairing may have been skipped
   * or timed out).
   */
  private outcomeOf(row: ToolCallRow, companions: ToolCallCompanionRow[], failedOnly = false): ToolCallOutcome {
    const paired = this.claudeResult(row, companions);
    if (paired) return paired.isError ? 'failed' : 'worked';
    if (failedOnly && row.shape === 'claude_cli') return 'failed';
    if (row.storage?.truncated === true && !row.hasResult) return 'result not stored';
    if (row.hasResult && this.outcomes.isFailed(row.outcome)) return 'failed';
    if (row.shape === 'codex_cli' && this.outcomes.isFailed(row.outcome)) return 'failed';
    if (row.hasResult) return 'worked';
    return 'no result recorded';
  }

  private claudeResult(row: ToolCallRow, companions: ToolCallCompanionRow[]): ToolCallCompanionRow | undefined {
    if (row.shape !== 'claude_cli' || !row.callId) return undefined;
    return companions.find(companion => companion.kind === 'claude_result' && companion.threadId === row.threadId && companion.callId === row.callId);
  }

  private hit(row: ToolCallRow, companions: ToolCallCompanionRow[], threads: Map<string, ThreadDescriptionRow>, failedOnly = false): ToolCallHit {
    const outcome = this.outcomeOf(row, companions, failedOnly);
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
      tags:     row.tags,
      source:   row.shape,
      provider: row.provider,
      thread:   this.threadInfo(row.threadId, threads, { jobId: row.jobId, agentId: row.agentId, conversationId: row.conversationId }),
    };
  }

  /** Groups message hits by conversation, ranked by how many query words matched, then by hits, then by recency. */
  private groupMessages(rows: MessageSearchRow[]): MessageGroup[] {
    const groups = new Map<string, MessageGroup>();
    for (const row of rows) {
      const group = groups.get(row.threadId) ?? { threadId: row.threadId, conversationId: row.conversationId, matches: 0, terms: new Set<number>(), latestAt: null, snippet: '', tags: new Set<string>() };
      group.matches += 1;
      for (const term of row.matchedTerms) group.terms.add(term);
      for (const tag of row.tags) group.tags.add(tag);
      if (!group.latestAt || (row.at && row.at > group.latestAt)) group.latestAt = row.at ?? group.latestAt;
      if (!group.snippet && row.snippet) group.snippet = row.snippet;
      groups.set(row.threadId, group);
    }
    return [...groups.values()].sort((a, b) => b.terms.size - a.terms.size || b.matches - a.matches || (b.latestAt ?? '').localeCompare(a.latestAt ?? ''));
  }

  private conversationHit(group: MessageGroup, threads: Map<string, ThreadDescriptionRow>, totalTerms: number): MessageConversationHit {
    return {
      thread:       this.threadInfo(group.threadId, threads, { conversationId: group.conversationId }),
      matches:      group.matches,
      matchedTerms: group.terms.size,
      totalTerms,
      latestAt:     group.latestAt,
      snippet:      this.renderer.line(group.snippet, 300),
      tags:         [...group.tags],
    };
  }

  /**
   * Title fallback: conversation title, first user message (transcript, then
   * chat store), worker job label, CLI prompt, thread id. A candidate that
   * names the wallet origin is skipped.
   */
  private threadInfo(
    threadId: string,
    threads: Map<string, ThreadDescriptionRow>,
    fallback: { jobId?: string | null; agentId?: string | null; conversationId?: string | null },
  ): ToolCallThreadInfo {
    const described = threads.get(threadId);
    const candidates = [described?.title, described?.firstUser, described?.chatFirstUser, described?.jobLabel, described?.cliPrompt];
    const title = candidates.find(candidate => candidate && !this.wallet.touchesWallet(candidate)) ?? '';
    const jobLabel = described?.jobLabel && !this.wallet.touchesWallet(described.jobLabel) ? described.jobLabel : null;
    return {
      threadId,
      conversationId: described?.conversationId ?? fallback.conversationId ?? null,
      title:          title ? this.renderer.line(title, 120) : `(untitled thread ${ threadId })`,
      messageCount:   Math.max(described?.transcriptCount ?? 0, described?.chatCount ?? 0),
      jobId:          described?.jobId ?? fallback.jobId ?? null,
      jobLabel,
      agentId:        described?.agentId ?? fallback.agentId ?? null,
    };
  }

  /** Newest first (unknown times last), then row id. */
  private newestFirst(rows: ToolCallRow[]): ToolCallRow[] {
    const at = (row: ToolCallRow) => {
      const millis = row.at ? Date.parse(row.at) : Number.NaN;
      return Number.isFinite(millis) ? millis : Number.NEGATIVE_INFINITY;
    };
    return [...rows].sort((a, b) => at(b) - at(a) || b.rowId.localeCompare(a.rowId));
  }

  /** The id form ProviderToolTranscriptSink appends to scoped tool_call ids. */
  private scopedSuffix(callId: string): string {
    return callId.replace(/[^\w.-]/g, '-');
  }

  private failureMessage(step: string, error: unknown): string {
    if (this.isTimeout(error)) return `${ step } hit its time limit; narrow it with since/before, tool, agent or jobId.`;
    const text = error instanceof Error ? error.message : String(error);
    return `${ step } failed: ${ text.slice(0, 200) }`;
  }

  /** A Postgres statement timeout (SQLSTATE 57014) or its cancel message. */
  private isTimeout(error: unknown): boolean {
    const text = error instanceof Error ? error.message : String(error);
    const code = (error as { code?: unknown } | null)?.code;
    return code === '57014' || /statement timeout|canceling statement/i.test(text);
  }
}
