// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { AgentTranscriptMessageInput, AgentTranscriptRepositoryPort } from '../database/models/AgentTranscriptRepository';
import { AgentTranscriptBatchAccumulator, type AgentTranscriptBatchEntry } from './AgentTranscriptBatchAccumulator';
import type { TranscriptJobTaskLookup, TranscriptLogger } from './AgentTranscriptJobTaskLookup';
import { AgentTranscriptLane } from './AgentTranscriptLane';
import { AgentTranscriptSpoolLineDecoder, type AgentTranscriptRecordEncoder, type AgentTranscriptSpoolLine } from './AgentTranscriptRecordEncoder';
import type { AgentTranscriptSpoolPort } from './AgentTranscriptSpool';
import { AgentTranscriptSpoolReplayer } from './AgentTranscriptSpoolReplayer';
import type { SealedTranscriptEvent } from './AgentTranscriptWalletSeal';

/**
 * What became of one accepted event:
 * - queued: its rows are on their way to Postgres (spooled first);
 * - excluded: the whole event was crypto-wallet data, so nothing is stored;
 * - refused: it could not be queued (logged), so nothing is stored.
 */
export type TranscriptAcceptOutcome = 'queued' | 'excluded' | 'refused';

/** Postgres connection state, as PostgresClient reports it. */
export interface TranscriptDatabaseAvailability {
  isConnected(): boolean;
  onAvailable(listener: () => void): () => void;
}

/** The disk-critical pause: while it reports false, rows wait in the spool. */
export interface TranscriptIngestGate {
  canIngest(): Promise<boolean>;
}

export type TranscriptRowStore = Pick<AgentTranscriptRepositoryPort, 'insertDirectBatch' | 'getWalletCallIds'>;

/** Where the synchronous exit flush is registered (the Node process in production). */
export interface TranscriptProcessExitHook {
  once(event: 'exit', listener: () => void): unknown;
}

export interface TranscriptWriterTimers {
  setTimeout(callback: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(timer: ReturnType<typeof setTimeout>): void;
}

/** Remembers up to `capacity` thread ids, forgetting the least recently added. */
class RecentThreadSet {
  private readonly ids = new Set<string>();

  constructor(private readonly capacity: number) {}

  has(threadId: string): boolean {
    return this.ids.has(threadId);
  }

  add(threadId: string): void {
    this.ids.delete(threadId);
    if (this.ids.size >= this.capacity) {
      const oldest = this.ids.values().next().value;
      if (oldest !== undefined) this.ids.delete(oldest);
    }
    this.ids.add(threadId);
  }
}

/**
 * Writes every agent transcript event straight to Postgres, with no loss.
 *
 * Path of one event (all per thread, strictly in order):
 * 1. `accept()` (synchronous, on the agent's call) takes an event already
 *    sealed by SullaLogger (wallet seal, with every wallet call id from
 *    earlier runs already loaded), then media omission, prompt-once dedup,
 *    serialize, hash. Nothing else; the agent never waits on disk or Postgres.
 * 2. Write-ahead: the rows are appended to the thread's spool file with one
 *    async append per batch (everything logged in the same tick shares one
 *    append).
 * 3. Insert: appended rows go to Postgres in file order, 200 per transaction,
 *    idempotent on (thread_id, line_sha256).
 * 4. The spool file is deleted as soon as every row in it is saved.
 *
 * Postgres down, restarting or the disk-critical pause: rows keep landing in
 * the spool; inserts resume on the availability signal or a backoff timer, in
 * FIFO order, before anything newer for that thread. A spool left by an
 * earlier run is replayed at startup the same way, and a thread's new rows are
 * appended behind it. On process exit, rows not yet on disk are appended
 * synchronously and fsynced. Rows still waiting in a spool are fsynced about a
 * second after they land (skipped when Postgres saved them first). The exact
 * window a force-quit, crash or power loss can still lose is documented in
 * docs/training-log-format.md ("Transcript durability").
 *
 * Postgres down: a lane with rows waits for the availability signal, and a
 * writer-level probe (at most every few seconds) also tries one insert, so a
 * restarted Postgres is noticed even when nothing else in the app touches it.
 */
export class AgentTranscriptDirectWriter {
  /** Rows waiting in memory for spool append or database confirmation. Beyond this, rows are refused (and logged). */
  static readonly maxPendingBytes = 64 * 1024 * 1024;
  /** Unconfirmed spool-backed rows kept in memory per thread; larger tails are re-read from the spool. */
  static readonly maxLiveBytesPerThread = 2 * 1024 * 1024;
  static readonly maxRowsPerInsert = 200;
  static readonly maxBytesPerInsert = 4 * 1024 * 1024;
  static readonly maxConcurrentInserts = 4;
  private static readonly maxRetryDelayMs = 30_000;
  /** Longest wait between probes for a Postgres that went away. */
  static readonly maxDatabaseProbeDelayMs = 5_000;
  /** How long rows sit in a spool before it is fsynced (skipped when Postgres saved them first). */
  static readonly spoolSyncDelayMs = 1_000;
  /** Read barriers only wait briefly for the active in-memory batch. */
  static readonly readBarrierTimeoutMs = 100;
  private static readonly readBarrierWarningIntervalMs = 30_000;

