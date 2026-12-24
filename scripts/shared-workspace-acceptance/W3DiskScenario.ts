// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { AgentLoadDriver } from './AgentLoadDriver';
import type { CleanupLedger } from './CleanupLedger';
import type { DiskFloorGuard } from './DiskFloorGuard';
import type { DiskSnapshot, WorkspaceDiskProbe } from './WorkspaceDiskProbe';
import type { SharedWorkspaceSessions } from './SharedWorkspaceSessions';
import type { WorkspaceHarnessServices } from './WorkspaceHarnessServices';

export const W3_LIMIT_BYTES = 50 * 1024 * 1024;

export interface W3Result {
  pass:          boolean;
  mode:          'shared' | 'sandboxed';
  extraAgents:   number;
  limitMb:       number;
  perAgentMb:    number | null;
  before?:       DiskSnapshot;
  after?:        DiskSnapshot;
  sandbox?:      { containers: number; bytes: number };
  notes:         string[];
}

/**
 * W3: disk each extra agent on the same repo adds.
 * - shared: snapshot the workspace (root du + container layer + store
 *   volume), attach N writer worktrees through the real S1 manager and run a
 *   first command in each, snapshot again; MB per agent = delta / N.
 * - sandboxed: run N sandboxed load agents and sum their containers'
 *   writable layers (today's per-agent cost, without a clone unless the
 *   agent makes one).
 */
export class W3DiskScenario {
  constructor(
    private readonly factory: WorkspaceHarnessServices,
    private readonly sessions: SharedWorkspaceSessions,
    private readonly disk: WorkspaceDiskProbe,
    private readonly guard: DiskFloorGuard,
    private readonly ledger: CleanupLedger,
  ) {}

  async runShared(extraAgents: number, sparse: string[]): Promise<W3Result> {
    const warm = await this.factory.isWarm();
    if (!warm.warm) throw new Error(`W3 needs an already-warm workspace for ${ this.factory.repo } (${ warm.detail }); run with --warm once`);
    const services = this.factory.create();
    const workspace = await services.registry.ensure(this.factory.repo);
    const before = await this.disk.snapshot(this.factory.layout, workspace.storeVolume);
    const cleanupIds: number[] = [];
    try {
      for (let index = 0; index < extraAgents; index++) {
        if (index % 10 === 0) await this.guard.assertRoom('attach more W3 worktrees');
        const { attached, cleanupId } = await this.sessions.attach(services, workspace, this.sessions.agent(`w3-${ index }`), sparse);
        cleanupIds.push(cleanupId);
        await this.sessions.firstCommand(workspace, attached);
      }
      const after = await this.disk.snapshot(this.factory.layout, workspace.storeVolume);
      const perAgent = (after.totalBytes - before.totalBytes) / extraAgents;
      return {
        pass:        perAgent < W3_LIMIT_BYTES,
        mode:        'shared',
        extraAgents,
        limitMb:     W3_LIMIT_BYTES / 1048576,
        perAgentMb:  Math.round(perAgent / 1048576 * 10) / 10,
        before,
        after,
        notes:       [
          sparse.length ? `Sparse worktrees: ${ sparse.join(', ') }` : 'Full (non-sparse) worktrees; the README notes sulla-desktop needs sparse paths to fit 50 MB.',
          'dataDiskUsedBytes is advisory: other agents write to the same disk during the run.',
        ],
      };
    } finally {
      for (const id of cleanupIds.reverse()) await this.ledger.runOne(id);
    }
  }

  async runSandboxed(extraAgents: number, load: AgentLoadDriver, deadlineEpochSeconds: number, rampTimeoutMs: number): Promise<W3Result> {
    await this.guard.assertRoom('start sandboxed W3 agents');
    const level = await load.rampTo(extraAgents, 'sandboxed', deadlineEpochSeconds, rampTimeoutMs);
    try {
      const sandbox = await this.disk.sandboxLayers(level.jobIds);
      const perAgent = sandbox.containers ? sandbox.bytes / sandbox.containers : null;
      return {
        pass:        perAgent !== null && perAgent < W3_LIMIT_BYTES,
        mode:        'sandboxed',
        extraAgents,
        limitMb:     W3_LIMIT_BYTES / 1048576,
        perAgentMb:  perAgent === null ? null : Math.round(perAgent / 1048576 * 10) / 10,
        sandbox,
        notes:       [
          `${ level.peakActive }/${ extraAgents } sandboxed agents ran at once; ${ sandbox.containers } per-agent container(s) found by com.sulla.job-id label.`,
          'Writable layers only; a sandboxed agent that clones and installs adds its checkout (~2.3 GB for sulla-desktop) on top.',
          ...level.launchErrors.map(error => `launch error: ${ error }`),
        ],
      };
    } finally {
      await load.stopAll(level.jobIds);
    }
  }
}
