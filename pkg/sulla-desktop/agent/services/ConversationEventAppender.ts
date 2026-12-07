// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { appendFileSync } from 'node:fs';
import { appendFile } from 'node:fs/promises';

export interface ConversationEventAppender {
  append(filePath: string, contents: string): void;
  /** Diagnostic-only path; unlike normal conversation logging, this never blocks its caller. */
  appendDiagnostic?(filePath: string, contents: string): Promise<void>;
}

export class FileConversationEventAppender implements ConversationEventAppender {
  append(filePath: string, contents: string): void { appendFileSync(filePath, contents, 'utf-8') }
  async appendDiagnostic(filePath: string, contents: string): Promise<void> {
    await appendFile(filePath, contents, 'utf-8');
  }
}

export interface DiagnosticAppend {
  filePath: string;
  contents: string;
}

/** Bounded, FIFO persistence for payload-free diagnostic rows. */
export class OrderedDiagnosticAppendQueue {
  static readonly maxPendingEvents = 256;

  private readonly batches: Array<readonly DiagnosticAppend[]> = [];
  private pendingEvents = 0;
  private scheduled = false;
  private draining = false;

  constructor(
    private readonly appender: ConversationEventAppender,
    private readonly ensureDirectory: () => Promise<void>,
    private readonly onError: (error: unknown) => void,
    private readonly capacity = OrderedDiagnosticAppendQueue.maxPendingEvents,
  ) {}

  enqueue(batch: readonly DiagnosticAppend[]): boolean {
    if (batch.length === 0 || this.pendingEvents >= this.capacity) return false;
    const snapshot = Object.freeze(batch.map(write => Object.freeze({ ...write })));
    this.batches.push(snapshot);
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
        try {
          await this.ensureDirectory();
        } catch (error) {
          this.reportError(error);
          this.pendingEvents -= 1;
          continue;
        }
        for (const write of batch) {
          try {
            if (this.appender.appendDiagnostic) await this.appender.appendDiagnostic(write.filePath, write.contents);
            else this.appender.append(write.filePath, write.contents);
          } catch (error) {
            this.reportError(error);
          }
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
