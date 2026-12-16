// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Stable partition order for shared-budget recall. */
export const MEMORY_DOMAINS = [
  'agent',
  'business',
  'environment',
  'human',
  'observation',
  'projects',
  'skills',
  'world',
] as const;

export type MemoryDomain = typeof MEMORY_DOMAINS[number];

/**
 * How many rows the recall index holds. Two allotments that never compete:
 * - live: the newest LIVE_ROWS_PER_DOMAIN writer-authored rows of each domain (a moving window);
 * - seeded: every active installer-authored row (core memory seed + installed memory packs), up to
 *   SEEDED_ROWS_TOTAL across all domains. That set is bounded by what ships in resources/memory-seed plus
 *   the installed packs (~800 rows today), not by how much the writers learn, so live rows never push it out.
 */
export class RecallCapacity {
  static readonly LIVE_ROWS_PER_DOMAIN = 256;
  static readonly SEEDED_ROWS_TOTAL = 2_048;
  /** One domain may hold every seeded row. */
  static readonly ROWS_PER_DOMAIN = RecallCapacity.LIVE_ROWS_PER_DOMAIN + RecallCapacity.SEEDED_ROWS_TOTAL;
  static readonly ROWS_TOTAL = RecallCapacity.LIVE_ROWS_PER_DOMAIN * MEMORY_DOMAINS.length + RecallCapacity.SEEDED_ROWS_TOTAL;
}

/** Trusted caller-built scope; never derive these fields from model/user query text. */
export interface RecallScopeKey {
  readonly subjectId: string;
  readonly agentId: string;
  readonly workspaceId?: string;
  readonly authEpoch: string;
}

export interface RecallSourceReference {
  readonly kind: string;
  readonly id: string;
}

/** Immutable writer row contract consumed by this standalone, unwired reader. */
export interface AuthorizedMemoryRecord {
  readonly id: string;
  readonly revision: string;
  readonly domain: MemoryDomain;
  readonly statement: string;
  readonly priority: boolean;
  /** Canonical UTC ISO timestamp, e.g. 2026-12-12T00:00:00.000Z. */
  readonly occurredAt: string;
  readonly source: RecallSourceReference;
}

export interface AuthorizedRecallSnapshot {
  /** Scope/index generation. Opaque; compared for equality only. */
  readonly epoch: string;
  /** Complete snapshot cursor. Opaque; compared for equality only. */
  readonly watermark: string;
  /**
   * Authorized candidate set within RecallCapacity (the index rejects more). A source that windows a
   * larger domain must report it to the caller (MultiDomainObservationRecall.windowedDomains).
   */
  readonly rows: readonly AuthorizedMemoryRecord[];
}

export type AuthorizedMemoryChange =
  | { readonly cursor: string; readonly kind: 'upsert'; readonly row: AuthorizedMemoryRecord }
  | { readonly cursor: string; readonly kind: 'remove'; readonly id: string; readonly revision: string };

export interface AuthorizedRecallChangePage {
  readonly epoch: string;
  readonly from: string;
  readonly to: string;
  /** Explicit reset/gap: discard the index and request a complete snapshot. */
  readonly resetRequired?: boolean;
  /** Source guarantees these are ordered and complete over (from,to]. */
  readonly changes: readonly AuthorizedMemoryChange[];
}

export interface MemoryRevisionReference {
  readonly id: string;
  readonly revision: string;
}

export interface AuthorizedCurrentRevisions {
  readonly epoch: string;
  /** Exact revisions that remain visible in the requested scope; omitted rows are denied. */
  readonly revisions: readonly MemoryRevisionReference[];
}

/** Structural read port only; rows are pre-authorized and contain no raw transcripts. */
export interface AuthorizedMemorySource {
  snapshot(scope: RecallScopeKey, signal?: AbortSignal): Promise<AuthorizedRecallSnapshot>;
  changes(
    scope: RecallScopeKey,
    request: { readonly epoch: string; readonly after: string },
    signal?: AbortSignal,
  ): Promise<AuthorizedRecallChangePage>;
  current(
    scope: RecallScopeKey,
    request: { readonly epoch: string; readonly revisions: readonly MemoryRevisionReference[] },
    signal?: AbortSignal,
  ): Promise<AuthorizedCurrentRevisions>;
}

export interface RecallEmbedder {
  readonly modelVersion: string;
  /** The deadline signal must be honored by cancellable implementations. */
  embed(text: string, signal?: AbortSignal): Promise<ArrayLike<number>> | ArrayLike<number>;
}

export interface PreparedRecallQuery {
  readonly text: string;
  readonly terms: readonly string[];
  /** Null when embedding is unavailable; lexical retrieval remains bounded. */
  readonly vector: readonly number[] | null;
  readonly modelVersion: string;
}

/** Conversation evidence is independently authorized and never a memory domain. */
export interface AuthorizedConversationRecord {
  readonly id: string;
  readonly conversationId: string;
  readonly revision: string;
  readonly quote: string;
  readonly source: RecallSourceReference;
}

export interface ConversationRevisionReference {
  readonly id: string;
  readonly conversationId: string;
  readonly revision: string;
}

/** Bounded, scope-authorized conversation read port, separate from memory rows and old file scans. */
export interface AuthorizedConversationSource {
  search(scope: RecallScopeKey, query: PreparedRecallQuery, limit: number, signal?: AbortSignal): Promise<readonly AuthorizedConversationRecord[]>;
  current(scope: RecallScopeKey, revisions: readonly ConversationRevisionReference[], signal?: AbortSignal): Promise<readonly ConversationRevisionReference[]>;
}

export interface MemoryEvidence {
  readonly id: string;
  readonly domain: MemoryDomain;
  readonly revision: string;
  readonly score: number;
  readonly priority: boolean;
  readonly occurredAt: string;
  readonly statement: string;
  readonly source: RecallSourceReference;
}

export interface ConversationEvidence {
  readonly id: string;
  readonly conversationId: string;
  readonly revision: string;
  readonly quote: string;
  readonly source: RecallSourceReference;
}

export interface MultiDomainRecallResult {
  readonly status: 'ready' | 'empty-query' | 'unavailable';
  readonly epoch?: string;
  readonly watermark?: string;
  readonly memoryEvidence: readonly MemoryEvidence[];
  readonly conversationEvidence: readonly ConversationEvidence[];
  /** Fully escaped output; the count includes wrappers and provenance/source fields. */
  readonly rendered: string;
  readonly renderedCharacters: number;
  readonly renderedBudget: number;
}

export interface MultiDomainRecallOptions {
  /** Hard limit over the fully rendered string, including wrappers and source fields. */
  readonly renderedBudget?: number;
  readonly maxConversationCandidates?: number;
  readonly conversationBudgetShare?: number;
  readonly priorityBudgetShare?: number;
  /** Per-operation deadline for authorized sources and embedding; defaults to 500 ms and is clamped to 25–2,000 ms. */
  readonly sourceEmbedDeadlineMs?: number;
  /** Opt in to dense vectors for up to 32 changed upserts per synchronization. Defaults to lexical-only. */
  readonly maxDenseUpsertsPerSync?: number;
}
