// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

import { ConversationHistoryModel } from '../../database/models/ConversationHistoryModel';
import { resolveSullaLogsDir } from '../../utils/sullaPaths';
import { DIAGNOSTIC_LOG_SEGMENTS_DIRECTORY } from '@pkg/utils/DiagnosticLogFileWriter';
import { ConversationDiagnosticLogPath } from '../../services/ConversationDiagnosticLogPath';
import { BaseTool, ToolResponse } from '../base';
import {
  ChatStallTraceRecordProjector,
  sanitizeConversationLogId,
  type ChatStallTraceEpisode,
  type ChatStallTraceProjection,
} from './ChatStallTraceRecordProjector';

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

export interface SearchConversationLogsDependencies {
  resolveLogsDir: () => string;
  getFileAssociations: (threadId: string) => Promise<{ log_file: string | null }>;
}

const DEFAULT_DEPENDENCIES: SearchConversationLogsDependencies = {
  resolveLogsDir: () => resolveSullaLogsDir(),
  getFileAssociations: threadId => ConversationHistoryModel.getFileAssociations(threadId),
};

function isThreadScopedLogFile(name: string): boolean {
  if (GLOBAL_LOG_FILES.has(name)) return false;
  // Conversation logs have no retention or naming contract, so any non-global
  // .log/.jsonl file in the logs directory is a recency-search candidate.
  return name.endsWith('.log') || name.endsWith('.jsonl');
}

