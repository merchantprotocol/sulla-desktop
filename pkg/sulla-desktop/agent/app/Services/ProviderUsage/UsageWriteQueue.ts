// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { Service } from '@sulla/foundation';

export type UsageWriteQueueDrainEnqueue = (key: string, operation: () => Promise<void>) => Promise<void>;
export type UsageWriteQueueDrainHandler = (key: string | undefined, enqueue: UsageWriteQueueDrainEnqueue) => Promise<void>;

export class UsageWriteQueue extends Service {
  private readonly queues = new Map<string, Promise<void>>();
  private readonly drainHandlers = new Set<UsageWriteQueueDrainHandler>();
  private accepting = false;
  private disposed = false;

  start(): void {
    if (this.disposed) throw new Error('UsageWriteQueue is disposed');
    this.accepting = true;
  }

  get isAccepting(): boolean {
    return this.accepting && !this.disposed;
  }

  /** Register a buffered writer that must submit pending data before drains and shutdown. */
  registerDrainHandler(handler: UsageWriteQueueDrainHandler): () => void {
    if (this.disposed) throw new Error('UsageWriteQueue is disposed');
    this.drainHandlers.add(handler);
    return () => this.drainHandlers.delete(handler);
  }

  enqueue(key: string, operation: () => Promise<void>): Promise<void> {
    if (!this.accepting || this.disposed) return Promise.reject(new Error('UsageWriteQueue is not running'));
    return this.enqueueTracked(key, operation);
  }

  private enqueueTracked(key: string, operation: () => Promise<void>): Promise<void> {
    const queued = (this.queues.get(key) ?? Promise.resolve()).catch(() => undefined).then(operation);
    let tracked: Promise<void>;
    tracked = queued.finally(() => {
      if (this.queues.get(key) === tracked) this.queues.delete(key);
    });
    this.queues.set(key, tracked);
    return tracked;
  }

  async drain(key?: string): Promise<void> {
    let handlerError: unknown;
    let didHandlerFail = false;
    const enqueueDuringDrain: UsageWriteQueueDrainEnqueue = (queueKey, operation) =>
      this.enqueueTracked(queueKey, operation);
    for (const handler of this.drainHandlers) {
      try {
        await handler(key, enqueueDuringDrain);
      } catch (error) {
        if (!didHandlerFail) handlerError = error;
        didHandlerFail = true;
      }
    }
    if (key !== undefined) {
      const pending = this.queues.get(key);
      if (pending) await Promise.allSettled([pending]);
    } else {
      await Promise.allSettled([...this.queues.values()]);
    }
    if (didHandlerFail) throw handlerError;
  }

  async stop(): Promise<void> {
    this.accepting = false;
    await this.drain();
  }
  async dispose(): Promise<void> {
    if (this.disposed) return;
    await this.stop();
    this.disposed = true;
    this.queues.clear();
    this.drainHandlers.clear();
  }

  get pending(): number {
    return this.queues.size;
  }
}
