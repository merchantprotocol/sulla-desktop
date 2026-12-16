// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import path from 'node:path';

import { PromptSnapshotDeduplicator, type PromptDedupEvent } from '../PromptSnapshotDeduplicator';
import type { TrainingLogsPreference, TrainingLogsState } from '../TrainingLogsPreference';
import { WalletProvenanceFilter } from '../WalletProvenanceFilter';

import { TrainingLogAppendQueue, type TrainingLogAppendListener } from './TrainingLogAppendQueue';
import { TrainingLogFileName } from './TrainingLogFileName';
import { NodeTrainingLogFileSystem, type TrainingLogFileSystem } from './TrainingLogFileSystem';

/** The parts of the Training logs preference the writer uses. */
export type TrainingLogsPreferenceSource = Pick<TrainingLogsPreference, 'snapshot' | 'onChange' | 'isDefaultDirectory'>;

/** off: switch off · checking: preparing the folder · ready: writing · unavailable: folder missing or not writable. */
export type TrainingLogExportState = 'off' | 'checking' | 'ready' | 'unavailable';

export interface TrainingLogExportStatus {
  state:     TrainingLogExportState;
  directory: string;
  reason?:   string;
}

/** Where state-change messages go. */
export interface TrainingLogWarningSink {
  warn(message: string): void;
  info(message: string): void;
}

/**
 * Writes the conv_<id>.jsonl training export: a write-only copy of each
 * conversation's events for people who turned "Training logs" on. Nothing
 * reads it for history; Postgres holds the transcript.
 *
 * - Off: writes nothing and opens nothing.
 * - On: every event passes through the WalletProvenanceFilter (in
 *   production backed by the transcript's shared, persisted wallet call id
 *   registry, so ids from earlier runs apply from the first event), then the
 *   PromptSnapshotDeduplicator (full prompt once per change), and is appended
 *   to <folder>/conv_<safeId>.jsonl asynchronously, in order per
 *   conversation. write() never blocks, never throws and never waits on disk.
 * - A switch or folder change applies to the next event: new events go to the
 *   new folder or stop. Turning it off drops text not yet written.
 * - Only the built-in default folder is ever created. A chosen folder that is
 *   missing or not writable gets nothing: no fallback folder, no mkdir, and a
 *   dropped event is never retried. Each later event is tried once, so writing
 *   resumes by itself when the folder comes back.
 * - One log line per state change (ready, unavailable, backlog full).
 * - No retention, size cap, rotation or deletion of any kind.
 */
export class TrainingLogExportWriter implements TrainingLogAppendListener {
  private readonly queue: TrainingLogAppendQueue;
  private readonly statusListeners = new Set<(status: TrainingLogExportStatus) => void>();
  private readonly unsubscribe: () => void;
  private preference: TrainingLogsState;
  private currentStatus: TrainingLogExportStatus;
  private preparation: Promise<void> = Promise.resolve();
  private preparationGeneration = 0;
  private backlogged = false;
  private disposed = false;

  constructor(
    private readonly preferenceSource: TrainingLogsPreferenceSource,
    private readonly fileSystem: TrainingLogFileSystem = new NodeTrainingLogFileSystem(),
    private readonly deduplicator: PromptSnapshotDeduplicator = new PromptSnapshotDeduplicator(),
    private readonly walletFilter: WalletProvenanceFilter = new WalletProvenanceFilter(),
    private readonly fileName: TrainingLogFileName = new TrainingLogFileName(),
    private readonly messages: TrainingLogWarningSink = globalThis.console,
    maxPendingChars: number = TrainingLogAppendQueue.defaultMaxPendingChars,
  ) {
    this.queue = new TrainingLogAppendQueue(fileSystem, this, maxPendingChars);
    this.preference = { ...preferenceSource.snapshot() };
    this.currentStatus = { state: 'off', directory: this.preference.directory };
    this.unsubscribe = preferenceSource.onChange(next => this.applyPreference(next));
    if (this.preference.enabled) this.prepareFolder();
  }

  /** Queue one conversation event for the export. Returns true when it was accepted. */
  write(conversationId: string, event: PromptDedupEvent): boolean {
    try {
      if (!this.preference.enabled || this.disposed) {
        // Keep wallet tool-call ids known so a result logged after the
        // switch turns on is still recognized as wallet data.
        if (event.type === 'tool_call') this.walletFilter.filter(conversationId, event);
        return false;
      }
      const filePath = this.fileName.filePath(this.preference.directory, conversationId);
      if (!filePath) {
        this.setStatus({ state: 'unavailable', directory: this.preference.directory, reason: 'not an absolute folder path' });
        return false;
      }

      const filtered = this.walletFilter.filter(conversationId, event);
      if (filtered.skip) return false;
      const { records } = this.deduplicator.encode(conversationId, filtered.event as PromptDedupEvent);
      // Serialize now: callers keep mutating the message arrays they logged.
      const text = records.map(record => JSON.stringify(record)).join('\n') + '\n';

      if (this.queue.enqueue(conversationId, filePath, text)) {
        this.setBacklogged(false);
        return true;
      }
      // The dropped text may hold a prompt snapshot; start this conversation over.
      this.deduplicator.forget(conversationId);
      this.setBacklogged(true);
      return false;
    } catch (error) {
      this.deduplicator.forget(conversationId);
      this.report(() => this.messages.warn(`[TrainingLogs] Skipped an event that could not be encoded: ${ this.describe(error) }`));
      return false;
    }
  }