  private readonly lanes = new Map<string, AgentTranscriptLane>();
  /** Lanes with rows to save that found Postgres disconnected; the probe retries them. */
  private readonly waitingForDatabase = new Set<AgentTranscriptLane>();
  private databaseProbeTimer: ReturnType<typeof setTimeout> | null = null;
  private databaseProbeAttempts = 0;
  /** Threads whose earlier rows were already linked to their agent_job_tasks row in this run. */
  private readonly jobTaskLinked = new RecentThreadSet(5000);
  private readonly insertPermitWaiters: Array<() => void> = [];
  private readonly appendWaiters = new Map<string, Array<() => void>>();
  /** Coalesces explicit durable flushes so timed-out callers cannot add lane waiters. */
  private readonly flushOperations = new Map<string, Promise<void>>();
  /** Coalesces buffered flushes so frequent read polls do not attach waiters to a slow batch. */
  private readonly bufferedFlushOperations = new Map<string, Promise<void>>();
  private bufferedFlushAllOperation: Promise<void> | null = null;
  private activeInserts = 0;
  private pendingBytes = 0;
  private refusing = false;
  private removeAvailabilityListener: (() => void) | null = null;
  private recovery: Promise<void> = Promise.resolve();
  private readonly batchAccumulator: AgentTranscriptBatchAccumulator;
  private lastReadBarrierWarningAt: number | null = null;
  private started = false;

  constructor(
    private readonly encoder: AgentTranscriptRecordEncoder,
    private readonly spool: AgentTranscriptSpoolPort,
    private readonly store: TranscriptRowStore,
    private readonly jobTasks: TranscriptJobTaskLookup,
    private readonly availability: TranscriptDatabaseAvailability,
    private readonly ingestGate: TranscriptIngestGate,
    private readonly logger: TranscriptLogger = console,
    private readonly replayer: AgentTranscriptSpoolReplayer = new AgentTranscriptSpoolReplayer(spool),
    private readonly decoder: AgentTranscriptSpoolLineDecoder = new AgentTranscriptSpoolLineDecoder(),
    private readonly timers: TranscriptWriterTimers = { setTimeout: (callback, ms) => setTimeout(callback, ms), clearTimeout: timer => clearTimeout(timer) },
  ) {
    this.batchAccumulator = new AgentTranscriptBatchAccumulator(
      (threadId, entries) => this.persistBufferedLines(threadId, entries),
      this.timers,
      () => this.availability.isConnected(),
      (threadId, error) => this.onBufferedBatchFailure(threadId, error),
      threadId => this.onBufferedBatchDrained(threadId),
      undefined,
      undefined,
      undefined,
      undefined,
      threadId => this.onBufferedBatchDeferred(threadId),
    );
  }

  /**
   * Starts recovery: spools left by an earlier run are opened and replayed
   * as soon as Postgres is available, and rows not yet on disk are flushed
   * synchronously when the process exits.
   */
  start(exitHook: TranscriptProcessExitHook | null = process): void {
    if (this.started) return;
    this.started = true;
    exitHook?.once('exit', () => this.flushSyncOnExit());
    this.removeAvailabilityListener = this.availability.onAvailable(() => this.resumeAll());
    this.recovery = this.recoverLeftoverSpools();
  }

  /**
   * Accepts one sealed event for the thread's transcript (see
   * TranscriptAcceptOutcome). Never throws and never waits.
   */
  accept(threadId: string, sealed: SealedTranscriptEvent, tags: readonly string[] = []): TranscriptAcceptOutcome {
    try {
      const encoded = this.encoder.encode(threadId, sealed, tags);
      const lane = this.lane(threadId);
      lane.skippedWallet += encoded.excluded;
      // A fully excluded event stores nothing; its skip count is saved with the thread's next insert.
      if (encoded.lines.length === 0) return encoded.excluded > 0 ? 'excluded' : 'refused';

      const bytes = encoded.lines.reduce((sum, line) => sum + line.bytes, 0);
      if (this.pendingBytes + bytes > AgentTranscriptDirectWriter.maxPendingBytes) {
        // Only reachable when the disk refuses appends and Postgres is down too.
        // The next prompt must be stored in full, since this one is lost.
        this.encoder.forget(threadId);
        if (!this.refusing) {
          this.refusing = true;
          this.logger.error(`[AgentTranscriptWriter] Spool and Postgres both unavailable and ${ AgentTranscriptDirectWriter.maxPendingBytes } bytes are waiting; refusing transcript rows until they drain (${ threadId })`);
        }
        return 'refused';
      }
      lane.pending.push(...encoded.lines);
      lane.pendingBytes += bytes;
      this.pendingBytes += bytes;
      // While the spool refuses appends, rows go straight to Postgres and the
      // append is retried on its own timer.
      if (lane.appendBlocked) this.requestInsert(lane);
      else this.scheduleAppend(lane);
      return 'queued';
    } catch (error) {
      this.encoder.forget(threadId);
      this.logger.error(`[AgentTranscriptWriter] Could not encode a transcript event (${ this.errorName(error) }, ${ threadId })`);
      return 'refused';
    }
  }

