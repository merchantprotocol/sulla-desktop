// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { AgentTranscriptSpoolLine } from './AgentTranscriptRecordEncoder';

/**
 * The write state of one thread's transcript. Rows move strictly forward:
 *
 *   pending  → (async append) → spool file → (FIFO insert) → Postgres
 *
 * `fileBytes` counts what is in the thread's spool file and `confirmedBytes`
 * the prefix of it Postgres has saved. In live mode `live` mirrors the
 * unconfirmed tail of the file in memory, so inserts don't re-read disk. In
 * replay mode (a file left by an earlier run, a failed append, or more
 * unconfirmed rows than fit in memory) the tail is read back from the file.
 *
 * Every spool file operation runs through `runFileOperation`, and the
 * counters are updated inside those operations, so deleting the file can
 * never race an append.
 */
export class AgentTranscriptLane {
  /** Encoded rows not yet appended to the spool. */
  pending: AgentTranscriptSpoolLine[] = [];
  pendingBytes = 0;
  /** Rows handed to the current append, not yet known to be on disk. */
  inFlight: AgentTranscriptSpoolLine[] = [];
  /** Appended, unconfirmed rows, in file order (live mode only). */
  live: AgentTranscriptSpoolLine[] = [];
  liveBytes = 0;
  fileBytes = 0;
  confirmedBytes = 0;
  replayMode = false;
  /** A crash or failed append left a partial last line; the next append starts a new line. */
  needsNewline = false;
  /** The last append failed; appends retry on a timer and rows may go straight to Postgres. */
  appendBlocked = false;
  appending = false;
  /** Pending rows are being saved straight to Postgres (spool refused appends); appends wait. */
  directInsertInFlight = false;
  inserting = false;
  insertRequested = false;
  /** Postgres writes for this thread are failing; logged once per episode. */
  insertFailing = false;
  skippedWallet = 0;
  retryAttempts = 0;
  /** Next Postgres insert attempt after a failure or the disk-critical pause. */
  retryTimer: ReturnType<typeof setTimeout> | null = null;
  appendRetryAttempts = 0;
  /** Next spool append attempt after the disk refused one. */
  appendRetryTimer: ReturnType<typeof setTimeout> | null = null;
  /** The spool inspection that is running or succeeded; null until then and after a failed one. */
  opened: Promise<void> | null = null;
  /** The spool was inspected successfully, so the counters cover everything in it. */
  inspected = false;
  /** Inspecting the spool is failing; logged once per episode. */
  openFailing = false;
  /** Next fsync of the spool's unconfirmed rows. */
  syncTimer: ReturnType<typeof setTimeout> | null = null;

  private fileQueue: Promise<void> = Promise.resolve();
  private readonly flushWaiters: Array<() => void> = [];

  constructor(readonly threadId: string) {}

  /** Runs one spool file operation after every earlier one for this thread. */
  runFileOperation<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.fileQueue.then(operation);
    this.fileQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  /** True when every row logged so far is saved in Postgres and no spool file remains. */
  isFlushed(): boolean {
    return this.pending.length === 0 && this.inFlight.length === 0 && !this.appending && this.fileBytes === 0;
  }

  /** True when the lane holds nothing at all and can be dropped. */
  isIdle(): boolean {
    return this.isFlushed() && !this.inserting && this.retryTimer === null && this.appendRetryTimer === null && this.syncTimer === null;
  }

  /** True when something durable or blocked is waiting for Postgres. */
  hasUnsavedRows(): boolean {
    return this.confirmedBytes < this.fileBytes || (this.appendBlocked && this.pending.length > 0);
  }

  waitUntilFlushed(): Promise<void> {
    if (this.isFlushed()) return Promise.resolve();
    return new Promise(resolve => this.flushWaiters.push(resolve));
  }

  notifyIfFlushed(): void {
    if (!this.isFlushed()) return;
    for (const resolve of this.flushWaiters.splice(0)) resolve();
  }
}