  /** Drop the prompt state for a conversation that ended. */
  forgetConversation(conversationId: string): void {
    this.deduplicator.forget(conversationId);
  }

  status(): TrainingLogExportStatus {
    return { ...this.currentStatus };
  }

  /** Hears every status change. Returns an unsubscribe function. */
  onStatusChange(listener: (status: TrainingLogExportStatus) => void): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  /** Stop listening to the preference and drop text not yet written. */
  dispose(): void {
    this.disposed = true;
    this.preparationGeneration += 1;
    this.unsubscribe();
    this.queue.discardAll();
    this.deduplicator.clear();
    this.statusListeners.clear();
  }

  // ── TrainingLogAppendListener ──

  beforeAppend(): Promise<void> {
    return this.preparation;
  }

  appended(_conversationId: string, filePath: string): void {
    if (this.isCurrentFolder(filePath) && this.currentStatus.state !== 'ready') {
      this.setStatus({ state: 'ready', directory: this.preference.directory });
    }
  }

  failed(conversationId: string, filePath: string, error: unknown): void {
    // Text after the failure was dropped too, so the next request must carry a full prompt.
    this.deduplicator.forget(conversationId);
    if (!this.isCurrentFolder(filePath) || this.currentStatus.state !== 'ready') return;
    if (this.preferenceSource.isDefaultDirectory(this.preference.directory)) {
      // The default folder is ours to recreate: one attempt per failure after a success.
      this.prepareFolder();
      return;
    }
    this.setStatus({ state: 'unavailable', directory: this.preference.directory, reason: this.describe(error) });
  }

  // ── Internals ──

  private applyPreference(next: TrainingLogsState): void {
    try {
      const previous = this.preference;

      this.preference = { enabled: next.enabled, directory: next.directory };
      if (this.disposed) return;
      if (!next.enabled) {
        this.preparationGeneration += 1;
        this.queue.discardAll();
        this.deduplicator.clear();
        this.setStatus({ state: 'off', directory: next.directory });
        return;
      }
      if (!previous.enabled || previous.directory !== next.directory) {
        // New events start a fresh file (or a fresh section of one), so every prompt is written in full again.
        this.deduplicator.clear();
        this.prepareFolder();
      }
    } catch (error) {
      this.report(() => this.messages.warn(`[TrainingLogs] Could not apply the preference change: ${ this.describe(error) }`));
    }
  }

  /** Create the default folder if needed, then check the folder is writable. Never rejects. */
  private prepareFolder(): void {
    const generation = ++this.preparationGeneration;
    const directory = this.preference.directory;
    const isDefault = this.preferenceSource.isDefaultDirectory(directory);

    this.setStatus({ state: 'checking', directory });
    this.preparation = (async() => {
      try {
        if (isDefault) await this.fileSystem.createDirectory(directory);
        await this.fileSystem.checkWritableDirectory(directory);
        this.settlePreparation(generation, directory, null);
      } catch (error) {
        this.settlePreparation(generation, directory, error);
      }
    })();
  }

  private settlePreparation(generation: number, directory: string, error: unknown): void {
    if (generation !== this.preparationGeneration || !this.preference.enabled || this.preference.directory !== directory) return;
    this.setStatus(error === null
      ? { state: 'ready', directory }
      : { state: 'unavailable', directory, reason: this.describe(error) });
  }

  private isCurrentFolder(filePath: string): boolean {
    return this.preference.enabled && path.resolve(path.dirname(filePath)) === path.resolve(this.preference.directory.trim());
  }

  private setStatus(next: TrainingLogExportStatus): void {
    const current = this.currentStatus;
    if (current.state === next.state && current.directory === next.directory) return;
    this.currentStatus = next;
    this.report(() => {
      if (next.state === 'unavailable') {
        this.messages.warn(`[TrainingLogs] Not writing training logs: ${ next.directory } is missing or not writable (${ next.reason ?? 'unknown' }).`);
      } else if (next.state === 'ready') {
        this.messages.info(`[TrainingLogs] Writing training logs to ${ next.directory }.`);
      } else if (next.state === 'off' && current.state !== 'off') {
        this.messages.info('[TrainingLogs] Training logs turned off.');
      }
    });
    for (const listener of [...this.statusListeners]) this.report(() => listener({ ...next }));
  }

  private setBacklogged(backlogged: boolean): void {
    if (this.backlogged === backlogged) return;
    this.backlogged = backlogged;
    this.report(() => backlogged
      ? this.messages.warn('[TrainingLogs] The disk is behind; skipping training-log events until it catches up.')
      : this.messages.info('[TrainingLogs] Training-log writing caught up.'));
  }

  private describe(error: unknown): string {
    const code = (error as { code?: unknown } | null)?.code;
    const message = error instanceof Error ? error.message : String(error);
    return typeof code === 'string' && !message.startsWith(code) ? `${ code }: ${ message }` : message;
  }

  private report(callback: () => void): void {
    try { callback() } catch { /* logging must never reach agents */ }
  }
}
