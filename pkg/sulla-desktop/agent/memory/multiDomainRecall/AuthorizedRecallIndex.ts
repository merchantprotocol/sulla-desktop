// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { MEMORY_DOMAINS, type AuthorizedMemoryChange, type AuthorizedMemoryRecord,
  type AuthorizedMemorySource, type RecallEmbedder, type RecallScopeKey } from './RecallTypes';
import { RecallText } from './RecallText';

const MAX_RECORDS_PER_DOMAIN = 256;
const MAX_DELTA_CHANGES = 1_024;
const MAX_TEXT_CHARACTERS = 8_000;
const MAX_VECTOR_DIMENSIONS = 4_096;

export interface IndexedMemoryEntry {
  readonly record: AuthorizedMemoryRecord;
  readonly terms: ReadonlyMap<string, number>;
  readonly vector: readonly number[] | null;
}

export interface RecallIndexView {
  readonly epoch: string;
  readonly watermark: string;
  readonly records: readonly IndexedMemoryEntry[];
}

/** One scope-owned in-memory index; no persistence or live adapter is included. */
export class AuthorizedRecallIndex {
  private records = new Map<string, IndexedMemoryEntry>();
  private epoch: string | null = null;
  private watermark: string | null = null;
  private modelVersion: string | null = null;
  private ready = false;
  private syncPromise: Promise<RecallIndexView | null> | null = null;
  private generation = 0;
  private readonly authEpochAtConstruction: string;
  private readonly scope: RecallScopeKey;

  constructor(
    private readonly source: AuthorizedMemorySource,
    scope: RecallScopeKey,
    private readonly embedder: RecallEmbedder,
  ) {
    this.scope = Object.freeze({ ...scope });
    this.authEpochAtConstruction = this.scope.authEpoch;
  }

  async synchronize(expectedModelVersion: string, signal?: AbortSignal): Promise<RecallIndexView | null> {
    if (this.syncPromise) return this.syncPromise;
    this.syncPromise = this.synchronizeOnce(expectedModelVersion, signal);
    try {
      return await this.syncPromise;
    } finally {
      this.syncPromise = null;
    }
  }

  clear(): void {
    this.generation++;
    this.records.clear();
    this.epoch = null;
    this.watermark = null;
    this.modelVersion = null;
    this.ready = false;
  }

  private async synchronizeOnce(expectedModelVersion: string, signal?: AbortSignal): Promise<RecallIndexView | null> {
    if (!this.isScopeUsable() || !expectedModelVersion || this.embedder.modelVersion !== expectedModelVersion || signal?.aborted) {
      this.clear();
      return null;
    }
    if (!this.ready || this.modelVersion !== expectedModelVersion) return this.rebuild(expectedModelVersion, signal);

    let page;
    try {
      page = await this.source.changes(this.scope, { epoch: this.epoch as string, after: this.watermark as string }, signal);
    } catch {
      this.clear();
      return null;
    }
    if (signal?.aborted) {
      this.clear();
      return null;
    }
    if (!this.isChangePageUsable(page, expectedModelVersion)) return this.rebuild(expectedModelVersion, signal);
    if (!await this.applyChanges(page.changes, page.to, expectedModelVersion, signal)) return this.rebuild(expectedModelVersion, signal);
    return this.createView();
  }

  private async rebuild(expectedModelVersion: string, signal?: AbortSignal): Promise<RecallIndexView | null> {
    const generation = this.generation;
    let snapshot;
    try {
      snapshot = await this.source.snapshot(this.scope, signal);
    } catch {
      this.clear();
      return null;
    }
    if (this.generation !== generation) return null;
    if (!this.isSnapshotUsable(snapshot, expectedModelVersion) || signal?.aborted) {
      this.clear();
      return null;
    }

    const next = new Map<string, IndexedMemoryEntry>();
    const perDomain = new Map<string, number>();
    for (const rawRecord of snapshot.rows) {
      if (this.generation !== generation) return null;
      if (signal?.aborted) {
        this.clear();
        return null;
      }
      const record = this.normalizeRecord(rawRecord);
      if (!record) {
        this.clear();
        return null;
      }
      const key = this.recordKey(record.id);
      const count = (perDomain.get(record.domain) ?? 0) + 1;
      if (next.has(key) || count > MAX_RECORDS_PER_DOMAIN) {
        this.clear();
        return null;
      }
      const entry = await this.indexRecord(record, expectedModelVersion);
      if (this.generation !== generation) return null;
      if (signal?.aborted) {
        this.clear();
        return null;
      }
      if (!entry) {
        this.clear();
        return null;
      }
      next.set(key, entry);
      perDomain.set(record.domain, count);
    }
    if (this.generation !== generation) return null;
    if (this.embedder.modelVersion !== expectedModelVersion || signal?.aborted) {
      this.clear();
      return null;
    }

    this.records = next;
    this.epoch = snapshot.epoch;
    this.watermark = snapshot.watermark;
    this.modelVersion = expectedModelVersion;
    this.ready = true;
    return this.createView();
  }

