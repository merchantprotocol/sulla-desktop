// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { TrainingLogFileSystem } from './TrainingLogFileSystem';

/** Results the queue reports back to its owner. Listener errors are swallowed. */
export interface TrainingLogAppendListener {
  /** Resolves (never rejects) once the target folder is prepared; awaited before each append. */
  beforeAppend(): Promise<void>;
  appended(conversationId: string, filePath: string): void;
  /** An append failed; that conversation's remaining queued text was dropped with it. */
  failed(conversationId: string, filePath: string, error: unknown): void;
}

interface PendingAppend {
  filePath: string;
  text:     string;
}

interface ConversationAppends {
  items:    PendingAppend[];
  draining: boolean;
}

/**
 * Ordered, asynchronous, memory-bounded appends for training-log files.
 *
 * Each conversation's text is appended in the order it was queued, while
 * different conversations write independently. Callers never wait on disk:
 * enqueue returns at once and refuses text when the queued total would exceed
 * maxPendingChars (one item is always accepted into an empty queue). After a
 * failed append, the rest of that conversation's queued text is dropped,
 * because it may refer to prompt records that never reached the file.
 */
export class TrainingLogAppendQueue {
  static readonly defaultMaxPendingChars = 32 * 1024 * 1024;

  private readonly conversations = new Map<string, ConversationAppends>();
  private pendingChars = 0;

  constructor(
    private readonly fileSystem: TrainingLogFileSystem,
    private readonly listener: TrainingLogAppendListener,
    private readonly maxPendingChars = TrainingLogAppendQueue.defaultMaxPendingChars,
  ) {}

  enqueue(conversationId: string, filePath: string, text: string): boolean {
    if (this.pendingChars > 0 && this.pendingChars + text.length > this.maxPendingChars) return false;

    let appends = this.conversations.get(conversationId);
    if (!appends) {
      appends = { items: [], draining: false };
      this.conversations.set(conversationId, appends);
    }
    appends.items.push({ filePath, text });
    this.pendingChars += text.length;
    if (!appends.draining) {
      appends.draining = true;
      void this.drain(conversationId, appends);
    }
    return true;
  }

  /** Drop every queued append that has not started writing. */
  discardAll(): void {
    for (const appends of this.conversations.values()) this.dropItems(appends);
  }

  get pendingCharacterCount(): number {
    return this.pendingChars;
  }

  private async drain(conversationId: string, appends: ConversationAppends): Promise<void> {
    // Let the caller's synchronous logging finish first; consecutive events
    // for the same file are then written in a single append.
    await Promise.resolve();
    try {
      while (appends.items.length > 0) {
        try { await this.listener.beforeAppend() } catch { /* preparation reports its own outcome */ }
        if (appends.items.length === 0) break;
        const batch = this.takeBatch(appends);

        try {
          await this.fileSystem.append(batch.filePath, batch.text);
          this.notify(() => this.listener.appended(conversationId, batch.filePath));
        } catch (error) {
          this.dropItems(appends);
          this.notify(() => this.listener.failed(conversationId, batch.filePath, error));
        } finally {
          this.pendingChars -= batch.text.length;
        }
      }
    } finally {
      appends.draining = false;
      if (appends.items.length === 0 && this.conversations.get(conversationId) === appends) {
        this.conversations.delete(conversationId);
      } else if (appends.items.length > 0) {
        appends.draining = true;
        void this.drain(conversationId, appends);
      }
    }
  }

  /** Remove the leading run of queued items that share one file. */
  private takeBatch(appends: ConversationAppends): PendingAppend {
    const filePath = appends.items[0].filePath;
    let count = 0;

    while (count < appends.items.length && appends.items[count].filePath === filePath) count += 1;
    const taken = appends.items.splice(0, count);

    return { filePath, text: taken.map(item => item.text).join('') };
  }

  private dropItems(appends: ConversationAppends): void {
    for (const item of appends.items) this.pendingChars -= item.text.length;
    appends.items.length = 0;
  }

  private notify(callback: () => void): void {
    try { callback() } catch { /* listener errors must never reach agents */ }
  }
}
