// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * SullaLogger — unified logging for the Sulla agent subsystem.
 *
 * Combines two capabilities in a single service:
 *
 * 1. **Topic logging** (infrastructure) — console-like log/warn/error/info/debug
 *    that writes to per-topic files (e.g. websocket.log, chat.log).
 *
 *      const log = SullaLogger.topic('websocket');
 *      log.log('[WS] Connected');
 *      log.warn('[WS] Reconnecting');
 *
 * 2. **Conversation logging** — structured, per-conversation event streams
 *    (messages, LLM calls, tool calls, graph/workflow lifecycle).
 *
 *      const logger = getSullaLogger();
 *      logger.logGraphStarted(convId, 'Sulla', { channel: 'sulla-desktop' });
 *      logger.logMessage(convId, 'user', 'Hello');
 *
 *    Every conversation event is sealed once (crypto-wallet data removed),
 *    then goes straight to the Postgres transcript (AgentTranscriptDirectWriter,
 *    with a short-lived write-ahead spool), which is the only conversation
 *    history. When the user turned "Training logs" on, the same sealed event is
 *    also exported to conv_<id>.jsonl in the chosen folder
 *    (TrainingLogExportWriter). No other per-conversation file exists.
 *
 * Topic logs land in ~/sulla/logs/ (or $SULLA_HOME_DIR/logs/).
 */

import { redactToolArgs } from '../tools/toolCardFormatters';

import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import util from 'node:util';

import { autoTitleAfterMessages } from './ConversationTitleService';
import { TitleMessageBuffer } from './TitleMessageBuffer';
import { ToolCallLogWriter } from './ToolCallLogWriter';
import { ChatStallTraceRecorder, type ChatStallTraceInput, type ChatStallTraceResult } from './ChatStallTraceRecorder';
import { AgentTranscriptRuntime, type AgentTranscriptRuntimePort, type TranscriptEventSeal } from './AgentTranscriptRuntime';
import { AgentTranscriptWalletSeal } from './AgentTranscriptWalletSeal';
import type { LegacyTranscriptImportCounts } from './LegacyTranscriptImporter';
import { TrainingLogExportWriterFactory } from './trainingLogs/TrainingLogExportWriterFactory';
import { ConversationHistoryModel, type GraphHistoryOrigin } from '../database/models/ConversationHistoryModel';
import { HeartbeatLineage } from './HeartbeatLineage';
import { resolveSullaLogsDir } from '../utils/sullaPaths';
import type { ProducerIdentity, ReplyAttemptSupersededEventPayload } from '../types/ProducerIdentity';

// ── Types ──

export type ConversationType = 'workflow' | 'graph';

export interface ConversationMeta {
  id:           string;
  type:         ConversationType;
  name:         string;
  parentId?:    string;
  workflowId?:  string;
  agentId?:     string;
  channel?:     string;
  startedAt:    string;
  completedAt?: string;
  status?:      string;
  error?:       string;
  heartbeatRun?: unknown;
  heartbeatLineage?: unknown;
}

export interface ConversationEvent {
  ts:            string;
  type:          string;
  [key: string]: unknown;
}

/** Assistant producer or durable input identity plus optional reply lifecycle fields. */
export interface ConversationMessageProducerMetadata {
  producer?: ProducerIdentity;
  disposition?: string;
  supersededBy?: ProducerIdentity;
  inputProducerId?: string;
}

/** Where conversation events are exported as training logs (conv_<id>.jsonl) when the user turned that on. */
export interface TrainingLogExportPort {
  /** Exports one already-sealed event if the Training logs switch is on; never blocks or throws. */
  write(conversationId: string, sealedEvent: ConversationEvent): boolean;
  /** The conversation ended or was deleted; its next prompt is exported in full. */
  forgetConversation(conversationId: string): void;
}

// ══════════════════════════════════════════════════════════════════════════════
// TopicLog — console-compatible logger that writes to a single topic file
// ══════════════════════════════════════════════════════════════════════════════

type LogLevel = 'debug' | 'info';

let globalLogLevel: LogLevel = 'debug';

export function setLogLevel(level: LogLevel): void {
  globalLogLevel = level;
}

/**
 * A console-like logger backed by a file in ~/sulla/logs/{topic}.log.
 *
 * Import aliased as `console` for drop-in replacement:
 *
 *   import { wsLogger as console } from '...';
 *   console.log('works like before');
 */
export class TopicLog {
  private readonly filePath:    string;
  private readonly maxBytes:    number;
  private readonly backupCount: number;
  private currentBytes:         number;
  private sessionWritten = false;

