// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import {
  V7ReplayFileSource,
  V7ReplaySourceParser,
  type ReadonlyJsonValue,
  type V7ReplaySourceSnapshot,
} from './V7ReplaySource';
import {
  V7ReplayReconciliationPlanner,
  type V7ReplayCanonicalIdentity,
  type V7ReplayPlanRow,
  type V7ReplayQuarantine,
} from './V7ReplayReconciliationPlanner';
import { V7ReplayPlanValidator } from './V7ReplayPlanValidator';
import type {
  V7ReplayReport,
  V7ReplaySink,
  V7ReplaySourceArtifact,
  V7ReplaySourceDecision,
  V7ReplaySourceMetadata,
  V7ReplayStoredRun,
} from './V7ReplaySink';

export interface V7ReplayRollbackResult {
  readonly replayId: string;
  readonly sourceSha256: string;
  readonly alreadyRolledBack: boolean;
  readonly rowsMadeIneligible: number;
  readonly rowsPreservedAsChangedOrWriterOwned: number;
  readonly rowsAlreadyAbsent: number;
}

/** Coordinates rehearsal replay without importing a database/runtime adapter. */
export class V7OfflineReplayService {
  constructor(
    private readonly sourceParser: V7ReplaySourceParser,
    private readonly planner: V7ReplayReconciliationPlanner,
    private readonly planValidator: V7ReplayPlanValidator,
    private readonly sink: V7ReplaySink
  ) {}

