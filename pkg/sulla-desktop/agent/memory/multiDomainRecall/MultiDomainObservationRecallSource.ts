// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createHash } from 'crypto';

import type {
  MultiDomainObservationInstallerListInput,
  MultiDomainObservationListInput,
  MultiDomainObservationRecord,
} from '../MultiDomainObservationContracts';
import { RecallText } from './RecallText';
import {
  MEMORY_DOMAINS,
  RecallCapacity,
  type AuthorizedCurrentRevisions,
  type AuthorizedMemoryChange,
  type AuthorizedMemoryRecord,
  type AuthorizedMemorySource,
  type AuthorizedRecallChangePage,
  type AuthorizedRecallSnapshot,
  type MemoryDomain,
  type MemoryRevisionReference,
  type RecallScopeKey,
} from './RecallTypes';

/** Live (writer-authored) rows per domain in the recall window; installer-authored rows ride on top (RecallCapacity). */
export const MULTI_DOMAIN_RECALL_ROWS_PER_DOMAIN = RecallCapacity.LIVE_ROWS_PER_DOMAIN;

const MAX_STATEMENT_CHARACTERS = 8_000;
const MAX_SOURCE_ID_CHARACTERS = 128;
/** AuthorizedRecallIndex rejects a change page longer than this; a bigger delta becomes a full rebuild. */
const MAX_CHANGES_PER_PAGE = 1_024;
/** Served snapshots remembered for diffing; the engine only ever asks about the latest one. */
const MAX_REMEMBERED_SNAPSHOTS = 4;
const EPOCH_PREFIX = 'mdm-observations:v1';
const WATERMARK_PREFIX = 'mdm2';

/** Read-only port onto the multi-domain observation tables. MultiDomainObservationReadRepository satisfies it. */
export interface MultiDomainObservationRecordReader {
  list(input: MultiDomainObservationListInput): Promise<MultiDomainObservationRecord[]>;
  /**
   * Active installer-authored rows (memory seed + memory packs). Optional: a reader without it has no
   * installer allotment and recall uses the live window alone.
   */
  listInstallerAuthored?(input: MultiDomainObservationInstallerListInput): Promise<MultiDomainObservationRecord[]>;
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
  /** Per-domain watermark: changes only when this domain's visible rows change. */
  readonly watermark: string;
  /** True when the domain holds more live (non-installer) observations than the 256-row window keeps. */
  readonly windowed: boolean;
  /** Installer-authored (seed/pack) rows in `rows`; they never count against the live window. */
  readonly installerRows: number;
  /** Stored rows skipped because the index would reject their text or provenance. */
  readonly skipped: number;
}

/**
 * How one domain moved since the snapshot the index holds:
 * - unchanged: nothing to send;
 * - append: only new observations, sent as upserts;
 * - reset: a row was superseded, archived or pushed out of the window, so that domain's
 *   departed rows are removed and its replacements upserted. Other domains are untouched.
 */
export type MultiDomainRecallDomainChange = 'unchanged' | 'append' | 'reset';

interface ServedSnapshot {
  readonly watermark: string;
  readonly partitions: ReadonlyMap<MemoryDomain, MultiDomainRecallPartition>;
}

/**
 * Feeds the multi-domain recall engine from the multi-domain observation tables.
 *
 * - Read-only: current revisions of active observations, one list query per domain.
 * - Each of the eight domains is its own partition made of two allotments that never compete:
 *   the newest 256 live (writer-authored) rows, and every active installer-authored row (core memory
 *   seed + memory packs, see SeededDomainObservationRepository) up to RecallCapacity.SEEDED_ROWS_TOTAL
 *   across all domains. Live domains past their window are reported through `windowedDomains`
 *   and MultiDomainObservationRecall's result; older live rows beyond the window are not recalled.
 *   Installer rows past the safety cap are reported through `installerCapReached`.
 * - The watermark is per domain. `changes` sends an incremental page that touches only the
 *   domains whose rows changed (see MultiDomainRecallDomainChange); a full rebuild happens only
 *   for an unknown cursor, a new epoch, or a delta larger than the index accepts.
 * - Snapshot sync and incremental changes share one request-scoped partition read. Final
 *   revalidation always reads storage again so writes during retrieval cannot pass as current.
 */