  /** Best-effort read barrier; it only pushes rows already in the batch accumulator. */
  flushThread(threadId: string, timeoutMs = AgentTranscriptDirectWriter.readBarrierTimeoutMs): Promise<boolean> {
    return this.flushBufferedForRead(this.flushBufferedThread(threadId), timeoutMs, `thread ${ threadId }`);
  }

  /** Best-effort global read barrier; replaying lanes and spool deletion are not part of it. */
  flushAll(timeoutMs = AgentTranscriptDirectWriter.readBarrierTimeoutMs): Promise<boolean> {
    return this.flushBufferedForRead(this.flushBufferedThreads(), timeoutMs, 'all threads');
  }

  /**
   * Waits until everything logged for the thread is saved in Postgres and its
   * spool is gone. Returns false on timeout; the spool then stays on disk and
   * is replayed later, so nothing is lost either way.
   */
  async flushThreadDurably(threadId: string, timeoutMs = 2000): Promise<boolean> {
    let operation = this.flushOperations.get(threadId);
    if (!operation) {
      operation = this.recovery.then(async() => {
        const lane = this.lanes.get(threadId);
        if (lane) await this.flushLane(lane);
      });
      this.flushOperations.set(threadId, operation);
      void operation.finally(() => {
        if (this.flushOperations.get(threadId) === operation) this.flushOperations.delete(threadId);
      }).catch(() => undefined);
    }
    return this.waitForFlush(operation, timeoutMs);
  }

  async flushAllDurably(timeoutMs = 2000): Promise<boolean> {
    if (!await this.waitForFlush(this.recovery, timeoutMs)) return false;
    const threadIds = new Set([...this.lanes.keys(), ...this.batchAccumulator.threadIds()]);
    const flushed = await Promise.all([...threadIds].map(threadId => this.flushThreadDurably(threadId, timeoutMs)));
    return flushed.every(Boolean);
  }

  /** Best-effort read barrier for one thread; replay/retry lanes are deliberately untouched. */
  flushThreadForRead(threadId: string, timeoutMs = AgentTranscriptDirectWriter.readBarrierTimeoutMs): Promise<boolean> {
    return this.flushThread(threadId, timeoutMs);
  }

  /** Best-effort global read barrier that only pushes currently buffered batches. */
  flushAllForRead(timeoutMs = AgentTranscriptDirectWriter.readBarrierTimeoutMs): Promise<boolean> {
    return this.flushAll(timeoutMs);
  }

  /** The thread's next llm_call request is stored with a full prompt snapshot. */
  forgetPromptState(threadId: string): void {
    this.encoder.forget(threadId);
  }

  dispose(): void {
    this.removeAvailabilityListener?.();
    this.removeAvailabilityListener = null;
    this.batchAccumulator.dispose();
    if (this.databaseProbeTimer) this.timers.clearTimeout(this.databaseProbeTimer);
    this.databaseProbeTimer = null;
    this.waitingForDatabase.clear();
    for (const lane of this.lanes.values()) {
      if (lane.retryTimer) this.timers.clearTimeout(lane.retryTimer);
      if (lane.appendRetryTimer) this.timers.clearTimeout(lane.appendRetryTimer);
      if (lane.syncTimer) this.timers.clearTimeout(lane.syncTimer);
      lane.retryTimer = null;
      lane.appendRetryTimer = null;
      lane.syncTimer = null;
    }
  }

  /**
   * Process-exit path: appends rows that are not yet on disk, synchronously,
   * and fsyncs them, so a normal quit loses nothing even if the machine loses
   * power right after. Rows of an append that was still running are written
   * again after a line break; a duplicate is a no-op on replay and a torn
   * half-line is skipped.
   */
  flushSyncOnExit(): void {
    for (const lane of this.lanes.values()) {
      const lines = [...lane.inFlight, ...lane.pending];
      if (lines.length === 0) continue;
      try {
        this.spool.appendSyncOnExit(lane.threadId, `\n${ lines.map(line => line.line).join('') }`);
      } catch (error) {
        this.logger.error(`[AgentTranscriptWriter] Could not spool ${ lines.length } transcript rows at exit (${ this.errorName(error) }, ${ lane.threadId })`);
      }
    }
  }

  private async recoverLeftoverSpools(): Promise<void> {
    let threadIds: string[];
    try {
      threadIds = await this.spool.listThreadIds();
    } catch (error) {
      this.logger.error(`[AgentTranscriptWriter] Could not list transcript spools for recovery (${ this.errorName(error) })`);
      return;
    }
    if (threadIds.length > 0) this.logger.warn(`[AgentTranscriptWriter] Replaying ${ threadIds.length } transcript spool(s) left by an earlier run`);
    for (const threadId of threadIds) this.requestInsert(this.lane(threadId));
  }

  /** Postgres is (back) up: every waiting thread retries now instead of after its backoff. */
  private resumeAll(): void {
    this.waitingForDatabase.clear();
    this.databaseProbeAttempts = 0;
    if (this.databaseProbeTimer) {
      this.timers.clearTimeout(this.databaseProbeTimer);
      this.databaseProbeTimer = null;
    }
    for (const lane of this.lanes.values()) {
      if (lane.retryTimer) {
        this.timers.clearTimeout(lane.retryTimer);
        lane.retryTimer = null;
      }
      if (lane.appendBlocked) this.scheduleAppend(lane);
      this.requestInsert(lane);
    }
    void this.batchAccumulator.flushAll().catch(() => undefined);
  }

