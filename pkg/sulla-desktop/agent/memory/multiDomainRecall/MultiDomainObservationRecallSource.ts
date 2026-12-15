// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createHash } from 'crypto';

import type {
  MultiDomainObservationListInput,
  MultiDomainObservationRecord,
} from '../MultiDomainObservationContracts';
import { RecallText } from './RecallText';
import {
  MEMORY_DOMAINS,
  type AuthorizedCurrentRevisions,
  type AuthorizedMemoryRecord,
  type AuthorizedMemorySource,
  type AuthorizedRecallChangePage,
  type AuthorizedRecallSnapshot,
  type MemoryDomain,
  type MemoryRevisionReference,
  type RecallScopeKey,
} from './RecallTypes';

/** Rows per domain the recall index accepts (AuthorizedRecallIndex rejects a larger partition). */
export const MULTI_DOMAIN_RECALL_ROWS_PER_DOMAIN = 256;

const MAX_STATEMENT_CHARACTERS = 8_000;
const MAX_SOURCE_ID_CHARACTERS = 128;
const EPOCH_PREFIX = 'mdm-observations:v1';

/** Read-only port onto the multi-domain observation tables. MultiDomainObservationReadRepository satisfies it. */
export interface MultiDomainObservationRecordReader {
  list(input: MultiDomainObservationListInput): Promise<MultiDomainObservationRecord[]>;
}

/** Decides which stored observations enter the recall priority lane. */
export interface MultiDomainRecallPriorityPolicy {
  isPriority(record: MultiDomainObservationRecord): boolean;
}

/**
 * Storage 0191 has no priority signal, so nothing is priority by default and the
 * draft's priority lane stays empty. Swap this policy once the writer records one.
 */
export class NoMultiDomainRecallPriority implements MultiDomainRecallPriorityPolicy {
  isPriority(): boolean {
    return false;
  }
}

/** One domain partition as read for a snapshot. */
export interface MultiDomainRecallPartition {
  readonly domain: MemoryDomain;
  readonly rows: readonly AuthorizedMemoryRecord[];
  /** True when the domain holds more active observations than the index window keeps. */
  readonly windowed: boolean;
  /** Stored rows skipped because the index would reject their text or provenance. */
  readonly skipped: number;
}

/**
 * Feeds the multi-domain recall engine from the multi-domain observation tables.
 *
 * - Reads only: current revisions of active observations, one list query per domain.
 * - Each of the eight domains is read as its own partition, newest-updated first and
 *   capped at the index's 256-row window so one busy domain cannot crowd out the rest.
 * - Storage has no change feed. `changes` re-reads the partitions and answers either
 *   "nothing changed" or "reset", which makes the index rebuild from a fresh snapshot.
 * - Memory is installation-wide (scope 'global'); the caller's scope only versions the epoch.
 */
export class MultiDomainObservationRecallSource implements AuthorizedMemorySource {
  private lastWindowedDomains: readonly MemoryDomain[] = [];

  constructor(
    private readonly reader: MultiDomainObservationRecordReader,
    private readonly priorityPolicy: MultiDomainRecallPriorityPolicy = new NoMultiDomainRecallPriority(),
  ) {}

  /** Domains whose most recent snapshot was cut to the 256-row window (diagnostic, never silent). */
  get windowedDomains(): readonly MemoryDomain[] {
    return this.lastWindowedDomains;
  }

  async snapshot(scope: RecallScopeKey, signal?: AbortSignal): Promise<AuthorizedRecallSnapshot> {
    const partitions = await this.readPartitions(signal);
    const rows = partitions.flatMap(partition => partition.rows);
    return { epoch: this.epochFor(scope), watermark: this.watermarkFor(rows), rows };
  }

  async changes(
    scope: RecallScopeKey,
    request: { readonly epoch: string; readonly after: string },
    signal?: AbortSignal,
  ): Promise<AuthorizedRecallChangePage> {
    const epoch = this.epochFor(scope);
    const current = await this.snapshot(scope, signal);
    if (request.epoch === epoch && current.watermark === request.after) {
      return { epoch, from: request.after, to: request.after, changes: [] };
    }
    return { epoch, from: request.after, to: current.watermark, resetRequired: true, changes: [] };
  }

