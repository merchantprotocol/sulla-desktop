// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { ConversationHistoryModel } from '../../database/models/ConversationHistoryModel';
import { resolveSullaLogsDir } from '../../utils/sullaPaths';
import { BaseTool, ToolResponse } from '../base';

/**
 * Log files with no embedded thread/conversation id — global infra logs,
 * never candidates for thread-scoped or recency-window search. Audited
 * 2026-08-21 against the live log dir (task DxHy).
 */
const GLOBAL_LOG_FILES = new Set([
  'frontend-graph.log',
  'chat.log',
  'dispatcher.log',
  'index.log',
  'index.jsonl',
  'persona.log',
  'playbook-debug.log',
  'background-web-requests.log',
]);

const MAX_FILES_SCANNED = 500;
const MAX_BYTES_PER_FILE = 512 * 1024;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

type ChatStallTracePhase =
  | 'stall_enter' | 'stall_clear' | 'stop_snapshot'
  | 'process_started' | 'runtime_exec_started'
  | 'turn_started' | 'turn_completed' | 'turn_failed' | 'turn_stopped' | 'turn_timed_out' | 'turn_disconnected'
  | 'tool_started' | 'executor_completed' | 'result_queued' | 'ui_result_sent' | 'ui_result_not_sent'
  | 'provider_handoff_started' | 'model_activity' | 'cli_receipt' | 'provider_ack_unknown'
  | 'retrying' | 'process_exit' | 'runtime_exec_exit' | 'disconnected' | 'timeout' | 'result_sent' | 'result_not_sent';

interface ChatStallTraceProjection {
  ts: string;
  eventId: string;
  threadId: string;
  runId?: string | null;
  clientRunId?: string | null;
  callId?: string | null;
  phase: ChatStallTracePhase;
  indicator?: 'bubble' | 'glow';
  transition?: 'entered' | 'cleared';
  source?: string;
  activitySource?: string;
  provider?: string;
  success?: boolean;
  status?: string;
  quietMs?: number;
  lastActivityAt?: number;
  cliReceipt?: 'observed' | 'unknown';
  providerAck?: 'unknown';
}

interface ChatStallTraceEpisode {
  eventId: string;
  threadId: string;
  runId?: string | null;
  clientRunId?: string | null;
  indicator: 'bubble' | 'glow';
  startedAt: string;
  quietMs?: number;
  lastActivityAt?: number;
  clearEventId?: string;
  clearedAt?: string;
}

export interface SearchConversationLogsDependencies {
  resolveLogsDir: () => string;
  getFileAssociations: (threadId: string) => Promise<{ log_file: string | null }>;
}

const DEFAULT_DEPENDENCIES: SearchConversationLogsDependencies = {
  resolveLogsDir: () => resolveSullaLogsDir(),
  getFileAssociations: threadId => ConversationHistoryModel.getFileAssociations(threadId),
};

/** Validates the on-disk trace contract and emits only an explicit metadata projection. */
class ChatStallTraceRecordProjector {
  private readonly allowedKeys = new Set([
    'type', 'schemaVersion', 'ts', 'eventId', 'threadId', 'runId', 'clientRunId', 'callId', 'phase',
    'indicator', 'transition', 'source', 'activitySource', 'provider', 'success', 'status', 'quietMs',
    'lastActivityAt', 'cliReceipt', 'providerAck',
  ]);
  private readonly phases = new Set<ChatStallTracePhase>([
    'stall_enter', 'stall_clear', 'stop_snapshot',
    'process_started', 'runtime_exec_started',
    'turn_started', 'turn_completed', 'turn_failed', 'turn_stopped', 'turn_timed_out', 'turn_disconnected',
    'tool_started', 'executor_completed', 'result_queued', 'ui_result_sent', 'ui_result_not_sent',
    'provider_handoff_started', 'model_activity', 'cli_receipt', 'provider_ack_unknown',
    'retrying', 'process_exit', 'runtime_exec_exit', 'disconnected', 'timeout', 'result_sent', 'result_not_sent',
  ]);
  private readonly sources = new Set([
    'timer', 'root_turn', 'chat_activity', 'tool_start', 'tool_result', 'stream',
    'agent_activity', 'user_stop', 'backend_stop', 'provider_stream', 'cli_output', 'runtime_exec', 'unknown',
  ]);
  private readonly providers = new Set(['codex', 'claude-code', 'cursor', 'opencode', 'api', 'unknown']);
  private readonly statuses = new Set(['started', 'completed', 'failed', 'stopped', 'cancelled', 'timeout', 'disconnected', 'ok', 'error', 'unknown']);
  private readonly receipts = new Set<'observed' | 'unknown'>(['observed', 'unknown']);
  private readonly providerAcks = new Set<'unknown'>(['unknown']);

