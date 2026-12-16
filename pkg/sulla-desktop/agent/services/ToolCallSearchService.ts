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
  /** A chat row within this many ms of a same-tool transcript tool_call row in its thread is the same call. */
  chatTwinWindowMs:    number;
}

export const DEFAULT_TOOL_CALL_SEARCH_SERVICE_OPTIONS: ToolCallSearchServiceOptions = Object.freeze({
  budgetMs:                8_000,
  reserveMs:               2_000,
  countBudgetMs:           2_500,
  firstChunkRows:          500,
  minChunkRows:            100,
  maxChunkRows:            8_000,
  firstChunkConversations: 50,
  maxChunkConversations:   400,
  keepRows:                240,
  chatTwinWindowMs:        120_000,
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
 * holds no twin). Scans page newest-first under one deadline; each statement
 * gets at most the remaining budget. The wallet seal runs inside the search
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
        request.limit, deadline, notes, 'Tool-call search',
      ),
      this.scanPages(
        (cursor, size, timeoutMs) => this.repository.searchChatCalls(scope, walletPattern, { cursor: cursor.chat, conversations: size, timeoutMs }),
        { first: this.options.firstChunkConversations, min: 10, max: this.options.maxChunkConversations },
        request.limit, deadline, notes, 'Chat tool-call search',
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
    const needsCompanions = calls.some(row => row.shape !== 'tool_call');
    if (needsCompanions && deadline.remaining() > 500) {
      companions = await this.companionsFor(calls, deadline).catch((error) => {
        notes.push(this.failureMessage('Pairing calls with their results', error));
        companionsSkipped = true;
        return [];
      });
    } else if (needsCompanions) {
      companionsSkipped = true;
      notes.push('Ran out of time before pairing calls with their results; some calls may show twice or without a result.');
    }
    calls = this.sealed(this.deduplicated(calls, companions), companions);
    if (request.failedOnly) calls = calls.filter(row => this.outcomeOf(row, companions) === 'failed');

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

    const complete = transcript.exhausted && chat.exhausted;
    if (!complete && (transcript.scanned > 0 || chat.scanned > 0)) {
      notes.push(`Searched the newest ${ transcript.scanned.toLocaleString('en-US') } stored tool-call records and ${ chat.scanned.toLocaleString('en-US') } chat conversations within the time limit; older ones were not reached. Narrow with since/before, tool, agent or jobId to reach them.`);
    }
    if (messagePage?.scanCapped) notes.push('Message text was searched in the most recent messages and conversations only.');
    const removed = fetchedCount - calls.length;
    const callTotal = Math.max(calls.length, transcript.matchTotal + chat.matchTotal - removed);
    return {
      ok:     true,
      result: {
        request,
        calls:              shownCalls.map(row => this.hit(row, companions, threads)),
        callTotal,
        callTotalIsMinimum: transcript.fetchCapped || chat.fetchCapped || !complete || companionsSkipped || transcript.failed || chat.failed,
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
   * that fails or times out ends the scan with a note.
   */
  private async scanPages(
    fetch: PageFetcher, sizes: { first: number; min: number; max: number }, limit: number,
    deadline: SearchDeadline, notes: string[], label: string,
  ): Promise<ScanOutcome> {
    const outcome: ScanOutcome = { rows: [], matchTotal: 0, scanned: 0, exhausted: false, fetchCapped: false, failed: false };
    let cursor: ToolCallScanCursor = {};
    let size = sizes.first;
    let enoughAt: number | null = null;
    for (;;) {
      const timeoutMs = this.statementBudget(deadline);
      if (timeoutMs < 250) break;
      if (enoughAt !== null && deadline.now() - enoughAt >= this.options.countBudgetMs) break;
      const started = deadline.now();
      let page: ToolCallSearchPage;
      try {
        page = await fetch(cursor, size, timeoutMs);
      } catch (error) {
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
      if (enoughAt === null && outcome.matchTotal > limit) enoughAt = deadline.now();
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
    const timeoutMs = Math.max(500, this.statementBudget(deadline));
    const [threadIds, excluded] = await Promise.all([
      request.conversationId ? this.repository.resolveConversation(request.conversationId, timeoutMs) : Promise.resolve(undefined),
      request.excludeConversationIds.length ? this.repository.resolveDescendants(request.excludeConversationIds, timeoutMs) : Promise.resolve(undefined),
    ]);
    if (excluded?.capped) notes.push('The excluded conversations launched more workers than could be listed; some of their calls may still appear.');
    return {
      terms:            request.terms,
      messageTerms:     this.messageTerms(request),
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

  /** Message text matches ANY word of three or more characters (ranked by how many match); a shorter query is matched whole. */
  private messageTerms(request: ToolCallSearchRequest): string[] {
    const long = request.terms.filter(term => term.length >= 3);
    if (long.length > 0) return long;
    return request.query ? [request.query.toLowerCase()] : [];
  }

  /**
   * Canonical tool_call rows and Claude results for cli/llm fallback calls
   * (bounded by their threads and earliest time), and transcript twins of
   * chat rows (same threads, a window around their times).
   */
  private companionsFor(calls: ToolCallRow[], deadline: SearchDeadline): Promise<ToolCallCompanionRow[]> {
    const fallback = calls.filter(row => (row.shape === 'claude_cli' || row.shape === 'codex_cli' || row.shape === 'llm_call') && row.callId);
    const chat = calls.filter(row => row.shape === 'chat');
    const times = (rows: ToolCallRow[]) => rows.map(row => (row.at ? Date.parse(row.at) : Number.NaN)).filter(Number.isFinite);
    const fallbackTimes = times(fallback);
    const chatTimes = times(chat);
    const window = this.options.chatTwinWindowMs;
    return this.repository.findCompanions(
      {
        threadIds:      fallback.map(row => row.threadId),
        callIds:        fallback.map(row => row.callId as string),
        scopedSuffixes: fallback.map(row => this.scopedSuffix(row.callId as string)),
        since:          fallbackTimes.length ? new Date(Math.min(...fallbackTimes) - 60_000) : undefined,
      },
      {
        threadIds: chat.map(row => row.threadId),
        callIds:   chat.map(row => this.transcriptIdOfChat(row.callId)).filter((id): id is string => Boolean(id)),
        from:      chatTimes.length ? new Date(Math.min(...chatTimes) - window) : undefined,
        to:        chatTimes.length ? new Date(Math.max(...chatTimes) + window) : undefined,
      },
      Math.max(500, deadline.remaining() - 500),
    );
  }

  /**
   * Keeps one record per call. tool_call rows win; a cli/llm row is dropped
   * when a tool_call row records the same call id (exact or scoped suffix); a
   * Codex started item is dropped when its completed item is present; a chat
   * row is dropped when its thread has a transcript tool_call of the same tool
   * (same arguments when both are known) within the twin window.
   */
  private deduplicated(calls: ToolCallRow[], companions: ToolCallCompanionRow[]): ToolCallRow[] {
    const recordedIds = new Map<string, string[]>();
    const addId = (threadId: string, id: string) => recordedIds.set(threadId, [...(recordedIds.get(threadId) ?? []), id]);
    for (const companion of companions.filter(row => row.kind === 'tool_call' && row.callId)) addId(companion.threadId, companion.callId);
    for (const row of calls.filter(call => call.shape === 'tool_call' && call.callId)) addId(row.threadId, row.callId as string);
    const hasToolCallRow = (row: ToolCallRow) => {
      if (!row.callId) return false;
      const suffix = `-${ this.scopedSuffix(row.callId) }`;
      return (recordedIds.get(row.threadId) ?? []).some(id => id === row.callId || id.endsWith(suffix));
    };
    const twins = [
      ...companions.filter(row => row.kind === 'chat_twin').map(row => ({ threadId: row.threadId, toolName: row.toolName, argsText: row.argsText, at: row.at })),
      ...calls.filter(row => row.shape === 'tool_call').map(row => ({ threadId: row.threadId, toolName: row.toolName, argsText: row.argsText, at: row.at })),
    ];
    const transcriptIds = new Set([
      ...companions.filter(row => row.kind === 'chat_twin' && row.callId).map(row => row.callId),
      ...calls.filter(row => row.shape === 'tool_call' && row.callId).map(row => row.callId as string),
    ]);
    const hasTranscriptTwin = (row: ToolCallRow) => transcriptIds.has(this.transcriptIdOfChat(row.callId) ?? '\u0000') || twins.some(twin => twin.threadId === row.threadId
      && (twin.toolName ?? '').toLowerCase() === (row.toolName ?? '').toLowerCase()
      && Math.abs(Date.parse(twin.at ?? '') - Date.parse(row.at ?? '')) <= this.options.chatTwinWindowMs
      && (!twin.argsText || !row.argsText || this.sameArgs(twin.argsText, row.argsText)));
    const completedCodex = new Set(calls.filter(row => row.shape === 'codex_cli' && row.hasResult).map(row => `${ row.threadId }\u0000${ row.callId }`));
    const seen = new Set<string>();
    return calls.filter((row) => {
      if ((row.shape === 'claude_cli' || row.shape === 'codex_cli' || row.shape === 'llm_call') && hasToolCallRow(row)) return false;
      if (row.shape === 'chat' && hasTranscriptTwin(row)) return false;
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

  private outcomeOf(row: ToolCallRow, companions: ToolCallCompanionRow[]): ToolCallOutcome {
    const paired = this.claudeResult(row, companions);
    if (paired) return paired.isError ? 'failed' : 'worked';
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

  /** Groups message hits by conversation, ranked by how many query words matched, then by hits, then by recency. */
  private groupMessages(rows: MessageSearchRow[]): MessageGroup[] {
    const groups = new Map<string, MessageGroup>();
    for (const row of rows) {
      const group = groups.get(row.threadId) ?? { threadId: row.threadId, conversationId: row.conversationId, matches: 0, terms: new Set<number>(), latestAt: null, snippet: '' };
      group.matches += 1;
      for (const term of row.matchedTerms) group.terms.add(term);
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

  /** Same arguments when both parse to the same JSON, or their text matches. */
  private sameArgs(a: string, b: string): boolean {
    const normal = (text: string) => {
      try { return JSON.stringify(this.sortedKeys(JSON.parse(text))) } catch { return text.trim() }
    };
    return normal(a) === normal(b);
  }

  private sortedKeys(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(item => this.sortedKeys(item));
    if (value && typeof value === 'object') {
      const record = value as Record<string, unknown>;
      return Object.fromEntries(Object.keys(record).sort().map(key => [key, this.sortedKeys(record[key])]));
    }
    return value;
  }

  /** Chat tab tool rows store the transcript's call id with a `tool_` prefix. */
  private transcriptIdOfChat(callId: string | null): string | null {
    if (!callId) return null;
    return callId.startsWith('tool_') ? callId.slice('tool_'.length) : callId;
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
