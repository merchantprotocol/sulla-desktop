// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { MemoryDomainCatalog } from '../writerInbox/MemoryDomainCatalog';
import type { MemoryDomain } from '../writerInbox/MemoryDomainCatalog';
import type { MemoryWriterInboxService } from '../writerInbox/MemoryWriterInboxService';
import type { DomainMemoryWriter, DomainMemoryWriterStats } from './DomainMemoryWriter';
import type { WriterLogger } from './DomainWriterContracts';

/** Builds the one writer of a domain. bootEpoch is shared by all eight writers of one app start. */
export type DomainMemoryWriterFactory = (domain: MemoryDomain, bootEpoch: number) => DomainMemoryWriter;

/**
 * Supervises the eight singleton domain memory writers of the app process:
 * exactly one per MemoryDomainCatalog domain, created once on start, never
 * per conversation or per agent, never more than eight.
 */
export class MemoryWriterRunner {
  static readonly MAX_WRITERS = 8;

  private readonly writers = new Map<MemoryDomain, DomainMemoryWriter>();
  private startPromise: Promise<void> | null = null;

  constructor(
    private readonly inbox: MemoryWriterInboxService,
    private readonly createWriter: DomainMemoryWriterFactory,
    private readonly logger: WriterLogger = console,
    private readonly now: () => number = Date.now,
  ) {}

  /** Idempotent: creates the eight writers once, subscribes them, starts the inbox, then wakes each writer. */
  start(): Promise<void> {
    this.startPromise ??= this.runStart().catch((error) => {
      this.startPromise = null;
      throw error;
    });

    return this.startPromise;
  }

  stop(): void {
    for (const writer of this.writers.values()) writer.stop();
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
}
