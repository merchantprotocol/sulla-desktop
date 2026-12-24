// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { CleanupLedger } from './CleanupLedger';
import type { DiskFloorGuard } from './DiskFloorGuard';
import type { JoinEvidenceProbe } from './JoinEvidenceProbe';
import { SampleStats, type HarnessClock } from './SampleStats';
import type { SharedWorkspaceSessions } from './SharedWorkspaceSessions';
import type { WorkspaceHarnessServices } from './WorkspaceHarnessServices';

export const W2_LIMIT_MS = 5_000;

export interface JoinSample {
  ensureMs:       number;
  attachMs:       number;
  firstCommandMs: number;
  /** "join requested" (ensure called) to "first command finished in the worktree". */
  totalMs:        number;
  stateChanges:   string[];
  processOffenders: string[];
  processSamples: number;
}

export interface W2Result {
  pass:    boolean;
  limitMs: number;
  joins:   JoinSample[];
  totalMs: ReturnType<SampleStats['summary']>;
  notes:   string[];
}

/**
 * W2: a new agent joining an already-warm workspace. Times the real S1 path a
 * launcher runs for it (fresh SharedWorkspaceServices → registry.ensure fast
 * path → BranchWorktreeManager.attach on a new branch → first command via
 * `docker exec --workdir <worktree>`), and proves no clone and no install
 * happened (state fingerprint + container process watch).
 */
export class W2JoinScenario {
  constructor(
    private readonly factory: WorkspaceHarnessServices,
    private readonly sessions: SharedWorkspaceSessions,
    private readonly evidence: JoinEvidenceProbe,
    private readonly guard: DiskFloorGuard,
    private readonly ledger: CleanupLedger,
    private readonly clock: HarnessClock,
  ) {}

  async run(joins: number, sparse: string[], label = 'w2'): Promise<W2Result> {
    const warm = await this.factory.isWarm();
    if (!warm.warm) throw new Error(`W2 needs an already-warm workspace for ${ this.factory.repo } (${ warm.detail }); run with --warm once, or open the repo in a shared-mode agent first`);
    // Untimed: ensure also brings main to origin's default branch and reinstalls when its
    // lockfiles moved. Doing that once here keeps an origin move out of the join samples.
    await this.factory.create().registry.ensure(this.factory.repo);
    const samples: JoinSample[] = [];
    for (let index = 0; index < joins; index++) {
      await this.guard.assertRoom('attach another W2 worktree');
      samples.push(await this.join(`${ label }-${ index }`, sparse));
    }
    const totals = new SampleStats(samples.map(sample => sample.totalMs));
    const clean = samples.every(sample => !sample.stateChanges.length && !sample.processOffenders.length);
    return {
      pass:    samples.length > 0 && clean && (totals.max ?? Infinity) < W2_LIMIT_MS,
      limitMs: W2_LIMIT_MS,
      joins:   samples,
      totalMs: totals.summary(),
      notes:   [
        'Excludes the launcher (S2) and the GitHub fetch of GitMirrorCache; includes the ensure probe and main-is-current check, the workspace fetch from the VM mirror (WorkspaceOriginRefresher, fresh per join), the writer lease and git worktree add on a new branch.',
        sparse.length ? `Sparse worktree: ${ sparse.join(', ') }` : 'Full (non-sparse) worktree checkout.',
      ],
    };
  }

  private async join(name: string, sparse: string[]): Promise<JoinSample> {
    const layout = this.factory.layout;
    const before = await this.evidence.fingerprint(layout);
    const watch = this.evidence.watch(layout.containerName);
    let cleanupId: number | null = null;
    try {
      const t0 = this.clock.now();
      const services = this.factory.create();
      const workspace = await services.registry.ensure(this.factory.repo);
      const t1 = this.clock.now();
      const result = await this.sessions.attach(services, workspace, this.sessions.agent(name), sparse);
      cleanupId = result.cleanupId;
      const t2 = this.clock.now();
      await this.sessions.firstCommand(workspace, result.attached);
      const t3 = this.clock.now();
      const processes = await watch.stop();
      const after = await this.evidence.fingerprint(layout);
      return {
        ensureMs:         Math.round(t1 - t0),
        attachMs:         Math.round(t2 - t1),
        firstCommandMs:   Math.round(t3 - t2),
        totalMs:          Math.round(t3 - t0),
        stateChanges:     this.evidence.differences(before, after),
        processOffenders: processes.offenders,
        processSamples:   processes.samples,
      };
    } finally {
      await watch.stop();
      if (cleanupId !== null) await this.ledger.runOne(cleanupId);
    }
  }
}