class ConversationLogFileReader {
  async *readLines(filePath: string): AsyncGenerator<string> {
    let descriptor: number | undefined;
    try {
      const before = fs.lstatSync(filePath);
      if (!before.isFile() || before.isSymbolicLink()) throw new Error('Unsafe conversation log file');
      const noFollow = fs.constants.O_NOFOLLOW ?? 0;
      descriptor = fs.openSync(filePath, fs.constants.O_RDONLY | noFollow);
      const opened = fs.fstatSync(descriptor);
      if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino) {
        throw new Error('Conversation log changed while opening');
      }
      const stream = fs.createReadStream(filePath, { fd: descriptor, autoClose: true, encoding: 'utf8' });
      descriptor = undefined;
      const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
      try {
        for await (const line of lines) yield line;
      } finally {
        lines.close();
        stream.destroy();
      }
    } finally {
      if (descriptor !== undefined) fs.closeSync(descriptor);
    }
  }

  readTail(filePath: string, maxBytes: number): string {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Unsafe conversation log file');
    const noFollow = fs.constants.O_NOFOLLOW ?? 0;
    const fd = fs.openSync(filePath, fs.constants.O_RDONLY | noFollow);
    try {
      const opened = fs.fstatSync(fd);
      if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) {
        throw new Error('Conversation log changed while opening');
      }
      const start = Math.max(0, stat.size - maxBytes);
      const length = stat.size - start;
      const buf = Buffer.alloc(length);
      fs.readSync(fd, buf, 0, length, start);
      return buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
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

  constructor(
    private readonly dependencies: SearchConversationLogsDependencies = DEFAULT_DEPENDENCIES,
    private readonly fileReader: ConversationLogFileReader = new ConversationLogFileReader(),
  ) {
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
    const limit = this.resolveLimit(input.limit);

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
      const safeId = sanitizeConversationLogId(threadId);
      const jsonlName = `conv_${ safeId }.jsonl`;
      const allFiles = fs.readdirSync(dir);
      candidates = allFiles.filter(f => f === jsonlName
        || ConversationDiagnosticLogPath.matchesConversationId(f, threadId)
        || ConversationDiagnosticLogPath.matchesLegacyConversationId(f, threadId))
        .filter(f => this.isSafeFileUnderRoot(dir, f));
      candidates.push(...this.findSegmentFiles(dir, threadId));

      try {
        const assoc = await this.dependencies.getFileAssociations(threadId);
        if (assoc.log_file) {
          const base = path.basename(assoc.log_file);
          const owned = base === jsonlName
            || ConversationDiagnosticLogPath.matchesConversationId(base, threadId)
            || ConversationDiagnosticLogPath.matchesLegacyConversationId(base, threadId);
          if (owned && !candidates.includes(base) && this.isSafeFileUnderRoot(dir, base)) {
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
          responseString: `No log files found for thread ${ threadId } (looked for canonical conv_* diagnostic files and ${ jsonlName }).`,
        };
      }
    } else {
      const directFiles = fs.readdirSync(dir).filter(isThreadScopedLogFile);
      const segmentedFiles = this.findSegmentFiles(dir);
      const withStats = [...new Set([...directFiles, ...segmentedFiles])]
        .filter((f: string) => this.isSafeFileUnderRoot(dir, f))
        .map((f: string) => {
          try {
            return { f, mtimeMs: fs.lstatSync(path.join(dir, f)).mtimeMs };
          } catch {
            return null;
          }
        })
        .filter((x): x is { f: string; mtimeMs: number } => x !== null)
        .filter(x => cutoffMs === undefined || x.mtimeMs >= cutoffMs)
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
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
        const preview = (limit === undefined ? candidates : candidates.slice(0, limit)).join('\n');
        const overflow = limit !== undefined && candidates.length > limit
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
          const tail = this.fileReader.readTail(path.join(dir, f), 4096).trim();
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
      if (limit !== undefined && matches.length >= limit) break;
      try {
        for await (const line of this.fileReader.readLines(path.join(dir, f))) {
          if (!line.toLowerCase().includes(keyword)) continue;
          matches.push(`${ f }: ${ line }`);
          if (limit !== undefined && matches.length >= limit) break;
        }
      } catch {
        continue;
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

  private async searchChatStallTrace(
    dir: string,
    candidates: string[],
    requestedThreadId: string,
    keyword: string,
    rawKeyword: string,
    limit: number | undefined,
  ): Promise<ToolResponse> {
    const jsonlFiles = candidates.filter(file => file.endsWith('.jsonl'));
    const timeline: ChatStallTraceProjection[] = [];
    const seenEvents = new Set<string>();
    const typeMarker = /"type"\s*:\s*"chat_stall_trace"/;

    for (const filename of jsonlFiles) {
      try {
        const filePath = path.join(dir, filename);
        if (!fs.lstatSync(filePath).isFile()) continue;
        for await (const line of this.fileReader.readLines(filePath)) {
          if (!typeMarker.test(line)) continue;
          let row: unknown;
          try { row = JSON.parse(line) } catch { continue }
          const projected = this.traceProjector.project(row, filename, requestedThreadId || undefined);
          if (!projected) continue;
          const identity = JSON.stringify([projected.threadId, projected.eventId]);
          if (limit === undefined) {
            if (seenEvents.has(identity)) continue;
            seenEvents.add(identity);
          } else if (timeline.some(event => event.threadId === projected.threadId && event.eventId === projected.eventId)) {
            continue;
          }
          if (keyword && !this.matchesTraceKeyword(projected, keyword, rawKeyword)) continue;
          this.keepMostRecent(timeline, projected, limit);
        }
      } catch {
        continue;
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

  private findSegmentFiles(logsDirectory: string, threadId?: string): string[] {
    const root = path.resolve(logsDirectory);
    const segmentsRoot = DIAGNOSTIC_LOG_SEGMENTS_DIRECTORY;
    if (!this.isSafeDirectoryUnderRoot(root, segmentsRoot)) return [];

    const files: string[] = [];
    let topicNames: string[];
    try { topicNames = fs.readdirSync(path.join(root, segmentsRoot)).sort() } catch { return files }
    for (const topicName of topicNames) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/.test(topicName)) continue;
      const filename = `${ topicName }.log`;
      const isCandidate = threadId
        ? ConversationDiagnosticLogPath.matchesConversationId(filename, threadId)
        : isThreadScopedLogFile(filename);
      if (!isCandidate) continue;

      const topicRelative = path.join(segmentsRoot, topicName);
      if (!this.isSafeDirectoryUnderRoot(root, topicRelative)) continue;
      let segmentNames: string[];
      try { segmentNames = fs.readdirSync(path.join(root, topicRelative)).sort() } catch { continue }
      for (const segmentName of segmentNames) {
        if (!/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[A-Za-z0-9-]{8,80}$/.test(segmentName)) continue;
        const relativePath = path.join(topicRelative, segmentName, filename);
        if (this.isSafeFileUnderRoot(root, relativePath)) files.push(relativePath);
      }
    }
    return files;
  }

  private isSafeDirectoryUnderRoot(root: string, relativePath: string): boolean {
    return this.isSafePathUnderRoot(root, relativePath, 'directory');
  }

  private isSafeFileUnderRoot(root: string, relativePath: string): boolean {
    return this.isSafePathUnderRoot(root, relativePath, 'file');
  }

  private isSafePathUnderRoot(root: string, relativePath: string, finalKind: 'directory' | 'file'): boolean {
    const resolvedRoot = path.resolve(root);
    const resolvedPath = path.resolve(resolvedRoot, relativePath);
    const relative = path.relative(resolvedRoot, resolvedPath);
    if (!relative || relative === '..' || relative.startsWith(`..${ path.sep }`) || path.isAbsolute(relative)) return false;
    const segments = relative.split(path.sep).filter(Boolean);
    let current = resolvedRoot;
    try {
      for (let index = 0; index < segments.length; index += 1) {
        current = path.join(current, segments[index]);
        const stat = fs.lstatSync(current);
        if (stat.isSymbolicLink()) return false;
        const isFinal = index === segments.length - 1;
        if (!isFinal && !stat.isDirectory()) return false;
        if (isFinal && finalKind === 'directory' && !stat.isDirectory()) return false;
        if (isFinal && finalKind === 'file' && !stat.isFile()) return false;
      }
      return true;
    } catch { return false }
  }

  private matchesTraceKeyword(record: ChatStallTraceProjection, keyword: string, rawKeyword: string): boolean {
    if (JSON.stringify(record).toLowerCase().includes(keyword)) return true;
    if (rawKeyword.length === 0 || rawKeyword.length > 512) return false;
    const lookup = /^[a-f0-9]{64}$/i.test(rawKeyword)
      ? rawKeyword.toLowerCase()
      : createHash('sha256').update(rawKeyword, 'utf8').digest('hex');
    return [record.runId, record.clientRunId, record.callId].some(identifier => identifier === lookup);
  }

  private resolveLimit(value: unknown): number | undefined {
    if (value === undefined || value === null) return undefined;
    const limit = Number(value);
    if (!Number.isFinite(limit) || limit <= 0) return undefined;
    return Math.max(1, Math.floor(limit));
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

  private keepMostRecent(timeline: ChatStallTraceProjection[], candidate: ChatStallTraceProjection, limit?: number): void {
    if (limit === undefined) {
      timeline.push(candidate);
      return;
    }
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
