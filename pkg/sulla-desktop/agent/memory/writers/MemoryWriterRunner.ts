// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { MemoryDomainCatalog } from '../writerInbox/MemoryDomainCatalog';
import type { MemoryDomain } from '../writerInbox/MemoryDomainCatalog';
import type { MemoryWriterInboxService } from '../writerInbox/MemoryWriterInboxService';
import type { DomainMemoryWriter, DomainMemoryWriterStats } from './DomainMemoryWriter';
import type { MemoryWriterRunnerLifecycle, WriterLogger, WriterTimerPort } from './DomainWriterContracts';

/** Builds the one writer of a domain. bootEpoch is shared by all eight writers of one app start. */
export type DomainMemoryWriterFactory = (domain: MemoryDomain, bootEpoch: number) => DomainMemoryWriter;

/**
 * Supervises the eight singleton domain memory writers of the app process:
 * exactly one per MemoryDomainCatalog domain, created once on start, never
 * per conversation or per agent, never more than eight.
 */
export class MemoryWriterRunner implements MemoryWriterRunnerLifecycle {
  static readonly MAX_WRITERS = 8;
  static readonly DEFAULT_STOP_TIMEOUT_MS = 5_000;

  private readonly writers = new Map<MemoryDomain, DomainMemoryWriter>();
  private startPromise: Promise<void> | null = null;

  constructor(
    private readonly inbox: MemoryWriterInboxService,
    private readonly createWriter: DomainMemoryWriterFactory,
    private readonly logger: WriterLogger = console,
    private readonly now: () => number = Date.now,
    private readonly timers: WriterTimerPort = MemoryWriterRunner.defaultTimers(),
  ) {}

  /** Idempotent: creates the eight writers once, subscribes them, starts the inbox, then wakes each writer. */
  start(): Promise<void> {
    this.startPromise ??= this.runStart().catch((error) => {
      this.startPromise = null;
      throw error;
    });

    return this.startPromise;
  }

  /** Immediately wake all eight singleton writers (e.g. when the shared definition is re-enabled). */
  wakeAll(): void {
    for (const writer of this.writers.values()) writer.wake();
  }

  /** Abort any in-flight model turns without unsubscribing (used when disabled mid-batch). */
  abortActiveTurns(): void {
    for (const writer of this.writers.values()) writer.abortActiveTurn();
  }

  /**
   * Signal all writers to stop, await `idle()` under a bounded deadline so
   * shutdown never hangs app quit, then stop the inbox sweep.
   */
  async stop(timeoutMs = MemoryWriterRunner.DEFAULT_STOP_TIMEOUT_MS): Promise<void> {
    const activeWriters = [...this.writers.values()];
    for (const writer of activeWriters) writer.stop();

    const effectiveTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : MemoryWriterRunner.DEFAULT_STOP_TIMEOUT_MS;

    if (activeWriters.length > 0) {
      const drainPromise = Promise.all(activeWriters.map(writer => writer.idle()))
        .then(() => undefined)
        .catch(() => undefined);
      let timedOut = false;
      let timerHandle: unknown = null;
      try {
        await Promise.race([
          drainPromise,
          new Promise<void>(resolve => {
            timerHandle = this.timers.set(() => {
              timedOut = true;
              resolve();
            }, effectiveTimeoutMs);
          }),
        ]);
      } finally {
        if (timerHandle !== null) this.timers.clear(timerHandle);
      }
      if (timedOut) {
        this.logger.warn(`[MemoryWriter] ${ JSON.stringify({
          event:     'runner_stop_timed_out',
          timeoutMs: effectiveTimeoutMs,
          writers:   activeWriters.length,
        }) }`);
      }
    }

    this.writers.clear();
    this.startPromise = null;
    this.inbox.stop();
  }

  get writerCount(): number {
    return this.writers.size;
  }

  writer(domain: MemoryDomain): DomainMemoryWriter | undefined {
    return this.writers.get(domain);
  }

  stats(): DomainMemoryWriterStats[] {
    return [...this.writers.values()].map(writer => writer.stats());
  }

  /** Resolves when every writer has finished its current drain. */
  async idle(): Promise<void> {
    await Promise.all([...this.writers.values()].map(writer => writer.idle()));
  }

  private async runStart(): Promise<void> {
    const bootEpoch = Math.floor(this.now());
    for (const domain of MemoryDomainCatalog.ALL) {
      if (this.writers.has(domain)) continue;
      if (this.writers.size >= MemoryWriterRunner.MAX_WRITERS) throw new Error('MemoryWriterRunner refuses to start more than eight writers');
      const writer = this.createWriter(domain, bootEpoch);
      if (writer.domain !== domain) throw new Error(`Writer factory returned a ${ writer.domain } writer for ${ domain }`);
      this.writers.set(domain, writer);
    }
    // Subscribe before the inbox starts so its startup wake reaches every writer.
    for (const writer of this.writers.values()) writer.start();
    await this.inbox.start();
    for (const writer of this.writers.values()) writer.wake();
    this.logger.info(`[MemoryWriter] ${ JSON.stringify({ event: 'runner_started', writers: this.writers.size, bootEpoch, threads: [...this.writers.values()].map(writer => writer.threadId) }) }`);
  }

  private static defaultTimers(): WriterTimerPort {
    return {
      set(callback: () => void, delayMs: number): unknown {
        const handle = setTimeout(callback, delayMs);
        (handle as { unref?: () => void }).unref?.();
        return handle;
      },
      clear(handle: unknown): void {
        clearTimeout(handle as ReturnType<typeof setTimeout>);
      },
    };
  }
}
