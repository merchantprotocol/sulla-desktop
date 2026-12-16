// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { AgentTranscriptMessageInput, AgentTranscriptRepositoryPort } from '../database/models/AgentTranscriptRepository';
import type { TranscriptJobTaskLookup, TranscriptLogger } from './AgentTranscriptJobTaskLookup';
import { AgentTranscriptLane } from './AgentTranscriptLane';
import { AgentTranscriptSpoolLineDecoder, type AgentTranscriptRecordEncoder, type AgentTranscriptSpoolLine } from './AgentTranscriptRecordEncoder';
import type { AgentTranscriptSpoolPort } from './AgentTranscriptSpool';
import { AgentTranscriptSpoolReplayer } from './AgentTranscriptSpoolReplayer';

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
 * 1. `accept()` (synchronous, on the agent's call): wallet seal (with every
 *    wallet call id from earlier runs already loaded), media
 *    omission, prompt-once dedup, serialize, hash. Nothing else; the agent
 *    never waits on disk or Postgres.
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
 * synchronously. A force-quit can lose only rows still in memory (the current
 * tick, before their append starts).
 */
export class AgentTranscriptDirectWriter {
  /** Rows waiting for their first append, across all threads. Beyond this, rows are refused (and logged). */
  static readonly maxPendingBytes = 64 * 1024 * 1024;
  /** Unconfirmed rows kept in memory per thread; beyond this the thread reads its tail back from the spool. */
  static readonly maxLiveBytesPerThread = 2 * 1024 * 1024;
  static readonly maxRowsPerInsert = 200;
  static readonly maxBytesPerInsert = 4 * 1024 * 1024;
  static readonly maxConcurrentInserts = 4;
  private static readonly maxRetryDelayMs = 30_000;

