// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { V7ReplayPlanRow, V7ReplayQuarantine } from './V7ReplayReconciliationPlanner';
import type { V7ReplayRawRow, V7ReplaySourceSnapshot } from './V7ReplaySource';

export interface V7ReplayReport {
  readonly replayId: string;
  readonly sourceSha256: string;
  readonly state: 'completed' | 'rolled_back';
  readonly alreadyApplied: boolean;
  readonly sourceRows: number;
  readonly plannedRows: number;
  readonly insertedRows: number;
  readonly alreadyPresentRows: number;
  readonly targetConflicts: number;
  readonly quarantinedRows: number;
  readonly identicalSourceDuplicates: number;
  readonly gapIdsRecorded: number;
  readonly omissions: V7ReplaySourceSnapshot['omissions'];
  readonly rollback?: Readonly<{
    rowsMadeIneligible: number;
    rowsPreservedAsChangedOrWriterOwned: number;
    rowsAlreadyAbsent: number;
  }>;
}

export interface V7ReplaySourceMetadata {
  readonly sourceLabel: string;
  readonly sourceSha256: string;
  readonly exportVersion: number;
  readonly parserVersion: number;
  readonly sourceRows: number;
  readonly plannedRows: number;
  readonly quarantinedRows: number;
  readonly omissions: V7ReplaySourceSnapshot['omissions'];
  readonly artifact?: V7ReplaySourceArtifact;
}

/**
 * Exact bytes admitted by the synthetic fixture reader. The journal sink
 * requires this proof; abstract test sinks may omit it.
 */
export interface V7ReplaySourceArtifact {
  readonly profile: 'synthetic';
  readonly manifestVersion: 1;
  readonly manifestSha256: string;
  readonly manifestContents: string;
  readonly sourceByteLength: number;
  readonly sourceContents: string;
}

export interface V7ReplayStoredRun {
  readonly replayId: string;
  readonly state: 'completed' | 'rolled_back' | 'incomplete';
  readonly report?: V7ReplayReport;
}

export interface V7ReplayOwnedRow {
  readonly identity: V7ReplayPlanRow['identity'];
  readonly valueSha256: string;
  readonly incarnationId: string;
  readonly generation: number;
  readonly rowVersion: number;
  readonly wasEligible: true;
}

export interface V7ReplaySourceDecision {
  readonly relation: V7ReplayRawRow['relation'];
  readonly sourceOrdinal: number;
  readonly disposition:
    | 'planned'
    | 'identical_duplicate'
    | 'quarantined'
    | 'target_conflict'
    | 'dependency_quarantined'
    | 'inserted'
    | 'already_present';
  readonly identity?: V7ReplayPlanRow['identity'];
  readonly reasonCode?: string;
  readonly retainedSourceOrdinal?: number;
}

export type V7ReplayInsertOutcome = 'inserted' | 'already_present' | 'conflict';
export type V7ReplayRollbackOutcome = 'made_ineligible' | 'already_absent' | 'changed_or_writer_owned';

/**
 * Injected persistence boundary. Implementations must keep source transactions
 * isolated from live v7, writer, pack and MemorySyncV1 paths.
 */
export interface V7ReplaySink {
  /** Serialize this source digest and commit/rollback the whole callback atomically. */
  withSourceTransaction<T>(sourceSha256: string, operation: (tx: V7ReplayTransaction) => Promise<T>): Promise<T>;
}

/** Transaction-scoped primitives required by the replay coordinator. */
export interface V7ReplayTransaction {
  /** Return the latest run for this digest, if one has already been committed. */
  latestRun(sourceSha256: string): Promise<V7ReplayStoredRun | undefined>;
  /** Create a run only when no committed run exists; rollback requires explicit reactivation policy. */
  createRun(metadata: V7ReplaySourceMetadata): Promise<string>;
  /** Existing hashes use sorted-key canonical JSON; implementations must read them in this transaction. */
  inspectCanonicalRows(rows: readonly V7ReplayPlanRow[]): Promise<ReadonlyMap<string, string>>;
  /** Persist every original row token, including duplicates and quarantined rows. */
  recordSourceRow(replayId: string, row: V7ReplayRawRow, identity?: V7ReplayPlanRow['identity']): Promise<void>;
  /** Persist the final disposition of every exact source row token. */
  recordSourceDisposition(replayId: string, decision: V7ReplaySourceDecision): Promise<void>;
  /**
   * Insert only when the canonical key is absent; never update an existing
   * writer-owned row. Return already_present only for an equal value without
   * claiming replay ownership. On insertion, record ownership atomically;
   * recordSourceRow retains the source token separately from target data.
   */
  insertIfAbsent(replayId: string, row: V7ReplayPlanRow): Promise<V7ReplayInsertOutcome>;
  /** Preserve the exact source row and reason in the run's quarantine ledger. */
  quarantine(replayId: string, row: V7ReplayQuarantine): Promise<void>;
  /** Record the source gap row/ID even if the target row is quarantined. */
  recordGapId(replayId: string, row: V7ReplayRawRow): Promise<void>;
  completeRun(replayId: string, report: V7ReplayReport): Promise<void>;
  /** List rows owned by exactly this replay generation, not all source-equal rows. */
  replayOwnedRows(replayId: string): Promise<readonly V7ReplayOwnedRow[]>;
  /**
   * Make a row ineligible only if this exact run still owns it and its value
   * hash is unchanged. Preserve it if a writer-origin touch/ownership marker
   * exists, even when that write left the value hash unchanged.
   */
  rollbackOwnedRow(replayId: string, row: V7ReplayOwnedRow): Promise<V7ReplayRollbackOutcome>;
  completeRollback(replayId: string, report: V7ReplayReport): Promise<void>;
}