  async replay(sourceFile: V7ReplayFileSource, artifact?: V7ReplaySourceArtifact): Promise<V7ReplayReport> {
    if (artifact && artifact.sourceContents !== sourceFile.contents) {
      throw new Error('Replay artifact contents do not match the parsed source');
    }
    const source = this.sourceParser.parse(sourceFile);
    const reconciliation = this.planner.plan(source);
    const plan = this.planValidator.validate(reconciliation);
    const identitiesBySource = new Map<string, V7ReplayCanonicalIdentity>();
    for (const row of plan.rows) identitiesBySource.set(this.sourceRowKey(row.sourceRow), row.identity);
    for (const row of plan.duplicates) identitiesBySource.set(this.sourceRowKey(row.sourceRow), row.identity);
    for (const row of plan.quarantined) {
      if (row.identity) identitiesBySource.set(this.sourceRowKey(row.sourceRow), row.identity);
    }

    return this.sink.withSourceTransaction(source.sourceSha256, async (tx) => {
      const latest = await tx.latestRun(source.sourceSha256);
      if (latest?.state === 'completed') return this.completedReplay(latest);
      if (latest?.state === 'incomplete') {
        throw new Error(`Replay ${latest.replayId} is incomplete; refusing a second writer`);
      }
      if (latest?.state === 'rolled_back') {
        throw new Error('This source digest was rolled back; refusing to reactivate it implicitly');
      }

      const replayId = await tx.createRun(this.metadata(source, plan, sourceFile, artifact));
      let insertedRows = 0;
      let alreadyPresentRows = 0;
      let targetConflicts = 0;
      const blockedIdentities = new Map<string, string>();
      const targetConflictRows = new Map<string, V7ReplayPlanRow>();
      const existingHashes = await tx.inspectCanonicalRows(plan.rows);

      for (const row of plan.rows) {
        const existingHash = existingHashes.get(row.identity.key);
        if (existingHash !== undefined && existingHash !== row.valueSha256) {
          blockedIdentities.set(row.identity.key, 'canonical target key has different content');
          targetConflictRows.set(row.identity.key, row);
        }
      }

      const dependencyQuarantines = new Map<string, { row: V7ReplayPlanRow; reason: string }>();
      let dependenciesChanged = true;
      while (dependenciesChanged) {
        dependenciesChanged = false;
        for (const row of plan.rows) {
          if (blockedIdentities.has(row.identity.key)) continue;
          const blockedBy = this.blockedDependency(row, blockedIdentities);
          if (blockedBy) {
            blockedIdentities.set(row.identity.key, 'a source dependency conflicts with the target');
            dependencyQuarantines.set(row.identity.key, { row, reason: blockedBy });
            dependenciesChanged = true;
          }
        }
      }

      for (const row of source.rows) {
        await tx.recordSourceRow(replayId, row, identitiesBySource.get(this.sourceRowKey(row)));
      }
      for (const row of plan.quarantined) {
        await tx.quarantine(replayId, this.quarantine(row.sourceRow, row.reason, row.identity));
        await tx.recordSourceDisposition(replayId, this.disposition(row.sourceRow, 'quarantined', {
          identity: row.identity,
          reasonCode: this.reasonCode(row.reason),
        }));
      }
      for (const duplicate of plan.duplicates) {
        await tx.recordSourceDisposition(replayId, this.disposition(duplicate.sourceRow, 'identical_duplicate', {
          identity: duplicate.identity,
          retainedSourceOrdinal: duplicate.retainedSourceOrdinal,
          reasonCode: 'identical_duplicate',
        }));
      }
      for (const row of targetConflictRows.values()) {
        targetConflicts++;
        await tx.quarantine(replayId, this.quarantine(row, 'conflicting target row; existing row was not overwritten'));
        await tx.recordSourceDisposition(replayId, this.disposition(row.sourceRow, 'target_conflict', {
          identity: row.identity,
          reasonCode: 'target_conflict',
        }));
      }
      for (const { row, reason } of dependencyQuarantines.values()) {
        await tx.quarantine(replayId, this.quarantine(row, `source dependency conflicts with target: ${reason}`));
        await tx.recordSourceDisposition(replayId, this.disposition(row.sourceRow, 'dependency_quarantined', {
          identity: row.identity,
          reasonCode: 'dependency_conflict',
        }));
      }
      for (const gap of source.rows.filter((row) => row.relation === 'gaps')) {
        await tx.recordGapId(replayId, gap);
      }

      for (const row of plan.rows) {
        if (blockedIdentities.has(row.identity.key)) continue;

        const outcome = await tx.insertIfAbsent(replayId, row);
        if (outcome === 'inserted') {
          insertedRows++;
          await tx.recordSourceDisposition(replayId, this.disposition(row.sourceRow, 'inserted', { identity: row.identity }));
        } else if (outcome === 'already_present') {
          alreadyPresentRows++;
          await tx.recordSourceDisposition(replayId, this.disposition(row.sourceRow, 'already_present', { identity: row.identity }));
        } else {
          throw new Error('Target row changed after replay preflight; transaction must roll back and be retried');
        }
      }

      const quarantinedRows = plan.quarantined.length + targetConflictRows.size + dependencyQuarantines.size;

      const report = Object.freeze({
        replayId,
        sourceSha256: source.sourceSha256,
        state: 'completed' as const,
        alreadyApplied: false,
        sourceRows: source.rows.length,
        plannedRows: plan.rows.length,
        insertedRows,
        alreadyPresentRows,
        targetConflicts,
        quarantinedRows,
        identicalSourceDuplicates: plan.duplicates.length,
        gapIdsRecorded: this.uniqueGapIds(source),
        omissions: source.omissions,
      });
      await tx.completeRun(replayId, report);
      return report;
    });
  }

