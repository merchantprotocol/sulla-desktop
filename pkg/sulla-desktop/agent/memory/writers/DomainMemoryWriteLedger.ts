// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/** One domain-memory write attempt as the tool layer saw it. Never carries memory content. */
export interface DomainMemoryWriteOutcome {
  /** Monotonic position in the ledger; compare with a cursor taken before a run. */
  readonly position: number;
  readonly action: string;
  /** Domain the write targeted, or null when it could not be resolved (unknown observation id). */
  readonly domain: string | null;
  /** source_conversation_id of the write, or null for writes without provenance (archive). */
  readonly conversationId: string | null;
  readonly ok: boolean;
  /** Refusal code or error name for a failed write; never the error text. */
  readonly code: string | null;
}

export type DomainMemoryWriteOutcomeInput = Omit<DomainMemoryWriteOutcome, 'position'>;

/** Summary of the writes a writer run made for one domain and conversation. */
export interface DomainMemoryRunWrites {
  attempted: number;
  failed: number;
  succeeded: number;
  /** True when the last write attempt of the run failed: the model gave up on material it meant to save. */
  lastFailed: boolean;
  lastCode: string | null;
}

/** Where the domain-memory tools report each write attempt. */
export interface DomainMemoryWriteOutcomeSink {
  record(outcome: DomainMemoryWriteOutcomeInput): void;
}

/** What a domain writer reads back after its model run. */
export interface DomainMemoryWriteOutcomeSource {
  cursor(): number;
  since(cursor: number, domain: string, conversationId: string): DomainMemoryRunWrites;
}

/**
 * In-process, bounded record of domain-memory write attempts. The writers run
 * their model through a provider CLI whose tool calls reach the app as
 * separate requests, so a refused write (validation, compare-and-set,
 * database error) is otherwise invisible to the writer: the model replies,
 * the run counts as completed and the bookmark moves past material that was
 * never saved. The tool layer records every write here; the writer takes a
 * cursor before a run and reads its own domain's outcomes afterwards.
 */
export class DomainMemoryWriteLedger implements DomainMemoryWriteOutcomeSink, DomainMemoryWriteOutcomeSource {
  static readonly DEFAULT_CAPACITY = 2_000;

  private readonly entries: DomainMemoryWriteOutcome[] = [];
  private position = 0;

  constructor(private readonly capacity = DomainMemoryWriteLedger.DEFAULT_CAPACITY) {}

  record(outcome: DomainMemoryWriteOutcomeInput): void {
    this.position++;
    this.entries.push({ ...outcome, position: this.position });
    if (this.entries.length > this.capacity) this.entries.splice(0, this.entries.length - this.capacity);
  }

  cursor(): number {
    return this.position;
  }

  /**
   * Writes recorded after cursor for this domain whose conversation is this
   * one (or unknown, as for archive). A domain has exactly one writer and it
   * reviews one range at a time, so these are the writes of that run.
   */
  since(cursor: number, domain: string, conversationId: string): DomainMemoryRunWrites {
    const writes = this.entries.filter(entry => entry.position > cursor && entry.domain === domain
      && (entry.conversationId === null || entry.conversationId === conversationId));
    const failed = writes.filter(entry => !entry.ok).length;
    const last = writes[writes.length - 1];

    return {
      attempted: writes.length,
      failed,
      succeeded: writes.length - failed,
      lastFailed: !!last && !last.ok,
      lastCode:   last && !last.ok ? last.code : null,
    };
  }
}
