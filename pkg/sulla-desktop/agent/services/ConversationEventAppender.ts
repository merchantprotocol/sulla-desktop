// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs, { appendFileSync } from 'node:fs';
import path from 'node:path';
import { DiagnosticLogFileWriter, CONVERSATION_DIAGNOSTIC_LOG_NAMES } from '@pkg/utils/DiagnosticLogFileWriter';
import { resolveSullaLogsDir } from '../utils/sullaPaths';
import { ConversationDiagnosticLogPath } from './ConversationDiagnosticLogPath';

export interface ConversationEventAppender {
  append(filePath: string, contents: string): void;
  /** Release the per-conversation writer after its terminal diagnostic event. */
  closeDiagnostic?(filePath: string): void | Promise<void>;
  /** Diagnostic-only path; unlike normal conversation logging, this never blocks its caller. */
  appendDiagnostic?(filePath: string, contents: string): Promise<void>;
}

export class FileConversationEventAppender implements ConversationEventAppender {
  private readonly diagnosticWriters = new Map<string, DiagnosticLogFileWriter>();

  constructor(
    private readonly logsDir: string = resolveSullaLogsDir(),
    private readonly writerFactory: (filePath: string) => DiagnosticLogFileWriter = filePath => new DiagnosticLogFileWriter(filePath),
  ) {}

  append(filePath: string, contents: string): void {
    const resolved = path.resolve(filePath);
    if (this.isConversationDiagnosticPath(resolved)) {
      let writer = this.diagnosticWriters.get(resolved);
      if (!writer) {
        writer = this.writerFactory(resolved);
        this.diagnosticWriters.set(resolved, writer);
      }
      writer.append(contents);
      return;
    }
    // JSONL transcript/replay and index files retain their append-only path.
    appendFileSync(filePath, contents, 'utf-8');
  }

  closeDiagnostic(filePath: string): Promise<void> {
    const resolved = path.resolve(filePath);
    const writer = this.diagnosticWriters.get(resolved);
    if (!writer) return Promise.resolve();
    this.diagnosticWriters.delete(resolved);
    return writer.closeSegmentAsync();
  }

  /** Diagnostic-only appends use promise-based filesystem operations end-to-end. */
  async appendDiagnostic(filePath: string, contents: string): Promise<void> {
    const resolved = path.resolve(filePath);
    if (this.isConversationDiagnosticPath(resolved)) {
      let writer = this.diagnosticWriters.get(resolved);
      if (!writer) {
        writer = this.writerFactory(resolved);
        this.diagnosticWriters.set(resolved, writer);
      }
      await writer.appendAsync(contents);
      return;
    }
    await fs.promises.appendFile(resolved, contents, 'utf-8');
  }

  private isConversationDiagnosticPath(filePath: string): boolean {
    if (path.dirname(filePath) !== path.resolve(this.logsDir)) return false;
    const basename = path.basename(filePath);
    return CONVERSATION_DIAGNOSTIC_LOG_NAMES.includes(basename as (typeof CONVERSATION_DIAGNOSTIC_LOG_NAMES)[number])
      || ConversationDiagnosticLogPath.isDiagnosticFilename(basename);
  }
}

export interface DiagnosticAppend {
  filePath: string;
  contents: string;
  /** Invoked once this specific record is durable, even if a later diagnostic write fails. */
  afterPersist?: () => void;
}

/** Bounded, FIFO persistence for payload-free diagnostic rows. */
export class OrderedDiagnosticAppendQueue {
  static readonly maxPendingEvents = 256;

  private readonly batches: Array<{ writes: readonly DiagnosticAppend[]; afterPersist?: () => void }> = [];
  private pendingEvents = 0;
  private scheduled = false;
  private draining = false;

  constructor(
    private readonly appender: ConversationEventAppender,
    private readonly ensureDirectory: () => Promise<void>,
    private readonly onError: (error: unknown) => void,
    private readonly capacity = OrderedDiagnosticAppendQueue.maxPendingEvents,
  ) {}

  enqueue(batch: readonly DiagnosticAppend[], afterPersist?: () => void): boolean {
    if (batch.length === 0 || this.pendingEvents >= this.capacity) return false;
    const snapshot = Object.freeze(batch.map(write => Object.freeze({ ...write })));
    this.batches.push({ writes: snapshot, afterPersist });
    this.pendingEvents += 1;
    this.scheduleDrain();
    return true;
  }

  private scheduleDrain(): void {
    if (this.scheduled || this.draining) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      void this.drain();
    });
  }

  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.batches.length > 0) {
        const batch = this.batches.shift()!;
        let persisted = true;
        try {
          await this.ensureDirectory();
        } catch (error) {
          this.reportError(error);
          this.pendingEvents -= 1;
          continue;
        }
        for (const write of batch.writes) {
          let writePersisted = false;
          try {
            if (this.appender.appendDiagnostic) await this.appender.appendDiagnostic(write.filePath, write.contents);
            else this.appender.append(write.filePath, write.contents);
            writePersisted = true;
          } catch (error) {
            persisted = false;
            this.reportError(error);
          }
          if (writePersisted && write.afterPersist) {
            try { write.afterPersist() } catch { /* one record's callback must not affect later writes */ }
          }
        }
        if (persisted && batch.afterPersist) {
          try { batch.afterPersist() } catch { /* transcript wake-ups must not affect diagnostic logging */ }
        }
        this.pendingEvents -= 1;
      }
    } finally {
      this.draining = false;
      if (this.batches.length > 0) this.scheduleDrain();
    }
  }

  private reportError(error: unknown): void {
    try { this.onError(error) } catch { /* diagnostics must not surface writer failures */ }
  }
}