  private isScopeUsable(): boolean {
    const scope = this.scope;
    return typeof scope.subjectId === 'string' && Boolean(RecallText.sanitize(scope.subjectId, 128)) &&
      typeof scope.agentId === 'string' && Boolean(RecallText.sanitize(scope.agentId, 128)) &&
      (scope.workspaceId === undefined || (typeof scope.workspaceId === 'string' && Boolean(RecallText.sanitize(scope.workspaceId, 128)))) &&
      typeof scope.authEpoch === 'string' && Boolean(RecallText.sanitize(scope.authEpoch, 128)) &&
      scope.authEpoch === this.authEpochAtConstruction;
  }

  private isSnapshotUsable(snapshot: unknown, expectedModelVersion: string): snapshot is {
    readonly epoch: string; readonly watermark: string; readonly rows: readonly AuthorizedMemoryRecord[];
  } {
    if (!snapshot || typeof snapshot !== 'object') return false;
    const candidate = snapshot as { epoch?: unknown; watermark?: unknown; rows?: unknown };
    return this.isOpaqueString(candidate.epoch) && this.isOpaqueString(candidate.watermark, true) &&
      Array.isArray(candidate.rows) && candidate.rows.length <= MAX_RECORDS_PER_DOMAIN * MEMORY_DOMAINS.length &&
      this.embedder.modelVersion === expectedModelVersion;
  }

  private isChangePageUsable(page: unknown, expectedModelVersion: string): page is {
    readonly epoch: string; readonly from: string; readonly to: string; readonly resetRequired?: boolean;
    readonly changes: readonly AuthorizedMemoryChange[];
  } {
    if (!page || typeof page !== 'object') return false;
    const candidate = page as { epoch?: unknown; from?: unknown; to?: unknown; resetRequired?: unknown; changes?: unknown };
    if (candidate.resetRequired === true) return false;
    if (candidate.epoch !== this.epoch || candidate.from !== this.watermark ||
      !this.isOpaqueString(candidate.epoch) || !this.isOpaqueString(candidate.from, true) || !this.isOpaqueString(candidate.to, true) ||
      (candidate.resetRequired !== undefined && typeof candidate.resetRequired !== 'boolean') ||
      !Array.isArray(candidate.changes) || candidate.changes.length > MAX_DELTA_CHANGES ||
      (candidate.from === candidate.to && candidate.changes.length > 0) ||
      this.embedder.modelVersion !== expectedModelVersion) return false;
    const cursors = new Set<string>();
    for (const change of candidate.changes) {
      if (!change || typeof change !== 'object' || !this.isOpaqueString((change as { cursor?: unknown }).cursor, true)) return false;
      const cursor = (change as { cursor: string }).cursor;
      if (cursor === candidate.from || cursors.has(cursor)) return false;
      cursors.add(cursor);
    }
    return true;
  }

  private async applyChanges(
    changes: readonly AuthorizedMemoryChange[],
    to: string,
    expectedModelVersion: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const generation = this.generation;
    const next = new Map(this.records);
    for (const change of changes) {
      if (!change || typeof change !== 'object') return false;
      if (change.kind === 'upsert') {
        const record = this.normalizeRecord(change.row);
        if (!record) return false;
        const key = this.recordKey(record.id);
        const previous = next.get(key);
        if (previous && previous.record.revision === record.revision && !this.sameRecord(previous.record, record)) return false;
        const entry = await this.indexRecord(record, expectedModelVersion);
        if (!entry || this.generation !== generation || signal?.aborted) return false;
        next.set(key, entry);
      } else if (change.kind === 'remove') {
        const id = this.normalizeId(change.id);
        if (!id || !this.isOpaqueString(change.revision)) return false;
        next.delete(id);
      } else {
        return false;
      }
    }
    if (this.embedder.modelVersion !== expectedModelVersion || this.generation !== generation || signal?.aborted) return false;
    const perDomain = new Map<string, number>();
    for (const entry of next.values()) {
      const domain = entry.record.domain;
      const count = (perDomain.get(domain) ?? 0) + 1;
      if (count > MAX_RECORDS_PER_DOMAIN) return false;
      perDomain.set(domain, count);
    }
    this.records = next;
    this.watermark = to;
    return true;
  }