export class MultiDomainObservationRecallSource implements AuthorizedMemorySource {
  private lastWindowedDomains: readonly MemoryDomain[] = [];
  private lastInstallerCapReached = false;
  private lastDomainChanges: ReadonlyMap<MemoryDomain, MultiDomainRecallDomainChange> = new Map();
  private readonly served = new Map<string, ServedSnapshot>();
  private requestDepth = 0;
  private requestPartitions: Promise<MultiDomainRecallPartition[]> | null = null;

  constructor(
    private readonly reader: MultiDomainObservationRecordReader,
    private readonly priorityPolicy: MultiDomainRecallPriorityPolicy = new NoMultiDomainRecallPriority(),
  ) {}

  /** Domains whose latest read was cut to the 256-row window. */
  get windowedDomains(): readonly MemoryDomain[] {
    return this.lastWindowedDomains;
  }

  /** True when the latest full read found more installer-authored rows than RecallCapacity.SEEDED_ROWS_TOTAL. */
  get installerCapReached(): boolean {
    return this.lastInstallerCapReached;
  }

  /** Per-domain outcome of the latest incremental `changes` page. */
  get domainChanges(): ReadonlyMap<MemoryDomain, MultiDomainRecallDomainChange> {
    return this.lastDomainChanges;
  }

  /** Shares the sync/change read for a request; final revision revalidation remains fresh. */
  async withRequestSnapshot<T>(work: () => Promise<T>): Promise<T> {
    this.requestDepth++;
    try {
      return await work();
    } finally {
      this.requestDepth--;
      if (this.requestDepth === 0) this.requestPartitions = null;
    }
  }

  async snapshot(scope: RecallScopeKey, signal?: AbortSignal): Promise<AuthorizedRecallSnapshot> {
    const served = this.remember(await this.partitionsForCall(signal));
    const rows = [...served.partitions.values()].flatMap(partition => partition.rows);
    return { epoch: this.epochFor(scope), watermark: served.watermark, rows };
  }

  async changes(
    scope: RecallScopeKey,
    request: { readonly epoch: string; readonly after: string },
    signal?: AbortSignal,
  ): Promise<AuthorizedRecallChangePage> {
    const epoch = this.epochFor(scope);
    const next = this.remember(await this.partitionsForCall(signal));
    if (request.epoch === epoch && next.watermark === request.after) {
      this.lastDomainChanges = new Map(MEMORY_DOMAINS.map(domain => [domain, 'unchanged'] as const));
      return { epoch, from: request.after, to: request.after, changes: [] };
    }
    const previous = this.served.get(request.after);
    if (request.epoch !== epoch || !previous) return this.fullReset(epoch, request.after, next.watermark);

    const changes: AuthorizedMemoryChange[] = [];
    const domainChanges = new Map<MemoryDomain, MultiDomainRecallDomainChange>();
    const cursor = () => `${ next.watermark }:${ changes.length + 1 }`;
    for (const domain of MEMORY_DOMAINS) {
      const before = previous.partitions.get(domain)!;
      const after = next.partitions.get(domain)!;
      if (before.watermark === after.watermark) {
        domainChanges.set(domain, 'unchanged');
        continue;
      }
      const afterById = new Map(after.rows.map(row => [row.id, row]));
      const beforeById = new Map(before.rows.map(row => [row.id, row]));
      let reset = false;
      for (const row of before.rows) {
        const replacement = afterById.get(row.id);
        if (replacement && this.sameRow(row, replacement)) continue;
        reset = true;
        changes.push({ cursor: cursor(), kind: 'remove', id: row.id, revision: row.revision });
        if (replacement) changes.push({ cursor: cursor(), kind: 'upsert', row: replacement });
      }
      for (const row of after.rows) {
        if (!beforeById.has(row.id)) changes.push({ cursor: cursor(), kind: 'upsert', row });
      }
      domainChanges.set(domain, reset ? 'reset' : 'append');
    }
    if (changes.length > MAX_CHANGES_PER_PAGE) return this.fullReset(epoch, request.after, next.watermark);
    this.lastDomainChanges = domainChanges;
    return { epoch, from: request.after, to: next.watermark, changes };
  }