  private lane(threadId: string): AgentTranscriptLane {
    let lane = this.lanes.get(threadId);
    if (!lane) {
      lane = new AgentTranscriptLane(threadId);
      this.lanes.set(threadId, lane);
    }
    return lane;
  }

  /**
   * Learns whether an earlier run left rows for this thread; they go first.
   * Returns false when the spool could not be inspected: the lane then stays
   * unopened (nothing is appended, inserted or deleted for it, so rows an
   * earlier run left can never be removed unsaved) and the next append or
   * insert attempt inspects again. Its rows wait in memory meanwhile.
   */
  private async open(lane: AgentTranscriptLane): Promise<boolean> {
    const opening = lane.opened ??= lane.runFileOperation(async() => {
      const state = await this.spool.inspect(lane.threadId);
      if (state.size > 0) {
        lane.fileBytes = state.size;
        lane.confirmedBytes = 0;
        lane.replayMode = true;
        lane.needsNewline = !state.endsWithNewline;
      }
      lane.inspected = true;
      if (lane.openFailing) {
        lane.openFailing = false;
        this.logger.warn(`[AgentTranscriptWriter] Transcript spool readable again (${ lane.threadId })`);
        if (!lane.appendBlocked) {
          // The waiting rows go to the spool now, not after the append backoff.
          lane.appendRetryAttempts = 0;
          if (lane.appendRetryTimer) this.timers.clearTimeout(lane.appendRetryTimer);
          lane.appendRetryTimer = null;
          this.scheduleAppend(lane);
        }
      }
    });
    try {
      await opening;
      return true;
    } catch (error) {
      if (lane.opened === opening) lane.opened = null;
      if (!lane.openFailing) {
        lane.openFailing = true;
        this.logger.error(`[AgentTranscriptWriter] Could not inspect the transcript spool (${ this.errorName(error) }); rows wait in memory and it is inspected again (${ lane.threadId })`);
      }
      return false;
    }
  }

  private scheduleAppend(lane: AgentTranscriptLane): void {
    if (lane.appending || lane.pending.length === 0 || lane.directInsertInFlight) return;
    lane.appending = true;
    queueMicrotask(() => { void this.appendPending(lane) });
  }

  private async appendPending(lane: AgentTranscriptLane): Promise<void> {
    try {
      if (!await this.open(lane)) {
        this.scheduleAppendRetry(lane);
        return;
      }
      while (lane.pending.length > 0) {
        if (!await this.appendBatch(lane)) return;
      }
    } finally {
      lane.appending = false;
      if (lane.pending.length > 0 && !lane.appendBlocked && !lane.appendRetryTimer) this.scheduleAppend(lane);
      this.notifyAppendWaiters(lane);
      this.settle(lane);
    }
  }

  private async flushLane(lane: AgentTranscriptLane): Promise<void> {
    while (lane.pending.length > 0 || lane.inFlight.length > 0 || lane.appending) {
      this.scheduleAppend(lane);
      await this.waitForAppend(lane);
    }
    try {
      await this.batchAccumulator.flushThread(lane.threadId);
    } catch {
      // The failed batch stays represented by its durable spool and is replayed below.
    }
    this.requestInsert(lane);
    await lane.waitUntilFlushed();
  }

  private waitForAppend(lane: AgentTranscriptLane): Promise<void> {
    if (lane.pending.length === 0 && lane.inFlight.length === 0 && !lane.appending) return Promise.resolve();
    return new Promise(resolve => {
      const waiters = this.appendWaiters.get(lane.threadId) ?? [];
      waiters.push(resolve);
      this.appendWaiters.set(lane.threadId, waiters);
    });
  }

  private notifyAppendWaiters(lane: AgentTranscriptLane): void {
    if (lane.pending.length > 0 || lane.inFlight.length > 0 || lane.appending) return;
    for (const resolve of this.appendWaiters.get(lane.threadId) ?? []) resolve();
    this.appendWaiters.delete(lane.threadId);
  }