  async rollback(sourceSha256: string): Promise<V7ReplayRollbackResult> {
    if (!/^[a-f0-9]{64}$/.test(sourceSha256)) throw new Error('Replay source digest must be a lowercase SHA-256 hex string');
    return this.sink.withSourceTransaction(sourceSha256, async (tx) => {
      const run = await tx.latestRun(sourceSha256);
      if (!run) throw new Error('No replay run exists for this source digest');
      if (run.state === 'rolled_back') return this.rollbackResult(run, sourceSha256, true);
      if (run.state !== 'completed') throw new Error(`Replay ${run.replayId} is not complete; refusing rollback`);

      let rowsMadeIneligible = 0;
      let rowsPreservedAsChangedOrWriterOwned = 0;
      let rowsAlreadyAbsent = 0;
      for (const row of await tx.replayOwnedRows(run.replayId)) {
        const outcome = await tx.rollbackOwnedRow(run.replayId, row);
        if (outcome === 'made_ineligible') rowsMadeIneligible++;
        else if (outcome === 'already_absent') rowsAlreadyAbsent++;
        else rowsPreservedAsChangedOrWriterOwned++;
      }

      const report: V7ReplayReport = Object.freeze({
        ...(run.report ?? this.emptyReport(run.replayId, sourceSha256)),
        state: 'rolled_back',
        rollback: Object.freeze({
          rowsMadeIneligible,
          rowsPreservedAsChangedOrWriterOwned,
          rowsAlreadyAbsent,
        }),
      });
      await tx.completeRollback(run.replayId, report);
      return Object.freeze({
        replayId: run.replayId,
        sourceSha256,
        alreadyRolledBack: false,
        rowsMadeIneligible,
        rowsPreservedAsChangedOrWriterOwned,
        rowsAlreadyAbsent,
      });
    });
  }

  private metadata(
    source: V7ReplaySourceSnapshot,
    plan: ReturnType<V7ReplayPlanValidator['validate']>,
    sourceFile: V7ReplayFileSource,
    artifact?: V7ReplaySourceArtifact
  ): V7ReplaySourceMetadata {
    return Object.freeze({
      sourceLabel: source.sourceLabel,
      sourceSha256: source.sourceSha256,
      exportVersion: source.exportVersion,
      parserVersion: source.parserVersion,
      sourceRows: source.rows.length,
      plannedRows: plan.rows.length,
      quarantinedRows: plan.quarantined.length,
      omissions: source.omissions,
      ...(artifact ? { artifact: Object.freeze({ ...artifact, sourceContents: sourceFile.contents }) } : {}),
    });
  }

  private completedReplay(run: V7ReplayStoredRun): V7ReplayReport {
    if (!run.report) throw new Error(`Completed replay ${run.replayId} has no durable report`);
    return Object.freeze({ ...run.report, alreadyApplied: true });
  }

  private rollbackResult(run: V7ReplayStoredRun, sourceSha256: string, alreadyRolledBack: boolean): V7ReplayRollbackResult {
    const rollback = run.report?.rollback;
    return Object.freeze({
      replayId: run.replayId,
      sourceSha256,
      alreadyRolledBack,
      rowsMadeIneligible: rollback?.rowsMadeIneligible ?? 0,
      rowsPreservedAsChangedOrWriterOwned: rollback?.rowsPreservedAsChangedOrWriterOwned ?? 0,
      rowsAlreadyAbsent: rollback?.rowsAlreadyAbsent ?? 0,
    });
  }

  private emptyReport(replayId: string, sourceSha256: string): V7ReplayReport {
    return Object.freeze({
      replayId,
      sourceSha256,
      state: 'completed',
      alreadyApplied: false,
      sourceRows: 0,
      plannedRows: 0,
      insertedRows: 0,
      alreadyPresentRows: 0,
      targetConflicts: 0,
      quarantinedRows: 0,
      identicalSourceDuplicates: 0,
      gapIdsRecorded: 0,
      omissions: Object.freeze([]),
    });
  }

  private quarantine(
    row: V7ReplayPlanRow | V7ReplayPlanRow['sourceRow'],
    reason: string,
    identity?: V7ReplayCanonicalIdentity
  ): V7ReplayQuarantine {
    const sourceRow = 'sourceRow' in row ? row.sourceRow : row;
    const canonicalIdentity = identity ?? ('identity' in row ? row.identity : undefined);
    return Object.freeze({
      sourceRow,
      ...(canonicalIdentity ? { identity: canonicalIdentity } : {}),
      reason: this.reasonCode(reason),
    });
  }