  constructor(topic: string, dir: string, options: { maxBytes?: number; backupCount?: number } = {}) {
    this.filePath = path.join(dir, `${ topic }.log`);
    this.maxBytes = Math.max(1, Math.floor(options.maxBytes ?? 25 * 1024 * 1024));
    this.backupCount = Math.max(0, Math.floor(options.backupCount ?? 2));
    try {
      this.currentBytes = fs.statSync(this.filePath).size;
    } catch {
      this.currentBytes = 0;
    }
  }

  log(message: any, ...args: any[]): void {
    this.write('LOG', message, args);
  }

  error(message: any, ...args: any[]): void {
    this.write('ERROR', message, args);
  }

  warn(message: any, ...args: any[]): void {
    this.write('WARN', message, args);
  }

  info(message: any, ...args: any[]): void {
    this.write('INFO', message, args);
  }

  debug(message: any, ...args: any[]): void {
    if (globalLogLevel === 'debug') {
      this.write('DEBUG', message, args);
    }
  }

  private write(level: string, message: any, args: any[]): void {
    try {
      const ts = new Date().toISOString();
      const formatted = args.length > 0
        ? util.format(message, ...args)
        : (typeof message === 'string' ? message : util.inspect(message));
      const header = this.sessionWritten
        ? ''
        : `\n${ '='.repeat(80) }\n=== SESSION START: ${ ts } (PID ${ process.pid }) ===\n${ '='.repeat(80) }\n`;
      let payload = Buffer.from(`${ header }${ ts } [${ level }] ${ formatted }\n`, 'utf-8');

      if (payload.length > this.maxBytes) {
        const suffix = Buffer.from('\n...[topic log entry truncated]\n', 'utf-8');
        payload = suffix.length >= this.maxBytes
          ? suffix.subarray(0, this.maxBytes)
          : Buffer.concat([payload.subarray(0, this.maxBytes - suffix.length), suffix]);
      }

      if (this.currentBytes > 0 && this.currentBytes + payload.length > this.maxBytes) {
        this.rotate();
      }

      fs.appendFileSync(this.filePath, payload);
      this.currentBytes += payload.length;
      this.sessionWritten = true;
    } catch {
      // Silently drop — don't let logging failures crash the app
    }
  }

  private rotate(): void {
    if (this.backupCount === 0) {
      fs.unlinkSync(this.filePath);
      this.currentBytes = 0;
      return;
    }

    for (let index = this.backupCount; index >= 1; index--) {
      const destination = this.backupPath(index);
      const source = index === 1 ? this.filePath : this.backupPath(index - 1);

      if (fs.existsSync(destination)) fs.unlinkSync(destination);
      if (fs.existsSync(source)) fs.renameSync(source, destination);
    }
    this.currentBytes = 0;
  }

  private backupPath(index: number): string {
    const extension = path.extname(this.filePath);
    return `${ this.filePath.slice(0, -extension.length) }.${ index }${ extension }`;
  }
}

// ══════════════════════════════════════════════════════════════════════════════
// SullaLogger — singleton combining topic + conversation logging
// ══════════════════════════════════════════════════════════════════════════════

class SullaLogger extends EventEmitter {
  private readonly chatStallTraceRecorder: ChatStallTraceRecorder;
  private readonly toolCallLogWriter: ToolCallLogWriter;
  private readonly heartbeatLineage = new HeartbeatLineage();
  /** The one crypto-wallet seal; every sink gets the event it produced. */
  private readonly walletSeal: TranscriptEventSeal;
  // ── Activity throttle: track last DB update per conversationId ──
  private lastActivityUpdate = new Map<string, number>();
  private static readonly ACTIVITY_THROTTLE_MS = 30_000; // 30 seconds

  // ── Message accumulator for auto-title generation ──
  private readonly messageBuffer = new TitleMessageBuffer();

  // ── Topic log cache (static, shared across all callers) ──
  private static topics = new Map<string, TopicLog>();