  async current(
    scope: RecallScopeKey,
    request: { readonly epoch: string; readonly revisions: readonly MemoryRevisionReference[] },
    signal?: AbortSignal,
  ): Promise<AuthorizedCurrentRevisions> {
    const epoch = this.epochFor(scope);
    if (request.epoch !== epoch) return { epoch, revisions: [] };
    const visible = new Set((await this.snapshot(scope, signal)).rows.map(row => this.revisionKey(row.id, row.revision)));
    return {
      epoch,
      revisions: request.revisions
        .filter(reference => visible.has(this.revisionKey(reference.id, reference.revision)))
        .map(reference => ({ id: reference.id, revision: reference.revision })),
    };
  }

  /** Reads every domain as its own partition. Exposed for diagnostics and the benchmark. */
  async readPartitions(signal?: AbortSignal): Promise<MultiDomainRecallPartition[]> {
    const partitions: MultiDomainRecallPartition[] = [];
    for (const domain of MEMORY_DOMAINS) {
      this.throwIfAborted(signal);
      // One extra row tells a full window apart from a domain with exactly 256 observations.
      const stored = await this.reader.list({
        domains: [domain],
        limit: MULTI_DOMAIN_RECALL_ROWS_PER_DOMAIN + 1,
        offset: 0,
        includeArchived: false,
      });
      const rows: AuthorizedMemoryRecord[] = [];
      const seen = new Set<string>();
      let skipped = 0;
      for (const record of stored.slice(0, MULTI_DOMAIN_RECALL_ROWS_PER_DOMAIN)) {
        const row = this.toRecallRow(record, domain);
        if (!row || seen.has(row.id)) {
          skipped++;
          continue;
        }
        seen.add(row.id);
        rows.push(row);
      }
      partitions.push({ domain, rows, windowed: stored.length > MULTI_DOMAIN_RECALL_ROWS_PER_DOMAIN, skipped });
    }
    this.throwIfAborted(signal);
    this.lastWindowedDomains = partitions.filter(partition => partition.windowed).map(partition => partition.domain);
    return partitions;
  }

  private toRecallRow(record: MultiDomainObservationRecord, domain: MemoryDomain): AuthorizedMemoryRecord | null {
    // Defence in depth: the list query already filters these, but a stray row must never enter recall.
    if (!record || record.domain !== domain || record.status !== 'active' || record.isCurrent !== true) return null;
    const statement = RecallText.sanitize(record.content, MAX_STATEMENT_CHARACTERS);
    const occurredAt = this.canonicalUtc(record.createdAt);
    if (!statement || !occurredAt || !this.isIdentifier(record.observationId) || !this.isIdentifier(record.revisionId)) return null;
    return {
      id: record.observationId,
      revision: record.revisionId,
      domain,
      statement: record.content,
      priority: this.priorityPolicy.isPriority(record) === true,
      occurredAt,
      source: this.sourceFor(record),
    };
  }

  private sourceFor(record: MultiDomainObservationRecord): AuthorizedMemoryRecord['source'] {
    const conversationId = record.provenance?.sourceConversationId;
    if (this.isIdentifier(conversationId)) return { kind: 'conversation', id: conversationId };
    return { kind: 'multi-domain-observation', id: record.observationId };
  }

  private canonicalUtc(value: string): string | null {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
  }

  private isIdentifier(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0 && value.length <= MAX_SOURCE_ID_CHARACTERS;
  }

  private epochFor(scope: RecallScopeKey): string {
    return `${ EPOCH_PREFIX }:${ createHash('sha256').update(JSON.stringify([scope.authEpoch])).digest('hex') }`;
  }

  /** Changes whenever any current revision is added, superseded, archived or reordered. */
  private watermarkFor(rows: readonly AuthorizedMemoryRecord[]): string {
    const hash = createHash('sha256');
    for (const row of rows) hash.update(`${ row.domain }\u0000${ row.id }\u0000${ row.revision }\u0000${ row.priority ? 1 : 0 }\n`);
    return hash.digest('hex');
  }

  private revisionKey(id: string, revision: string): string {
    return JSON.stringify([id, revision]);
  }

  private throwIfAborted(signal?: AbortSignal): void {
    if (signal?.aborted) throw new Error('Multi-domain recall read was cancelled.');
  }
}