  private async waitForFlush(operation: Promise<void>, timeoutMs: number): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      return await Promise.race([
        operation.then(() => true, () => false),
        new Promise<boolean>(resolve => { timer = this.timers.setTimeout(() => resolve(false), timeoutMs) }),
      ]);
    } finally {
      if (timer) this.timers.clearTimeout(timer);
    }
  }

  private flushBufferedThread(threadId: string): Promise<void> {
    let operation = this.bufferedFlushOperations.get(threadId);
    if (!operation) {
      operation = this.batchAccumulator.flushThread(threadId);
      this.bufferedFlushOperations.set(threadId, operation);
      void operation.finally(() => {
        if (this.bufferedFlushOperations.get(threadId) === operation) this.bufferedFlushOperations.delete(threadId);
      }).catch(() => undefined);
    }
    return operation;
  }

  private flushBufferedThreads(): Promise<void> {
    if (this.bufferedFlushAllOperation) return this.bufferedFlushAllOperation;
    const operation = Promise.all(this.batchAccumulator.threadIds().map(threadId => this.flushBufferedThread(threadId)))
      .then(() => undefined);
    this.bufferedFlushAllOperation = operation;
    void operation.finally(() => {
      if (this.bufferedFlushAllOperation === operation) this.bufferedFlushAllOperation = null;
    }).catch(() => undefined);
    return operation;
  }

  private async flushBufferedForRead(operation: Promise<void>, timeoutMs: number, scope: string): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const flushed = await Promise.race([
        operation.then(() => true, () => false),
        new Promise<boolean>(resolve => { timer = this.timers.setTimeout(() => resolve(false), timeoutMs) }),
      ]);
      if (!flushed) this.warnReadBarrierIncomplete(scope);
      return flushed;
    } catch {
      this.warnReadBarrierIncomplete(scope);
      return false;
    } finally {
      if (timer) this.timers.clearTimeout(timer);
    }
  }

  private warnReadBarrierIncomplete(scope: string): void {
    const now = Date.now();
    if (this.lastReadBarrierWarningAt !== null && now - this.lastReadBarrierWarningAt < AgentTranscriptDirectWriter.readBarrierWarningIntervalMs) return;
    this.lastReadBarrierWarningAt = now;
    this.logger.warn(`[AgentTranscriptWriter] Read barrier did not flush ${ scope } in time; reading committed transcript rows`);
  }

  /** Appends everything pending as one write. Returns false when the append failed. */
  private async appendBatch(lane: AgentTranscriptLane): Promise<boolean> {
    const batch = lane.pending.splice(0);
    const batchBytes = batch.reduce((sum, line) => sum + line.bytes, 0);
    lane.pendingBytes -= batchBytes;
    lane.inFlight = batch;
    try {
      await lane.runFileOperation(async() => {
        const prefix = lane.needsNewline ? '\n' : '';
        const batchStartOffset = lane.fileBytes + Buffer.byteLength(prefix, 'utf8');
        await this.spool.append(lane.threadId, prefix + batch.map(line => line.line).join(''));
        // Counters change inside the file operation, so a delete queued
        // behind this append always sees the bytes it added.
        lane.needsNewline = false;
        lane.fileBytes += batchBytes + prefix.length;
        lane.inFlight = [];
        this.scheduleSpoolSync(lane);
        if (!lane.replayMode) {
          let offset = batchStartOffset;
          const entries: AgentTranscriptBatchEntry[] = batch.map(line => {
            offset += line.bytes;
            const lineOffset = offset;
            return {
              line,
              afterPersisted: () => { lane.confirmedBytes = lineOffset },
            };
          });
          if (!this.batchAccumulator.add(lane.threadId, entries)) {
            // The JSONL file is the durable queue. Stop growing this memory
            // tail, let any current batch finish, then replay from its saved offset.
            lane.replayMode = true;
            lane.live = [];
            lane.liveBytes = 0;
            if (this.batchAccumulator.hasPending(lane.threadId)) {
              void this.batchAccumulator.flushThread(lane.threadId).catch(() => undefined);
            } else {
              this.requestInsert(lane);
            }
          }
        } else {
          this.requestInsert(lane);
        }
      });
      this.pendingBytes -= batchBytes;
      if (this.refusing && this.pendingBytes < AgentTranscriptDirectWriter.maxPendingBytes / 2) {
        this.refusing = false;
        this.logger.warn('[AgentTranscriptWriter] Transcript spool is accepting rows again');
      }
      if (lane.appendBlocked) {
        lane.appendBlocked = false;
        lane.appendRetryAttempts = 0;
        this.logger.warn(`[AgentTranscriptWriter] Transcript spool writable again (${ lane.threadId })`);
      }
      return true;
    } catch (error) {
      // Keep the rows, in order, at the front of the queue.
      lane.inFlight = [];
      lane.pending.unshift(...batch);
      lane.pendingBytes += batchBytes;
      if (!lane.appendBlocked) {
        this.logger.error(`[AgentTranscriptWriter] Transcript spool append failed (${ this.errorName(error) }); writing straight to Postgres and retrying the spool (${ lane.threadId })`);
      }
      lane.appendBlocked = true;
      // A failed append may have written part of the batch; resynchronize
      // with what is really on disk and read the tail back from the file.
      await this.resyncAfterFailedAppend(lane);
      this.scheduleAppendRetry(lane);
      this.requestInsert(lane);
      return false;
    }
  }

  private async resyncAfterFailedAppend(lane: AgentTranscriptLane): Promise<void> {
    await lane.runFileOperation(async() => {
      try {
        const state = await this.spool.inspect(lane.threadId);
        if (state.size !== lane.fileBytes) {
          lane.fileBytes = state.size;
          lane.needsNewline = !state.endsWithNewline;
          this.switchToReplay(lane);
        }
      } catch {
        // Unreadable: keep counters; the next successful append or replay corrects them.
      }
    });
  }

  /** The spool is shorter than recorded (changed outside Sulla): trust what is on disk. */
  private async resyncShortSpool(lane: AgentTranscriptLane): Promise<void> {
    await lane.runFileOperation(async() => {
      const state = await this.spool.inspect(lane.threadId);
      if (state.size >= lane.fileBytes) return;
      this.logger.warn(`[AgentTranscriptWriter] Transcript spool shrank outside Sulla; continuing from what is on disk (${ lane.threadId })`);
      lane.fileBytes = state.size;
      lane.confirmedBytes = Math.min(lane.confirmedBytes, state.size);
      lane.needsNewline = !state.endsWithNewline;
      this.switchToReplay(lane);
    });
  }

  private switchToReplay(lane: AgentTranscriptLane): void {
    lane.replayMode = true;
    lane.live = [];
    lane.liveBytes = 0;
  }

  /**
   * Starts saving the lane's rows unless a save is running or backing off.
   * While Postgres reports disconnected, the lane waits for the availability
   * signal and the writer's probe; `force` (the probe and the backoff timer)
   * tries anyway, because PostgresClient reconnects only when someone asks.
   */
  private requestInsert(lane: AgentTranscriptLane, force = false): void {
    if (this.batchAccumulator.hasPending(lane.threadId)) {
      lane.insertRequested = true;
      return;
    }
    if (lane.inserting) {
      lane.insertRequested = true;
      return;
    }
    if (lane.retryTimer) return;
    // An unopened lane may have a spool from an earlier run; an opened one
    // needs work only while its spool exists or blocked rows wait.
    if (lane.opened !== null && lane.fileBytes === 0 && !lane.hasUnsavedRows()) return;
    if (!force && !this.availability.isConnected()) {
      this.waitForDatabase(lane);
      return;
    }
    this.waitingForDatabase.delete(lane);
    lane.inserting = true;
    lane.insertRequested = false;
    void this.insertSaved(lane);
  }

  private async insertSaved(lane: AgentTranscriptLane): Promise<void> {
    await this.acquireInsertPermit();
    try {
      if (!await this.open(lane)) {
        this.scheduleRetry(lane);
        return;
      }
      // Ids that exist only in Postgres (legacy import, or before the local
      // registry), merged again whenever the registry evicted the thread.
      if (this.encoder.needsWalletRestore(lane.threadId)) {
        this.encoder.restoreWalletCallIds(lane.threadId, await this.store.getWalletCallIds(lane.threadId));
      }
      for (;;) {
        const batch = await this.nextInsertBatch(lane);
        if (!batch) break;
        if (batch.rows.length > 0) {
          if (!await this.ingestGate.canIngest()) {
            // Disk-critical pause: the rows stay in the spool, nothing is dropped.
            this.scheduleRetry(lane);
            return;
          }
          await this.saveRows(lane, batch.rows);
        }
        batch.commit();
      }
      await this.removeSpoolIfSaved(lane);
      lane.retryAttempts = 0;
      if (lane.insertFailing) {
        lane.insertFailing = false;
        this.logger.warn(`[AgentTranscriptWriter] Transcript rows saved to Postgres again (${ lane.threadId })`);
      }
    } catch (error) {
      if (!lane.insertFailing) {
        lane.insertFailing = true;
        this.logger.error(`[AgentTranscriptWriter] Postgres transcript write failed (${ this.errorName(error) }); rows stay in the spool and are retried in order (${ lane.threadId })`);
      }
      // Postgres went away: the writer's probe retries within seconds of its return.
      // Any other failure backs off on the lane's own timer.
      if (this.availability.isConnected()) this.scheduleRetry(lane);
      else this.waitForDatabase(lane);
    } finally {
      lane.directInsertInFlight = false;
      this.releaseInsertPermit();
      lane.inserting = false;
      if (lane.insertRequested && !lane.retryTimer) {
        lane.insertRequested = false;
        this.requestInsert(lane);
      }
      this.settle(lane);
    }
  }

  /** The next rows to save, strictly in order, with what to record once they are saved. */
  private async nextInsertBatch(lane: AgentTranscriptLane): Promise<{ rows: AgentTranscriptMessageInput[]; commit: () => void } | null> {
    if (lane.replayMode) {
      if (lane.confirmedBytes < lane.fileBytes) {
        const chunk = await this.replayer.readChunk(lane.threadId, lane.confirmedBytes, lane.fileBytes);
        if (chunk.skippedLines > 0) {
          this.logger.warn(`[AgentTranscriptWriter] Skipped ${ chunk.skippedLines } torn spool line(s) left by an interrupted write (${ lane.threadId })`);
        }
        if (chunk.nextOffset <= lane.confirmedBytes) {
          await this.resyncShortSpool(lane);
          return null;
        }
        return { rows: chunk.rows, commit: () => { lane.confirmedBytes = chunk.nextOffset } };
      }
      // Caught up with the file. Rows of an append still running are added to
      // the file, not to memory, so stay in replay mode until it lands.
      if (lane.inFlight.length > 0) return null;
      lane.replayMode = false;
    }

    if (lane.live.length > 0) {
      const taken = this.takeBatch(lane.live);
      return {
        rows: taken.lines.map(line => this.decodeLive(line)),
        commit: () => {
          if (lane.replayMode) {
            // The tail moved to the file while these rows were saving; their
            // bytes are still the confirmed prefix.
            lane.confirmedBytes += taken.bytes;
            return;
          }
          lane.live.splice(0, taken.lines.length);
          lane.liveBytes -= taken.bytes;
          lane.confirmedBytes += taken.bytes;
        },
      };
    }

    // The spool refuses appends: save pending rows directly, but only when
    // nothing durable is ahead of them, so order holds.
    if (lane.appendBlocked && lane.pending.length > 0 && lane.confirmedBytes >= lane.fileBytes && lane.inFlight.length === 0) {
      const taken = this.takeBatch(lane.pending);
      lane.directInsertInFlight = true;
      return {
        rows: taken.lines.map(line => this.decodeLive(line)),
        commit: () => {
          lane.directInsertInFlight = false;
          const removed = lane.pending.splice(0, taken.lines.length);
          const bytes = removed.reduce((sum, line) => sum + line.bytes, 0);
          lane.pendingBytes -= bytes;
          this.pendingBytes -= bytes;
        },
      };
    }
    return null;
  }

  private takeBatch(lines: readonly AgentTranscriptSpoolLine[]): { lines: AgentTranscriptSpoolLine[]; bytes: number } {
    const taken: AgentTranscriptSpoolLine[] = [];
    let bytes = 0;
    for (const line of lines) {
      if (taken.length >= AgentTranscriptDirectWriter.maxRowsPerInsert) break;
      if (taken.length > 0 && bytes + line.bytes > AgentTranscriptDirectWriter.maxBytesPerInsert) break;
      taken.push(line);
      bytes += line.bytes;
    }
    return { lines: taken, bytes };
  }

  private decodeLive(line: AgentTranscriptSpoolLine): AgentTranscriptMessageInput {
    const row = this.decoder.decode(line.line);
    // The encoder wrote this line moments ago; failing to read it back is a bug.
    if (!row) throw new Error('Transcript spool line could not be decoded');
    return row;
  }

  private async saveRows(lane: AgentTranscriptLane, rows: AgentTranscriptMessageInput[]): Promise<void> {
    const jobTask = await this.jobTasks.findByThreadId(lane.threadId);
    if (jobTask) {
      for (const row of rows) {
        row.job_id = jobTask.job_id;
        row.task_index = jobTask.task_index;
        row.agent_id ??= jobTask.agent_id;
      }
    }
    const skippedWallet = lane.skippedWallet;
    await this.store.insertDirectBatch({
      threadId:      lane.threadId,
      messages:      rows,
      linkJobTask:   jobTask && !this.jobTaskLinked.has(lane.threadId) ? jobTask : null,
      walletCallIds: this.encoder.walletCallIds(lane.threadId),
      skippedWallet,
    });
    lane.skippedWallet -= skippedWallet;
    if (jobTask) this.jobTaskLinked.add(lane.threadId);
  }

  private async persistBufferedLines(threadId: string, entries: readonly AgentTranscriptBatchEntry[]): Promise<void> {
    const lane = this.lanes.get(threadId);
    if (!lane) throw new Error('Transcript lane disappeared before its buffered batch was saved');
    await this.acquireInsertPermit();
    try {
      if (!await this.ingestGate.canIngest()) throw new Error('Transcript ingest is paused');
      await this.saveRows(lane, entries.map(entry => this.decodeLive(entry.line)));
    } finally {
      this.releaseInsertPermit();
    }
  }

  private onBufferedBatchFailure(threadId: string, error: unknown): void {
    const lane = this.lanes.get(threadId);
    if (!lane) return;
    // Every buffered line is already in the JSONL spool. Re-read it in order;
    // line_sha256 dedupe makes an unknown commit outcome safe to replay.
    lane.replayMode = true;
    lane.live = [];
    lane.liveBytes = 0;
    if (!lane.insertFailing) {
      lane.insertFailing = true;
      this.logger.error(`[AgentTranscriptWriter] Buffered transcript batch failed (${ this.errorName(error) }); rows stay in the spool for replay (${ threadId })`);
    }
    if (this.availability.isConnected()) this.scheduleRetry(lane);
    else this.waitForDatabase(lane);
  }

  private onBufferedBatchDeferred(threadId: string): void {
    const lane = this.lanes.get(threadId);
    if (!lane) return;
    if (this.availability.isConnected()) this.requestInsert(lane);
    else this.waitForDatabase(lane);
  }

  private onBufferedBatchDrained(threadId: string): void {
    const lane = this.lanes.get(threadId);
    if (!lane) return;
    void this.removeSpoolIfSaved(lane)
      .catch(error => this.onBufferedBatchFailure(threadId, error))
      .finally(() => {
        const insertWasRequested = lane.insertRequested;
        lane.insertRequested = false;
        if (lane.replayMode || insertWasRequested) this.requestInsert(lane);
        this.settle(lane);
      });
  }

  /**
   * Deletes the thread's spool once every row in it is saved. Never for a lane
   * whose spool was not inspected: its file may hold rows of an earlier run
   * that the counters do not cover.
   */
  private async removeSpoolIfSaved(lane: AgentTranscriptLane): Promise<void> {
    await lane.runFileOperation(async() => {
      if (!lane.inspected || lane.fileBytes === 0 || lane.confirmedBytes < lane.fileBytes) return;
      await this.spool.remove(lane.threadId);
      lane.fileBytes = 0;
      lane.confirmedBytes = 0;
      lane.needsNewline = false;
      lane.replayMode = false;
      lane.live = [];
      lane.liveBytes = 0;
    });
  }

  private scheduleRetry(lane: AgentTranscriptLane): void {
    if (lane.retryTimer) return;
    lane.retryAttempts += 1;
    const delayMs = Math.min(AgentTranscriptDirectWriter.maxRetryDelayMs, 500 * (2 ** Math.min(lane.retryAttempts, 6)));
    lane.retryTimer = this.timers.setTimeout(() => {
      lane.retryTimer = null;
      // Forced: a disconnected Postgres only reconnects when a query asks for it.
      this.requestInsert(lane, true);
      this.settle(lane);
    }, delayMs);
    (lane.retryTimer as { unref?: () => void }).unref?.();
  }

  /** The lane has rows but Postgres is disconnected: the writer's probe will retry it. */
  private waitForDatabase(lane: AgentTranscriptLane): void {
    this.waitingForDatabase.add(lane);
    this.scheduleDatabaseProbe();
  }

  private scheduleDatabaseProbe(): void {
    if (this.databaseProbeTimer || this.waitingForDatabase.size === 0) return;
    this.databaseProbeAttempts += 1;
    const delayMs = Math.min(AgentTranscriptDirectWriter.maxDatabaseProbeDelayMs, 250 * (2 ** Math.min(this.databaseProbeAttempts, 5)));
    this.databaseProbeTimer = this.timers.setTimeout(() => {
      this.databaseProbeTimer = null;
      this.probeDatabase();
    }, delayMs);
    (this.databaseProbeTimer as { unref?: () => void }).unref?.();
  }

  /**
   * One forced insert for the longest-waiting lane. Its connection attempt
   * makes PostgresClient reconnect, and its availability signal then resumes
   * every lane. If Postgres is still away, that lane joins the queue again and
   * the probe repeats (at most every maxDatabaseProbeDelayMs) until it is back.
   */
  private probeDatabase(): void {
    if (this.availability.isConnected()) {
      // Reconnected without an availability signal (another caller's query).
      this.resumeAll();
      return;
    }
    const lane = this.waitingForDatabase.values().next().value;
    if (lane === undefined) {
      this.databaseProbeAttempts = 0;
      return;
    }
    this.waitingForDatabase.delete(lane);
    if (this.lanes.get(lane.threadId) === lane) {
      if (this.batchAccumulator.hasPending(lane.threadId)) {
        // A buffered batch still needs a real database attempt to trigger the
        // client's reconnect path; requestInsert alone would just defer again.
        void this.batchAccumulator.flushThread(lane.threadId).catch(() => undefined);
      } else {
        this.requestInsert(lane, true);
      }
    }
    this.scheduleDatabaseProbe();
  }

  /**
   * fsyncs the spool about a second after rows land in it, so a power loss or
   * OS crash cannot take rows that were already appended. Skipped when
   * Postgres saved them and the spool was deleted first (the usual case).
   */
  private scheduleSpoolSync(lane: AgentTranscriptLane): void {
    if (lane.syncTimer) return;
    lane.syncTimer = this.timers.setTimeout(() => {
      lane.syncTimer = null;
      void lane.runFileOperation(async() => {
        if (lane.fileBytes === 0 || lane.confirmedBytes >= lane.fileBytes) return;
        await this.spool.sync(lane.threadId);
      }).catch(error => {
        this.logger.warn(`[AgentTranscriptWriter] Could not fsync the transcript spool (${ this.errorName(error) }, ${ lane.threadId })`);
      }).finally(() => this.settle(lane));
    }, AgentTranscriptDirectWriter.spoolSyncDelayMs);
    (lane.syncTimer as { unref?: () => void }).unref?.();
  }

  private scheduleAppendRetry(lane: AgentTranscriptLane): void {
    if (lane.appendRetryTimer) return;
    lane.appendRetryAttempts += 1;
    const delayMs = Math.min(AgentTranscriptDirectWriter.maxRetryDelayMs, 500 * (2 ** Math.min(lane.appendRetryAttempts, 6)));
    lane.appendRetryTimer = this.timers.setTimeout(() => {
      lane.appendRetryTimer = null;
      if (lane.directInsertInFlight) {
        lane.appendRetryAttempts -= 1;
        this.scheduleAppendRetry(lane);
        return;
      }
      this.scheduleAppend(lane);
      this.settle(lane);
    }, delayMs);
    (lane.appendRetryTimer as { unref?: () => void }).unref?.();
  }

  private settle(lane: AgentTranscriptLane): void {
    lane.notifyIfFlushed();
    if (lane.isIdle() && !this.batchAccumulator.hasPending(lane.threadId) && this.lanes.get(lane.threadId) === lane) {
      this.lanes.delete(lane.threadId);
    }
  }

  private async acquireInsertPermit(): Promise<void> {
    if (this.activeInserts < AgentTranscriptDirectWriter.maxConcurrentInserts) {
      this.activeInserts += 1;
      return;
    }
    await new Promise<void>(resolve => this.insertPermitWaiters.push(resolve));
  }

  private releaseInsertPermit(): void {
    const next = this.insertPermitWaiters.shift();
    if (next) next();
    else this.activeInserts -= 1;
  }

  private errorName(error: unknown): string {
    if (error && typeof error === 'object' && 'code' in error && typeof (error as { code: unknown }).code === 'string') {
      return (error as { code: string }).code;
    }
    return error instanceof Error ? error.name : 'UnknownError';
  }
}