  /**
   * @param transcript   The Postgres transcript (the only conversation history).
   *                     It also owns the wallet seal (with the persisted ids).
   * @param trainingLogs The optional conv_<id>.jsonl export; it follows the
   *                     Training logs preference itself.
   * @param walletSeal   Defaults to the transcript's seal; without a
   *                     transcript, an in-memory seal, so no sink ever gets an
   *                     unsealed event.
   */
  constructor(
    private readonly transcript: AgentTranscriptRuntimePort | null = null,
    private readonly trainingLogs: TrainingLogExportPort | null = null,
    walletSeal: TranscriptEventSeal | null = null,
  ) {
    super();
    this.walletSeal = walletSeal ?? transcript ?? new AgentTranscriptWalletSeal();
    this.setMaxListeners(20);
    this.toolCallLogWriter = new ToolCallLogWriter(
      (id, event) => this.log(id, event),
      (name, args) => redactToolArgs(name.replace(/^mcp__.*?__|^[^/]+\//, ''), args),
    );
    this.chatStallTraceRecorder = new ChatStallTraceRecorder({
      write: (threadId, event) => this.recordDiagnostic(threadId, event),
    });
  }

  // ── Topic logging ────────────────────────────────────────────────────────

  /**
   * Get a console-compatible logger that writes to ~/sulla/logs/{name}.log.
   * Instances are cached — calling topic('websocket') twice returns the same object.
   */
  static topic(name: string): TopicLog {
    let t = SullaLogger.topics.get(name);
    if (!t) {
      const dir = resolveSullaLogsDir();
      fs.mkdirSync(dir, { recursive: true });
      t = new TopicLog(name, dir);
      SullaLogger.topics.set(name, t);
    }
    return t;
  }

  // ── Conversation logging ─────────────────────────────────────────────────

  /**
   * Ephemeral subconscious conversations (memory-recall, observation
   * writer/recall, summarizer, tool-result digester) use a `subconscious_*`
   * threadId (see GraphRegistry). They are internal machinery, not user-facing
   * chats: they keep their transcript but never enter conversation history.
   */
  private static isSubconscious(conversationId: string): boolean {
    return typeof conversationId === 'string' && conversationId.startsWith('subconscious_');
  }

  /**
   * Seals one event once, then hands the same sealed event to the Postgres
   * transcript and the training export. Every event passes the seal whether
   * Training logs are on or off, so it learns every wallet call id (tool_call,
   * llm_call and cli_event alike) before a later result can reach either sink.
   * True only when the transcript queued rows for it; false when it was
   * excluded as wallet data or could not be queued.
   */
  private persist(conversationId: string, event: ConversationEvent): boolean {
    let sealed: ReturnType<TranscriptEventSeal['seal']>;
    try {
      sealed = this.walletSeal.seal(conversationId, event);
    } catch (err) {
      // An event the seal cannot read is never written anywhere unsealed.
      globalThis.console.error(`[SullaLogger] Could not seal a conversation event; it was not stored (${ err instanceof Error ? err.name : 'UnknownError' }, ${ conversationId })`);
      return false;
    }
    const outcome = this.transcript?.accept(conversationId, sealed, this.heartbeatLineage.activeTags(conversationId)) ?? 'refused';
    if (sealed.event) {
      try {
        this.trainingLogs?.write(conversationId, sealed.event as ConversationEvent);
      } catch (err) {
        globalThis.console.error('[SullaLogger] Training log export failed:', err);
      }
    }
    return outcome === 'queued';
  }

  /**
   * Persist payload-free diagnostics without publishing conversation activity.
   * Stall telemetry must not emit normal `event` listeners or bump
   * ConversationHistory activity, either of which could alter UI/run state.
   * The event is stored unchanged (the stall-trace projector reads it as is).
   */
  private recordDiagnostic(conversationId: string, event: ConversationEvent): boolean {
    if (event.type !== 'chat_stall_trace') return false;
    try {
      return this.persist(conversationId, event);
    } catch (err) {
      globalThis.console.error('[SullaLogger] Failed to write chat stall trace:', err);
      return false;
    }
  }

  /** Start a new conversation — records it in conversation history. */
  start(meta: ConversationMeta, graphOrigin?: GraphHistoryOrigin): void {
    // Subconscious agents keep their transcript (log()) but stay out of the
    // history UI.
    if (SullaLogger.isSubconscious(meta.id)) return;
    try {
      this.emit('conversation', { kind: 'start', meta });
      const lineageMetadata = {
        threadId: meta.id,
        heartbeatRun: meta.heartbeatRun,
        heartbeatLineage: meta.heartbeatLineage,
      };
      this.heartbeatLineage.registerThread(meta.id, lineageMetadata);

      // Record to conversation history DB (fire-and-forget). There is no
      // per-conversation log file: the transcript lives in Postgres.
      ConversationHistoryModel.recordConversation({
        graphOrigin,
        id:         meta.id,
        type:       meta.type,
        title:      meta.name,
        thread_id:  meta.id,
        channel_id: meta.channel,
        agent_id:   meta.agentId,
        lineageMetadata,
        status:     'active',
      }).catch(err => globalThis.console.error('[SullaLogger] Failed to record conversation to history:', err));
    } catch (err) {
      // Use globalThis.console to avoid circular reference
      globalThis.console.error('[SullaLogger] Failed to start conversation:', err);
    }
  }

  /** Update a conversation (e.g. on completion). */
  update(meta: Partial<ConversationMeta> & { id: string }): void {
    try {
      this.emit('conversation', { kind: 'update', meta });

      // If status indicates completion, close in history DB
      if (meta.status === 'completed' || meta.status === 'failed') {
        ConversationHistoryModel.closeConversation(meta.id)
          .catch(err => globalThis.console.error('[SullaLogger] Failed to close conversation in history:', err));
      }
      if (meta.completedAt || ['completed', 'failed', 'stopped', 'interrupted', 'cancelled', 'done', 'returned', 'max_iterations', 'max_loops'].includes(String(meta.status))) {
        // Terminal helpers may log their final event synchronously after update().
        queueMicrotask(() => {
          const flush = this.transcript?.flushThread(meta.id) ?? Promise.resolve(true);
          void flush.then((flushed) => {
            if (!flushed) globalThis.console.warn(`[SullaLogger] Transcript flush timed out at job end (${ meta.id })`);
          }).catch(err => globalThis.console.warn(`[SullaLogger] Transcript flush failed at job end (${ meta.id }, ${ err instanceof Error ? err.name : 'UnknownError' })`));
        });
      }
    } catch (err) {
      globalThis.console.error('[SullaLogger] Failed to update conversation:', err);
    }
  }

  /** Append an event to a conversation's transcript. True once the transcript writer queued it (false for wallet data). */
  log(conversationId: string, event: ConversationEvent): boolean {
    const isSubconscious = SullaLogger.isSubconscious(conversationId);
    try {
      const accepted = this.persist(conversationId, event);
      if (!isSubconscious) this.emit('event', { conversationId, event });

      // Throttled activity update to history DB (max once per 30s per conversation)
      if (!isSubconscious) {
        const now = Date.now();
        const lastUpdate = this.lastActivityUpdate.get(conversationId) ?? 0;
        if (now - lastUpdate >= SullaLogger.ACTIVITY_THROTTLE_MS) {
          this.lastActivityUpdate.set(conversationId, now);
          ConversationHistoryModel.updateActivity(conversationId)
            .catch(err => globalThis.console.error('[SullaLogger] Failed to update activity in history:', err));
        }
      }
      return accepted;
    } catch (err) {
      globalThis.console.error('[SullaLogger] Failed to write event:', err);
      return false;
    }
  }

  // ── Convenience methods ──

  logWorkflowStarted(conversationId: string, workflowName: string, workflowId: string, opts?: { channel?: string; parentId?: string }): void {
    this.start({
      id:         conversationId,
      type:       'workflow',
      name:       workflowName,
      workflowId,
      channel:    opts?.channel,
      parentId:   opts?.parentId,
      startedAt:  new Date().toISOString(),
      status:     'running',
    });
    this.log(conversationId, {
      ts:   new Date().toISOString(),
      type: 'workflow_started',
      workflowId,
      workflowName,
    });
  }

  logWorkflowCompleted(conversationId: string, status: string, error?: string): void {
    const now = new Date().toISOString();
    this.update({ id: conversationId, completedAt: now, status, error });
    this.log(conversationId, {
      ts:   now,
      type: 'workflow_completed',
      status,
      ...(error ? { error } : {}),
    });
    this.lastActivityUpdate.delete(conversationId);
  }

  logNodeEvent(conversationId: string, type: string, nodeId: string, nodeLabel: string, data?: Record<string, unknown>): void {
    this.log(conversationId, {
      ts: new Date().toISOString(),
      type,
      nodeId,
      nodeLabel,
      ...data,
    });
  }

  logGraphStarted(conversationId: string, agentName: string, opts?: { agentId?: string; channel?: string; parentId?: string; graphOrigin?: GraphHistoryOrigin; heartbeatRun?: unknown; heartbeatLineage?: unknown }): void {
    this.start({
      id:        conversationId,
      type:      'graph',
      name:      agentName,
      agentId:   opts?.agentId,
      channel:   opts?.channel,
      parentId:  opts?.parentId,
      heartbeatRun: opts?.heartbeatRun,
      heartbeatLineage: opts?.heartbeatLineage,
      startedAt: new Date().toISOString(),
      status:    'running',
    }, opts?.graphOrigin);
    this.log(conversationId, {
      ts:      new Date().toISOString(),
      type:    'graph_started',
      agentName,
      agentId: opts?.agentId,
    });
  }

  logGraphCompleted(conversationId: string, status: string, data?: Record<string, unknown>): void {
    this.settleGraph(conversationId, 'graph_completed', status, data);
  }

  logGraphAborted(conversationId: string, status: 'stopped' | 'interrupted'): void {
    this.settleGraph(conversationId, 'graph_aborted', status);
  }

  private settleGraph(conversationId: string, type: 'graph_completed' | 'graph_aborted', status: string, data?: Record<string, unknown>): void {
    const now = new Date().toISOString();
    this.update({ id: conversationId, completedAt: now, status });
    this.log(conversationId, {
      ts:   now,
      type,
      status,
      ...data,
    });
    this.heartbeatLineage.forgetThread(conversationId);
    this.lastActivityUpdate.delete(conversationId);
  }

  logMessage(
    conversationId: string,
    role: 'user' | 'assistant' | 'system',
    content: string,
    producer?: ConversationMessageProducerMetadata,
  ): void {
    this.log(conversationId, {
      ts:   new Date().toISOString(),
      type: 'message',
      role,
      content,
      ...(producer ?? {}),
    });

    // Accumulate messages for auto-title generation
    if (role === 'user' || role === 'assistant') {
      const buffer = this.messageBuffer.append(conversationId, { role, content });

      // Trigger auto-title after threshold (fire-and-forget)
      autoTitleAfterMessages(conversationId, buffer)
        .then(done => { if (done) this.messageBuffer.delete(conversationId); })
        .catch(err => globalThis.console.error('[SullaLogger] Auto-title failed:', err));
    }
  }

  /** Record a superseded provider attempt without repeating its message content. */
  logReplyAttemptSuperseded(conversationId: string, attempt: ReplyAttemptSupersededEventPayload): void {
    this.log(conversationId, {
      ts: new Date().toISOString(),
      type: 'reply_attempt_superseded',
      ...attempt,
      disposition: 'superseded',
    });
  }

  logToolCall(conversationId: string, toolName: string, args: unknown, result?: unknown, toolCallId?: string): Promise<boolean> {
    return Promise.resolve(this.toolCallLogWriter.write(conversationId, toolName, args, result, toolCallId));
  }

  /** One-time import of conv_*.jsonl transcripts written by older installs (meta/backfill_agent_transcripts). */
  async backfillAgentTranscripts(days = 30): Promise<LegacyTranscriptImportCounts> {
    if (!this.transcript) throw new Error('Agent transcript runtime is not available');
    return this.transcript.backfill(days);
  }

  /**
   * Before a conversation's history row is deleted: save every transcript
   * row still waiting for that thread (its spool is deleted once saved) and
   * drop its prompt state. Never deletes or touches any training-log file.
   * Returns false when Postgres could not confirm within the budget; the
   * spool then stays and is replayed later.
   */
  async flushTranscript(threadId: string, waitMs = 2000): Promise<boolean> {
    this.transcript?.forgetPromptState(threadId);
    this.trainingLogs?.forgetConversation(threadId);
    return this.transcript ? this.transcript.flushThread(threadId, waitMs) : true;
  }

  flushThreadForRead(threadId: string): Promise<boolean> {
    return this.transcript?.flushThreadForRead?.(threadId) ?? Promise.resolve(true);
  }

  flushAllForRead(): Promise<boolean> {
    return this.transcript?.flushAllForRead?.() ?? Promise.resolve(true);
  }

  flushAllTranscripts(waitMs = 5000): Promise<boolean> {
    return this.transcript ? this.transcript.flushAll(waitMs) : Promise.resolve(true);
  }

  /** Persist only allowlisted, payload-free chat diagnostics in the thread's transcript. */
  recordChatStallTrace(input: ChatStallTraceInput, resolvedRunId?: unknown): ChatStallTraceResult {
    return this.chatStallTraceRecorder.record(input, resolvedRunId);
  }

  logLLMCall(conversationId: string, direction: 'request' | 'response', data: Record<string, unknown>): void {
    this.log(conversationId, {
      ts:        new Date().toISOString(),
      type:      'llm_call',
      direction,
      ...data,
    });
  }
}

// ── Singleton ──

let instance: SullaLogger | null = null;

export function getSullaLogger(): SullaLogger {
  if (!instance) {
    const runtime = new AgentTranscriptRuntime(resolveSullaLogsDir());
    runtime.start();
    instance = new SullaLogger(runtime, new TrainingLogExportWriterFactory(runtime.legacyCutover).create());
  }
  return instance;
}

// ── Backward-compatible alias ──

export const getConversationLogger = getSullaLogger;

export { SullaLogger };