  private normalizeRecord(value: unknown): AuthorizedMemoryRecord | null {
    if (!value || typeof value !== 'object') return null;
    const candidate = value as {
      id?: unknown; revision?: unknown; domain?: unknown; statement?: unknown; priority?: unknown;
      occurredAt?: unknown; source?: unknown;
    };
    const id = this.normalizeId(candidate.id);
    const revision = typeof candidate.revision === 'string' && this.isOpaqueString(candidate.revision) ? candidate.revision : null;
    const domain = candidate.domain as typeof MEMORY_DOMAINS[number];
    const statement = RecallText.sanitize(candidate.statement, MAX_TEXT_CHARACTERS);
    const source = this.normalizeSource(candidate.source);
    const occurredAt = typeof candidate.occurredAt === 'string' && this.isCanonicalUtc(candidate.occurredAt)
      ? candidate.occurredAt
      : null;
    if (!id || !revision || !MEMORY_DOMAINS.includes(domain) || !statement || typeof candidate.priority !== 'boolean' ||
      !occurredAt || !source) return null;
    return { id, revision, domain, statement, priority: candidate.priority, occurredAt, source };
  }

  private normalizeSource(value: unknown): { readonly kind: string; readonly id: string } | null {
    if (!value || typeof value !== 'object') return null;
    const candidate = value as { kind?: unknown; id?: unknown };
    const kind = this.normalizeIdentifier(candidate.kind, 64);
    const id = this.normalizeIdentifier(candidate.id, 128);
    if (!kind || !id) return null;
    return { kind, id };
  }

  private normalizeId(value: unknown): string | null {
    return this.normalizeIdentifier(value, 128);
  }

  private normalizeIdentifier(value: unknown, maximum: number): string | null {
    return typeof value === 'string' && value.length > 0 && value.length <= maximum ? value : null;
  }

  private isOpaqueString(value: unknown, allowEmpty = false): value is string {
    return typeof value === 'string' && (allowEmpty || value.length > 0) && value.length <= 256;
  }

  private isCanonicalUtc(value: string): boolean {
    try {
      return new Date(value).toISOString() === value;
    } catch {
      return false;
    }
  }

  private sameRecord(left: AuthorizedMemoryRecord, right: AuthorizedMemoryRecord): boolean {
    return left.domain === right.domain && left.statement === right.statement && left.priority === right.priority &&
      left.occurredAt === right.occurredAt && left.source.kind === right.source.kind && left.source.id === right.source.id;
  }

  private async indexRecord(record: AuthorizedMemoryRecord, expectedModelVersion: string): Promise<IndexedMemoryEntry | null> {
    let vector: readonly number[] | null = null;
    try {
      const embedded = await this.embedder.embed(record.statement);
      vector = this.normalizeVector(embedded);
    } catch {
      // An unavailable model disables the dense lane; current text still has a bounded lexical lane.
    }
    if (this.embedder.modelVersion !== expectedModelVersion) return null;
    return { record, terms: RecallText.termFrequency(record.statement), vector };
  }

  private normalizeVector(value: unknown): readonly number[] | null {
    if (!value || typeof value !== 'object') return null;
    const candidate = value as { readonly length?: unknown; readonly [index: number]: unknown };
    if (!Number.isSafeInteger(candidate.length) || (candidate.length as number) === 0 ||
      (candidate.length as number) > MAX_VECTOR_DIMENSIONS) return null;
    const components = Array.from({ length: candidate.length as number }, (_unused, index) => candidate[index]);
    let magnitudeSquared = 0;
    for (const component of components) {
      if (typeof component !== 'number' || !Number.isFinite(component)) return null;
      magnitudeSquared += component * component;
    }
    const magnitude = Math.sqrt(magnitudeSquared);
    if (!Number.isFinite(magnitude) || magnitude <= 0) return null;
    return components.map(component => (component as number) / magnitude);
  }

  private createView(): RecallIndexView | null {
    if (!this.ready || !this.epoch || this.watermark === null) return null;
    const records = [...this.records.values()].sort((left, right) =>
      MEMORY_DOMAINS.indexOf(left.record.domain) - MEMORY_DOMAINS.indexOf(right.record.domain) ||
      (left.record.id < right.record.id ? -1 : left.record.id > right.record.id ? 1 : 0));
    return { epoch: this.epoch, watermark: this.watermark, records };
  }

  private recordKey(id: string): string {
    return id;
  }
}