  private readonly lanes = new Map<string, AgentTranscriptLane>();
  /**
   * Threads whose Postgres-saved wallet call ids were merged in this run. The
   * seal does not depend on this: its shared registry already holds the ids
   * saved locally by earlier runs before the first event is encoded. This
   * adds ids that exist only in Postgres (saved by the legacy importer, or
   * before the local registry existed).
   */
  private readonly walletRestored = new RecentThreadSet(5000);
  /** Threads whose earlier rows were already linked to their agent_job_tasks row in this run. */
  private readonly jobTaskLinked = new RecentThreadSet(5000);
  private readonly insertPermitWaiters: Array<() => void> = [];
  private activeInserts = 0;
  private pendingBytes = 0;
  private refusing = false;
  private removeAvailabilityListener: (() => void) | null = null;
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
  ) {}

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
    void this.recoverLeftoverSpools();
  }

  /**
   * Accepts one event for the thread's transcript. Returns true when the
   * event is handled: queued for Postgres, or fully excluded as wallet data.
   * Never throws and never waits.
   */
  accept(threadId: string, event: Record<string, unknown>): boolean {
    try {
      const encoded = this.encoder.encode(threadId, event);
      const lane = this.lane(threadId);
      lane.skippedWallet += encoded.excluded;
      if (encoded.lines.length === 0) return true;

      const bytes = encoded.lines.reduce((sum, line) => sum + line.bytes, 0);
      if (this.pendingBytes + bytes > AgentTranscriptDirectWriter.maxPendingBytes) {
        // Only reachable when the disk refuses appends and Postgres is down too.
        // The next prompt must be stored in full, since this one is lost.
        this.encoder.forget(threadId);
        if (!this.refusing) {
          this.refusing = true;
          this.logger.error(`[AgentTranscriptWriter] Spool and Postgres both unavailable and ${ AgentTranscriptDirectWriter.maxPendingBytes } bytes are waiting; refusing transcript rows until they drain (${ threadId })`);
        }
        return false;
      }
      lane.pending.push(...encoded.lines);
      lane.pendingBytes += bytes;
      this.pendingBytes += bytes;
      // While the spool refuses appends, rows go straight to Postgres and the
      // append is retried on its own timer.
      if (lane.appendBlocked) this.requestInsert(lane);
      else this.scheduleAppend(lane);
      return true;
    } catch (error) {
      this.encoder.forget(threadId);
      this.logger.error(`[AgentTranscriptWriter] Could not encode a transcript event (${ this.errorName(error) }, ${ threadId })`);
      return false;
    }
  }

  /**
   * Waits until everything logged for the thread is saved in Postgres and its
   * spool is gone. Returns false on timeout; the spool then stays on disk and
   * is replayed later, so nothing is lost either way.
   */
  async flushThread(threadId: string, timeoutMs = 2000): Promise<boolean> {
    const lane = this.lanes.get(threadId);
    if (!lane) return true;
    this.scheduleAppend(lane);
    this.requestInsert(lane);
    let timer: ReturnType<typeof setTimeout> | null = null;
    const flushed = await Promise.race([
      lane.waitUntilFlushed().then(() => true),
      new Promise<boolean>(resolve => { timer = this.timers.setTimeout(() => resolve(false), timeoutMs) }),
    ]);
    if (timer) this.timers.clearTimeout(timer);
    return flushed;
  }

  /** The thread's next llm_call request is stored with a full prompt snapshot. */
  forgetPromptState(threadId: string): void {
    this.encoder.forget(threadId);
  }

  dispose(): void {
    this.removeAvailabilityListener?.();
    this.removeAvailabilityListener = null;
    for (const lane of this.lanes.values()) {
      if (lane.retryTimer) this.timers.clearTimeout(lane.retryTimer);
      if (lane.appendRetryTimer) this.timers.clearTimeout(lane.appendRetryTimer);
      lane.retryTimer = null;
      lane.appendRetryTimer = null;
    }
  }

  /**
   * Process-exit path: appends rows that are not yet on disk, synchronously,
   * so a normal quit loses nothing. Rows of an append that was still running
   * are written again after a line break; a duplicate is a no-op on replay
   * and a torn half-line is skipped.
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
    for (const lane of this.lanes.values()) {
      if (lane.retryTimer) {
        this.timers.clearTimeout(lane.retryTimer);
        lane.retryTimer = null;
      }
      if (lane.appendBlocked) this.scheduleAppend(lane);
      this.requestInsert(lane);
    }
  }

  private lane(threadId: string): AgentTranscriptLane {
    let lane = this.lanes.get(threadId);
    if (!lane) {
      lane = new AgentTranscriptLane(threadId);
      this.lanes.set(threadId, lane);
    }
    return lane;
  }

  /** Learns whether an earlier run left rows for this thread; they go first. */
  private open(lane: AgentTranscriptLane): Promise<void> {
    lane.opened ??= lane.runFileOperation(async() => {
      try {
        const state = await this.spool.inspect(lane.threadId);
        if (state.size > 0) {
          lane.fileBytes = state.size;
          lane.confirmedBytes = 0;
          lane.replayMode = true;
          lane.needsNewline = !state.endsWithNewline;
        }
      } catch (error) {
        this.logger.error(`[AgentTranscriptWriter] Could not inspect the transcript spool (${ this.errorName(error) }, ${ lane.threadId })`);
      }
    });
    return lane.opened;
  }

  private scheduleAppend(lane: AgentTranscriptLane): void {
    if (lane.appending || lane.pending.length === 0 || lane.directInsertInFlight) return;
    lane.appending = true;
    queueMicrotask(() => { void this.appendPending(lane) });
  }

  private async appendPending(lane: AgentTranscriptLane): Promise<void> {
    try {
      await this.open(lane);
      while (lane.pending.length > 0) {
        if (!await this.appendBatch(lane)) return;
        this.requestInsert(lane);
      }
    } finally {
      lane.appending = false;
      if (lane.pending.length > 0 && !lane.appendBlocked) this.scheduleAppend(lane);
      this.settle(lane);
    }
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
        await this.spool.append(lane.threadId, prefix + batch.map(line => line.line).join(''));
        // Counters change inside the file operation, so a delete queued
        // behind this append always sees the bytes it added.
        lane.needsNewline = false;
        lane.fileBytes += batchBytes + prefix.length;
        lane.inFlight = [];
        if (!lane.replayMode) {
          lane.live.push(...batch);
          lane.liveBytes += batchBytes;
          if (lane.liveBytes > AgentTranscriptDirectWriter.maxLiveBytesPerThread) this.switchToReplay(lane);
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

  private requestInsert(lane: AgentTranscriptLane): void {
    if (lane.inserting) {
      lane.insertRequested = true;
      return;
    }
    if (!this.availability.isConnected() || lane.retryTimer) return;
    // An unopened lane may have a spool from an earlier run; an opened one
    // needs work only while its spool exists or blocked rows wait.
    if (lane.opened !== null && lane.fileBytes === 0 && !lane.hasUnsavedRows()) return;
    lane.inserting = true;
    lane.insertRequested = false;
    void this.insertSaved(lane);
  }

  private async insertSaved(lane: AgentTranscriptLane): Promise<void> {
    await this.acquireInsertPermit();
    try {
      await this.open(lane);
      if (!this.walletRestored.has(lane.threadId)) {
        this.encoder.restoreWalletCallIds(lane.threadId, await this.store.getWalletCallIds(lane.threadId));
        this.walletRestored.add(lane.threadId);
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
      this.scheduleRetry(lane);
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

  /** Deletes the thread's spool once every row in it is saved. */
  private async removeSpoolIfSaved(lane: AgentTranscriptLane): Promise<void> {
    await lane.runFileOperation(async() => {
      if (lane.fileBytes === 0 || lane.confirmedBytes < lane.fileBytes) return;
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
      this.requestInsert(lane);
      this.settle(lane);
    }, delayMs);
    (lane.retryTimer as { unref?: () => void }).unref?.();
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
    if (lane.isIdle() && this.lanes.get(lane.threadId) === lane) this.lanes.delete(lane.threadId);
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