  async current(
    scope: RecallScopeKey,
    request: { readonly epoch: string; readonly revisions: readonly MemoryRevisionReference[] },
    signal?: AbortSignal,
  ): Promise<AuthorizedCurrentRevisions> {
    const epoch = this.epochFor(scope);
    if (request.epoch !== epoch) return { epoch, revisions: [] };
    // The shared request read can predate a write that lands during ranking or embedding.
    // Revalidation is the final stale-memory boundary, so it must bypass that request cache.
    const domains = this.domainsForRevisions(request.revisions);
    const partitions = domains === null
      ? await this.readPartitions(signal)
      : await this.readPartitionsForDomains(domains, signal);
    const visible = new Set(partitions
      .flatMap(partition => partition.rows).map(row => this.revisionKey(row.id, row.revision)));
    return {
      epoch,
      revisions: request.revisions
        .filter(reference => visible.has(this.revisionKey(reference.id, reference.revision)))
        .map(reference => ({ id: reference.id, revision: reference.revision })),
    };
  }

  /** Reads every domain as its own partition (always a fresh read). */
  async readPartitions(signal?: AbortSignal): Promise<MultiDomainRecallPartition[]> {
    const partitions = await this.readPartitionsForDomains(MEMORY_DOMAINS, signal);
    this.lastWindowedDomains = partitions.filter(partition => partition.windowed).map(partition => partition.domain);
    return partitions;
  }

  /**
   * Installer-authored rows for the given domains, grouped by domain. One query for all domains,
   * hard-capped at RecallCapacity.SEEDED_ROWS_TOTAL (newest-updated kept); one extra row detects the cap.
   */
  private async readInstallerRows(
    domains: readonly MemoryDomain[],
    signal?: AbortSignal,
  ): Promise<{ readonly byDomain: ReadonlyMap<MemoryDomain, readonly MultiDomainObservationRecord[]>; readonly capReached: boolean }> {
    const byDomain = new Map<MemoryDomain, MultiDomainObservationRecord[]>();
    if (!this.reader.listInstallerAuthored || domains.length === 0) return { byDomain, capReached: false };
    this.throwIfAborted(signal);
    const stored = await this.reader.listInstallerAuthored({ domains, limit: RecallCapacity.SEEDED_ROWS_TOTAL + 1 });
    for (const record of stored.slice(0, RecallCapacity.SEEDED_ROWS_TOTAL)) {
      const domain = record?.domain as MemoryDomain;
      if (!domains.includes(domain)) continue;
      let rows = byDomain.get(domain);
      if (!rows) {
        rows = [];
        byDomain.set(domain, rows);
      }
      rows.push(record);
    }
    return { byDomain, capReached: stored.length > RecallCapacity.SEEDED_ROWS_TOTAL };
  }

  private async readPartitionsForDomains(
    domains: readonly MemoryDomain[],
    signal?: AbortSignal,
  ): Promise<MultiDomainRecallPartition[]> {
    const installer = await this.readInstallerRows(domains, signal);
    if (domains.length === MEMORY_DOMAINS.length) this.lastInstallerCapReached = installer.capReached;
    const partitions: MultiDomainRecallPartition[] = [];
    for (const domain of domains) {
      this.throwIfAborted(signal);
      // One extra row tells a full window apart from a domain with exactly 256 live observations.
      const live = await this.reader.list({
        domains: [domain],
        limit: MULTI_DOMAIN_RECALL_ROWS_PER_DOMAIN + 1,
        offset: 0,
        includeArchived: false,
        excludeInstallerRows: true,
      });
      const rows: AuthorizedMemoryRecord[] = [];
      const seen = new Set<string>();
      let skipped = 0;
      let installerRows = 0;
      const accept = (record: MultiDomainObservationRecord): boolean => {
        const row = this.toRecallRow(record, domain);
        if (!row) {
          skipped++;
          return false;
        }
        if (seen.has(row.id)) return false;
        seen.add(row.id);
        rows.push(row);
        return true;
      };
      for (const record of installer.byDomain.get(domain) ?? []) {
        if (accept(record)) installerRows++;
      }
      for (const record of live.slice(0, MULTI_DOMAIN_RECALL_ROWS_PER_DOMAIN)) accept(record);
      partitions.push({
        domain, rows, watermark: this.domainWatermark(rows),
        windowed: live.length > MULTI_DOMAIN_RECALL_ROWS_PER_DOMAIN, installerRows, skipped,
      });
    }
    this.throwIfAborted(signal);
    return partitions;
  }