  private disposition(
    row: V7ReplayPlanRow['sourceRow'],
    disposition: V7ReplaySourceDecision['disposition'],
    details: Omit<V7ReplaySourceDecision, 'relation' | 'sourceOrdinal' | 'disposition'> = {}
  ): V7ReplaySourceDecision {
    return Object.freeze({
      relation: row.relation,
      sourceOrdinal: row.sourceOrdinal,
      disposition,
      ...details,
    });
  }

  private sourceRowKey(row: V7ReplayPlanRow['sourceRow']): string {
    return JSON.stringify([row.relation, row.sourceOrdinal]);
  }

  private reasonCode(reason: string): string {
    if (reason.includes('duplicate JSON object keys')) return 'ambiguous_json_keys';
    if (reason.includes('lossy JSON number')) return 'unsafe_json_number';
    if (reason.includes('implicated by a malformed source row')) return 'ambiguous_identity';
    if (reason.includes('conflicting source rows share')) return 'conflicting_source_identity';
    if (reason.includes('cyclic')) return 'cyclic_lineage';
    if (reason.startsWith('missing ') || reason.includes('reference')) return 'unresolved_reference';
    if (reason.includes('malformed') || reason.includes('invalid')) return 'invalid_source_row';
    if (reason.includes('conflicting target row')) return 'target_conflict';
    return 'invalid_source_row';
  }

  private blockedDependency(row: V7ReplayPlanRow, blocked: ReadonlyMap<string, string>): string | undefined {
    for (const dependency of this.dependencies(row)) {
      const problem = blocked.get(dependency.key);
      if (problem) return `${dependency.key} (${problem})`;
    }
    return undefined;
  }

  private dependencies(row: V7ReplayPlanRow): V7ReplayCanonicalIdentity[] {
    const value = row.sourceRow.value as { readonly [key: string]: ReadonlyJsonValue };
    const refs: V7ReplayCanonicalIdentity[] = [];
    const add = (relation: V7ReplayCanonicalIdentity['relation'], components: readonly string[]): void => {
      refs.push(Object.freeze({
        relation,
        values: Object.freeze([...components]),
        fields: Object.freeze(components.length === 1 ? ['idOrSlug'] : ['composite']),
        key: JSON.stringify([relation, ...components]),
      }));
    };
    const addString = (relation: V7ReplayCanonicalIdentity['relation'], field: string): void => {
      const target = value[field];
      if (typeof target === 'string') add(relation, [target]);
    };
    const addStrings = (relation: V7ReplayCanonicalIdentity['relation'], field: string): void => {
      const targets = value[field];
      if (Array.isArray(targets)) for (const target of targets) if (typeof target === 'string') add(relation, [target]);
    };

    switch (row.sourceRow.relation) {
      case 'subjects': addString('subjects', 'parent'); break;
      case 'episodes':
        addStrings('subjects', 'keys');
        addString('episodes', 'superseded_by');
        break;
      case 'items':
        addStrings('subjects', 'scope');
        addString('items', 'supersedes');
        addString('items', 'superseded_by');
        break;
      case 'evidence':
        addString('items', 'item_id');
        addString('episodes', 'episode_id');
        break;
      case 'overviews': addString('subjects', 'subject'); break;
      case 'skills': addStrings('subjects', 'scope'); break;
      case 'gaps': break;
    }
    return refs;
  }

  private uniqueGapIds(source: V7ReplaySourceSnapshot): number {
    const ids = new Set<string>();
    for (const row of source.rows) {
      if (row.relation !== 'gaps' || !row.gapIdToken) continue;
      if (/^[1-9]\d*$/.test(row.gapIdToken)) ids.add(row.gapIdToken);
      else if (/^"[1-9]\d*"$/.test(row.gapIdToken)) ids.add(row.gapIdToken.slice(1, -1));
    }
    return ids.size;
  }
}