  project(value: unknown, filename: string, requestedThreadId?: string): ChatStallTraceProjection | undefined {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const row = value as Record<string, unknown>;
    if (Object.keys(row).some(key => !this.allowedKeys.has(key))) return undefined;
    if (row.type !== 'chat_stall_trace' || row.schemaVersion !== 1) return undefined;
    if (!('cliReceipt' in row) || !('providerAck' in row)) return undefined;

    const threadId = this.digestIdentifier(row.threadId);
    const eventId = this.digestIdentifier(row.eventId);
    const phase = typeof row.phase === 'string' && this.phases.has(row.phase as ChatStallTracePhase)
      ? row.phase as ChatStallTracePhase : undefined;
    const ts = this.isoTimestamp(row.ts);
    const fileThreadId = filename.startsWith('conv_') && filename.endsWith('.jsonl')
      ? filename.slice('conv_'.length, -'.jsonl'.length) : '';
    const canonicalThreadId = this.canonicalThreadIdentity(fileThreadId);
    const expectedThreadDigest = canonicalThreadId ? this.hashIdentifier(canonicalThreadId) : undefined;
    const requestedFileMatches = !requestedThreadId || sanitizeId(requestedThreadId) === fileThreadId;
    if (!threadId || !eventId || !phase || !ts || !expectedThreadDigest || threadId !== expectedThreadDigest || !requestedFileMatches) {
      return undefined;
    }

    const runId = this.optionalIdentifier(row, 'runId');
    const clientRunId = this.optionalIdentifier(row, 'clientRunId');
    if (runId === false || clientRunId === false) return undefined;
    const callId = this.optionalIdentifier(row, 'callId');
    if (callId === false) return undefined;

    const indicator = this.enumValue(row, 'indicator', ['bubble', 'glow'] as const);
    const transition = this.enumValue(row, 'transition', ['entered', 'cleared'] as const);
    if (indicator === false || transition === false) return undefined;
    if ((phase === 'stall_enter' && (indicator === undefined || transition !== 'entered')) ||
      (phase === 'stall_clear' && (indicator === undefined || transition !== 'cleared'))) return undefined;

    const source = this.stringEnum(row, 'source', this.sources);
    const activitySource = this.stringEnum(row, 'activitySource', this.sources);
    const provider = this.stringEnum(row, 'provider', this.providers);
    const status = this.stringEnum(row, 'status', this.statuses);
    const cliReceipt = this.stringEnum(row, 'cliReceipt', this.receipts);
    const providerAck = this.stringEnum(row, 'providerAck', this.providerAcks);
    if (source === false || activitySource === false || provider === false || status === false || cliReceipt === false || providerAck === false) {
      return undefined;
    }
    if ((phase === 'runtime_exec_started' || phase === 'runtime_exec_exit') && source !== 'runtime_exec') return undefined;
    if ((phase === 'cli_receipt') !== (cliReceipt === 'observed')) return undefined;
    if (row.success !== undefined && typeof row.success !== 'boolean') return undefined;

    const quietMs = this.boundedInteger(row, 'quietMs', 24 * 60 * 60_000);
    const lastActivityAt = this.boundedInteger(row, 'lastActivityAt', Number.MAX_SAFE_INTEGER, 1);
    if (quietMs === false || lastActivityAt === false) return undefined;
    if (typeof lastActivityAt === 'number' && lastActivityAt > Date.parse(ts) + 60_000) return undefined;

    return {
      ts,
      eventId,
      threadId,
      ...(runId !== undefined ? { runId } : {}),
      ...(clientRunId !== undefined ? { clientRunId } : {}),
      ...(callId !== undefined ? { callId } : {}),
      phase,
      ...(indicator !== undefined ? { indicator } : {}),
      ...(transition !== undefined ? { transition } : {}),
      ...(source !== undefined ? { source } : {}),
      ...(activitySource !== undefined ? { activitySource } : {}),
      ...(provider !== undefined ? { provider } : {}),
      ...(row.success !== undefined ? { success: row.success } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(quietMs !== undefined ? { quietMs } : {}),
      ...(lastActivityAt !== undefined ? { lastActivityAt } : {}),
      ...(cliReceipt !== undefined ? { cliReceipt } : {}),
      ...(providerAck !== undefined ? { providerAck } : {}),
    };
  }

  private canonicalThreadIdentity(value: unknown): string | undefined {
    if (typeof value !== 'string' || value.length > 100) return undefined;
    // SullaLogger.resolveJsonlPath replaces invalid characters but preserves UUID case;
    // hash the exact canonical basename spelling that the writer used.
    const canonical = /^(?:thread_[0-9]{1,16}_[a-z0-9]{1,16}|t_[a-z0-9]{1,16}_[a-z0-9]{1,16}|[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/i.test(value)
      ? value : undefined;
    return canonical && sanitizeId(canonical) === canonical ? canonical : undefined;
  }

  private digestIdentifier(value: unknown): string | undefined {
    return typeof value === 'string' && value.length === 64 && /^[a-f0-9]{64}$/.test(value) ? value : undefined;
  }

  private hashIdentifier(value: string): string {
    return createHash('sha256').update(value, 'utf8').digest('hex');
  }

  private optionalIdentifier(row: Record<string, unknown>, key: string): string | null | undefined | false {
    if (!(key in row)) return undefined;
    if (row[key] === null) return null;
    return this.digestIdentifier(row[key]) ?? false;
  }

  private isoTimestamp(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    const millis = Date.parse(value);
    if (!Number.isFinite(millis)) return undefined;
    try { return new Date(millis).toISOString() === value ? value : undefined } catch { return undefined }
  }

  private enumValue<T extends string>(row: Record<string, unknown>, key: string, values: readonly T[]): T | undefined | false {
    if (!(key in row)) return undefined;
    return typeof row[key] === 'string' && values.includes(row[key] as T) ? row[key] as T : false;
  }

  private stringEnum<T extends string>(row: Record<string, unknown>, key: string, values: ReadonlySet<T>): T | undefined | false {
    if (!(key in row)) return undefined;
    return typeof row[key] === 'string' && values.has(row[key] as T) ? row[key] as T : false;
  }

  private boundedInteger(row: Record<string, unknown>, key: string, max: number, min = 0): number | undefined | false {
    if (!(key in row)) return undefined;
    const value = row[key];
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max ? value : false;
  }
}

// Matches the sanitization SullaLogger applies when building filenames
// (resolveFilePath / resolveJsonlPath in SullaLogger.ts) — must stay in
// sync with that logic or thread-id lookups silently miss.
function sanitizeId(id: string): string {
  return id.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 200);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isThreadScopedLogFile(name: string): boolean {
  if (GLOBAL_LOG_FILES.has(name)) return false;
  return name.endsWith('.log') || name.endsWith('.jsonl');
}

/** Read up to the last maxBytes of a file — cheap tail for large logs. */
function readTail(filePath: string, maxBytes: number): string {
  const stat = fs.statSync(filePath);
  const fd = fs.openSync(filePath, 'r');
  try {
    const start = Math.max(0, stat.size - maxBytes);
    const length = stat.size - start;
    const buf = Buffer.alloc(length);
    fs.readSync(fd, buf, 0, length, start);
    return buf.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Read-only search over ~/sulla/logs/ for the Conversation Reader. Two
 * lookup modes:
 *  - thread_id: resolve the specific <channel>_<id>.log / conv_<id>.jsonl
 *    file(s) for that conversation (filename sanitization matches
 *    SullaLogger; conversation_history.log_file is consulted as a
 *    secondary, more robust source).
 *  - no thread_id: scan all thread-scoped files within a recency window
 *    (since / days), excluding the fixed set of global non-thread logs.
 * Optional `keyword` filters matched files down to content lines. Content
 * search is only as useful as what BaseNode actually logs for assistant
 * turns — see task 7BAO; filename/recency lookup does not depend on that.
 */
export class SearchConversationLogsWorker extends BaseTool {
  name = '';
  description = '';

  private readonly traceProjector = new ChatStallTraceRecordProjector();

  constructor(private readonly dependencies: SearchConversationLogsDependencies = DEFAULT_DEPENDENCIES) {
    super();
  }

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    const threadId = typeof input.thread_id === 'string' ? input.thread_id.trim() : '';
    const rawKeyword = typeof input.keyword === 'string' ? input.keyword : '';
    const diagnosticMode = input.diagnostic_mode;
    if (diagnosticMode !== undefined && diagnosticMode !== 'chat_stall_trace') {
      return { successBoolean: false, responseString: 'Unsupported diagnostic mode.' };
    }
    if (diagnosticMode === 'chat_stall_trace' && rawKeyword.length > 512) {
      return { successBoolean: true, responseString: 'No chat stall trace records matched the provided filter.' };
    }
    const keyword = rawKeyword.trim().toLowerCase();
    const days = input.days !== undefined && Number.isFinite(Number(input.days)) ? Number(input.days) : undefined;
    const since = typeof input.since === 'string' ? input.since.trim() : '';
    const limit = Math.min(Math.max(Number(input.limit) || DEFAULT_LIMIT, 1), MAX_LIMIT);

    let dir: string;
    try {
      dir = this.dependencies.resolveLogsDir();
    } catch (err: any) {
      return {
        successBoolean: false,
        responseString: diagnosticMode === 'chat_stall_trace'
          ? 'Could not resolve the local trace log directory.'
          : `Could not resolve log directory: ${ err?.message || err }`,
      };
    }

    if (!fs.existsSync(dir)) {
      return {
        successBoolean: true,
        responseString: diagnosticMode === 'chat_stall_trace'
          ? 'The local chat-stall trace log directory does not exist yet.'
          : `Log directory ${ dir } does not exist yet — no logs to search.`,
      };
    }

    let cutoffMs: number | undefined;
    if (since) {
      const t = Date.parse(since);
      if (!Number.isNaN(t)) cutoffMs = t;
    } else if (days !== undefined) {
      cutoffMs = Date.now() - days * 24 * 60 * 60 * 1000;
    }

    let candidates: string[];

    if (threadId) {
      const safeId = sanitizeId(threadId);
      const logPattern = new RegExp(`_${ escapeRegExp(safeId) }\\.log$`);
      const jsonlName = `conv_${ safeId }.jsonl`;
      const allFiles = fs.readdirSync(dir);
      candidates = allFiles.filter(f => logPattern.test(f) || f === jsonlName);

      try {
        const assoc = await this.dependencies.getFileAssociations(threadId);
        if (assoc.log_file) {
          const base = path.basename(assoc.log_file);
          if (!candidates.includes(base) && fs.existsSync(path.join(dir, base))) {
            candidates.push(base);
          }
        }
      } catch {
        // DB lookup is a best-effort enrichment; filename matching alone still works.
      }

      if (candidates.length === 0) {
        if (diagnosticMode === 'chat_stall_trace') {
          return { successBoolean: true, responseString: 'No chat stall trace JSONL file found for the requested thread.' };
        }
        return {
          successBoolean: true,
          responseString: `No log files found for thread ${ threadId } (looked for *_${ safeId }.log and ${ jsonlName }).`,
        };
      }
    } else {
      const withStats = fs.readdirSync(dir)
        .filter(isThreadScopedLogFile)
        .map(f => {
          try {
            return { f, mtimeMs: fs.statSync(path.join(dir, f)).mtimeMs };
          } catch {
            return null;
          }
        })
        .filter((x): x is { f: string; mtimeMs: number } => x !== null)
        .filter(x => cutoffMs === undefined || x.mtimeMs >= cutoffMs)
        .sort((a, b) => b.mtimeMs - a.mtimeMs)
        .slice(0, MAX_FILES_SCANNED);
      candidates = withStats.map(x => x.f);

      if (candidates.length === 0) {
        return {
          successBoolean: true,
          responseString: cutoffMs !== undefined
            ? `No thread-scoped log files modified since ${ new Date(cutoffMs).toISOString() }.`
            : 'No thread-scoped log files found.',
        };
      }

      if (!keyword && diagnosticMode !== 'chat_stall_trace') {
        const preview = candidates.slice(0, limit).join('\n');
        const overflow = candidates.length > limit
          ? `\n… (${ candidates.length - limit } more — narrow with keyword or a shorter window)`
          : '';
        return {
          successBoolean: true,
          responseString: `${ candidates.length } thread-scoped log file(s) in the recency window:\n${ preview }${ overflow }`,
        };
      }
    }

    if (diagnosticMode === 'chat_stall_trace') {
      return this.searchChatStallTrace(dir, candidates, threadId, keyword, rawKeyword, limit);
    }

    if (!keyword) {
      const sections = candidates.map((f) => {
        try {
          const tail = readTail(path.join(dir, f), 4096).trim();
          const lastLines = tail.split('\n').slice(-10).join('\n');
          return `── ${ f } ──\n${ lastLines }`;
        } catch (err: any) {
          return `── ${ f } ── (read failed: ${ err?.message || err })`;
        }
      });
      return { successBoolean: true, responseString: sections.join('\n\n') };
    }

    const matches: string[] = [];
    for (const f of candidates) {
      if (matches.length >= limit) break;
      let content: string;
      try {
        content = readTail(path.join(dir, f), MAX_BYTES_PER_FILE);
      } catch {
        continue;
      }
      for (const line of content.split('\n')) {
        if (matches.length >= limit) break;
        if (line.toLowerCase().includes(keyword)) {
          matches.push(`${ f }: ${ line.slice(0, 500) }`);
        }
      }
    }

    if (matches.length === 0) {
      return {
        successBoolean: true,
        responseString: `No lines matching "${ keyword }" found across ${ candidates.length } candidate log file(s).`,
      };
    }
    return {
      successBoolean: true,
      responseString: `${ matches.length } matching line(s) for "${ keyword }":\n${ matches.join('\n') }`,
    };
  }

  private searchChatStallTrace(
    dir: string,
    candidates: string[],
    requestedThreadId: string,
    keyword: string,
    rawKeyword: string,
    limit: number,
  ): ToolResponse {
    const jsonlFiles = candidates.filter(file => file.endsWith('.jsonl')).slice(0, MAX_FILES_SCANNED);
    const timeline: ChatStallTraceProjection[] = [];
    const typeMarker = /"type"\s*:\s*"chat_stall_trace"/;

    for (const filename of jsonlFiles) {
      let content: string;
      try {
        const filePath = path.join(dir, filename);
        if (!fs.lstatSync(filePath).isFile()) continue;
        content = readTail(filePath, MAX_BYTES_PER_FILE);
        // A bounded tail can begin in the middle of a JSONL row; never treat that fragment as a record.
        if (fs.statSync(filePath).size > MAX_BYTES_PER_FILE) {
          const firstBoundary = content.indexOf('\n');
          content = firstBoundary < 0 ? '' : content.slice(firstBoundary + 1);
        }
      } catch {
        continue;
      }

      const lines = content.split('\n');
      for (let index = lines.length - 1; index >= 0; index--) {
        const line = lines[index];
        if (!typeMarker.test(line)) continue;
        let row: unknown;
        try { row = JSON.parse(line) } catch { continue }
        const projected = this.traceProjector.project(row, filename, requestedThreadId || undefined);
        if (!projected) continue;
        if (timeline.some(event => event.threadId === projected.threadId && event.eventId === projected.eventId)) continue;
        if (keyword && !this.matchesTraceKeyword(projected, keyword, rawKeyword)) continue;
        this.keepMostRecent(timeline, projected, limit);
      }
    }

    timeline.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts) || a.eventId.localeCompare(b.eventId));
    const episodes = this.buildEpisodes(timeline);
    if (timeline.length === 0) {
      return {
        successBoolean: true,
        responseString: `No chat stall trace records matched across ${ jsonlFiles.length } thread JSONL log file(s).`,
      };
    }

    return {
      successBoolean: true,
      responseString: JSON.stringify({ mode: 'chat_stall_trace', episodes, timeline }, null, 2),
    };
  }

  private matchesTraceKeyword(record: ChatStallTraceProjection, keyword: string, rawKeyword: string): boolean {
    if (JSON.stringify(record).toLowerCase().includes(keyword)) return true;
    if (rawKeyword.length === 0 || rawKeyword.length > 512) return false;
    const lookup = /^[a-f0-9]{64}$/i.test(rawKeyword)
      ? rawKeyword.toLowerCase()
      : createHash('sha256').update(rawKeyword, 'utf8').digest('hex');
    return [record.runId, record.clientRunId, record.callId].some(identifier => identifier === lookup);
  }

  private buildEpisodes(timeline: ChatStallTraceProjection[]): ChatStallTraceEpisode[] {
    const episodes: ChatStallTraceEpisode[] = [];
    const active = new Map<string, ChatStallTraceEpisode>();
    for (const event of timeline) {
      if ((event.phase !== 'stall_enter' && event.phase !== 'stall_clear') || !event.indicator) continue;
      const run = event.runId ?? event.clientRunId;
      const key = run ? `${ event.threadId }:${ run }:${ event.indicator }` : undefined;
      if (event.phase === 'stall_enter' && event.transition === 'entered') {
        const episode: ChatStallTraceEpisode = {
          eventId: event.eventId,
          threadId: event.threadId,
          ...(event.runId !== undefined ? { runId: event.runId } : {}),
          ...(event.clientRunId !== undefined ? { clientRunId: event.clientRunId } : {}),
          indicator: event.indicator,
          startedAt: event.ts,
          ...(event.quietMs !== undefined ? { quietMs: event.quietMs } : {}),
          ...(event.lastActivityAt !== undefined ? { lastActivityAt: event.lastActivityAt } : {}),
        };
        episodes.push(episode);
        if (key) active.set(key, episode);
      } else if (event.phase === 'stall_clear' && event.transition === 'cleared') {
        const episode = key ? active.get(key) : undefined;
        if (!key || !episode) continue;
        episode.clearEventId = event.eventId;
        episode.clearedAt = event.ts;
        active.delete(key);
      }
    }
    return episodes;
  }

  private keepMostRecent(timeline: ChatStallTraceProjection[], candidate: ChatStallTraceProjection, limit: number): void {
    let lower = 0;
    let upper = timeline.length;
    while (lower < upper) {
      const middle = Math.floor((lower + upper) / 2);
      const candidateIsNewer = Date.parse(candidate.ts) > Date.parse(timeline[middle].ts)
        || (candidate.ts === timeline[middle].ts && candidate.eventId.localeCompare(timeline[middle].eventId) < 0);
      if (candidateIsNewer) upper = middle;
      else lower = middle + 1;
    }
    if (lower >= limit) return;
    timeline.splice(lower, 0, candidate);
    if (timeline.length > limit) timeline.pop();
  }
}