  /** Resolve candidate partitions from served snapshots; unknown references fail closed via a full read. */
  private domainsForRevisions(revisions: readonly MemoryRevisionReference[]): readonly MemoryDomain[] | null {
    if (revisions.length === 0) return [];
    const requested = new Set(revisions.map(reference => this.revisionKey(reference.id, reference.revision)));
    const domainsByRevision = new Map<string, Set<MemoryDomain>>();
    for (const snapshot of this.served.values()) {
      for (const partition of snapshot.partitions.values()) {
        for (const row of partition.rows) {
          const key = this.revisionKey(row.id, row.revision);
          if (!requested.has(key)) continue;
          let domains = domainsByRevision.get(key);
          if (!domains) {
            domains = new Set<MemoryDomain>();
            domainsByRevision.set(key, domains);
          }
          domains.add(partition.domain);
        }
      }
    }

    const affected = new Set<MemoryDomain>();
    for (const reference of revisions) {
      const domains = domainsByRevision.get(this.revisionKey(reference.id, reference.revision));
      if (!domains?.size) return null;
      for (const domain of domains) affected.add(domain);
    }
    return MEMORY_DOMAINS.filter(domain => affected.has(domain));
  }

  private async partitionsForCall(signal?: AbortSignal): Promise<MultiDomainRecallPartition[]> {
    if (this.requestDepth === 0) return this.readPartitions(signal);
    if (!this.requestPartitions) {
      const read = this.readPartitions(signal);
      this.requestPartitions = read;
      // A failed or cancelled read must not be reused by the rest of the request.
      read.catch(() => {
        if (this.requestPartitions === read) this.requestPartitions = null;
      });
    }
    return this.requestPartitions;
  }

  private fullReset(epoch: string, from: string, to: string): AuthorizedRecallChangePage {
    this.lastDomainChanges = new Map(MEMORY_DOMAINS.map(domain => [domain, 'reset'] as const));
    return { epoch, from, to, resetRequired: true, changes: [] };
  }

  private remember(partitions: readonly MultiDomainRecallPartition[]): ServedSnapshot {
    const byDomain = new Map(partitions.map(partition => [partition.domain, partition] as const));
    const watermark = `${ WATERMARK_PREFIX }:${ MEMORY_DOMAINS.map(domain => byDomain.get(domain)!.watermark).join('.') }`;
    const snapshot: ServedSnapshot = { watermark, partitions: byDomain };
    this.served.delete(watermark);
    this.served.set(watermark, snapshot);
    while (this.served.size > MAX_REMEMBERED_SNAPSHOTS) this.served.delete(this.served.keys().next().value as string);
    return snapshot;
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
    if (!record.provenance) return { kind: 'manual', id: record.observationId };
    const conversationId = record.provenance.sourceConversationId;
    if (this.isIdentifier(conversationId)) return { kind: 'conversation', id: conversationId };
    return { kind: 'multi-domain-observation', id: record.observationId };
  }

  private sameRow(left: AuthorizedMemoryRecord, right: AuthorizedMemoryRecord): boolean {
    return left.revision === right.revision && left.priority === right.priority && left.statement === right.statement &&
      left.occurredAt === right.occurredAt && left.source.kind === right.source.kind && left.source.id === right.source.id;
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

  /** Order-independent: a merge that only bumps updated_at does not move the watermark. */
  private domainWatermark(rows: readonly AuthorizedMemoryRecord[]): string {
    const hash = createHash('sha256');
    for (const key of rows.map(row => `${ row.id }\u0000${ row.revision }\u0000${ row.priority ? 1 : 0 }`).sort()) hash.update(`${ key }\n`);
    return hash.digest('hex').slice(0, 16);
  }

  private revisionKey(id: string, revision: string): string {
    return JSON.stringify([id, revision]);
  }

  private throwIfAborted(signal?: AbortSignal): void {
    if (signal?.aborted) throw new Error('Multi-domain recall read was cancelled.');
  }
}
