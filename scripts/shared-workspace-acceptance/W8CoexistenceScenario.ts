// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import {
  SHARED_WORKSPACES_ROOT, SHARED_WORKSPACE_CONTAINER_PREFIX, SHARED_WORKSPACE_WORKLOAD,
} from '../../pkg/sulla-desktop/agent/services/workspaces/SharedWorkspaceLayout';
import type { WorkspaceGuestCommands } from '../../pkg/sulla-desktop/agent/services/workspaces/SharedWorkspaceTypes';

import type { AgentLoadDriver } from './AgentLoadDriver';
import type { W2JoinScenario, W2Result } from './W2JoinScenario';
import type { WorkspaceHarnessServices } from './WorkspaceHarnessServices';

export interface W8Result {
  pass:             boolean;
  sandboxedAgents:  number;
  sandboxContainers: number;
  sharedJoinsWhileSandboxed: W2Result | null;
  violations:       string[];
  notes:            string[];
}

/**
 * W8: sandboxed and shared modes on one repo at the same time. Runs M
 * sandboxed load agents (spawn override `sandboxed: true`) and, while they
 * all run, does shared-workspace joins on the same repo. Passes when each
 * sandboxed job got its own `com.sulla.workload=agent` container that does
 * not mount the shared workspace root, the shared workspace container keeps
 * its own labels and stays up, and the shared joins still meet W2.
 */
export class W8CoexistenceScenario {
  constructor(
    private readonly guest: WorkspaceGuestCommands,
    private readonly factory: WorkspaceHarnessServices,
    private readonly load: AgentLoadDriver,
    private readonly w2: W2JoinScenario,
  ) {}

  async run(sandboxedAgents: number, joins: number, sparse: string[], deadlineEpochSeconds: number, rampTimeoutMs: number): Promise<W8Result> {
    const violations: string[] = [];
    const level = await this.load.rampTo(sandboxedAgents, 'sandboxed', deadlineEpochSeconds, rampTimeoutMs);
    let shared: W2Result | null = null;
    let containers = 0;
    try {
      if (!level.reached) violations.push(`only ${ level.peakActive }/${ sandboxedAgents } sandboxed agents ran at once`);
      try {
        shared = await this.w2.run(joins, sparse, 'w8');
        if (!shared.pass) violations.push('shared joins did not meet W2 while sandboxed agents ran');
      } catch (error) {
        violations.push(`shared join failed: ${ error instanceof Error ? error.message : String(error) }`);
      }
      for (const jobId of level.jobIds) {
        const names = (await this.guest.run(['docker', 'ps', '--filter', `label=com.sulla.job-id=${ jobId }`, '--format', '{{.Names}}'])).trim().split('\n').filter(Boolean);
        if (!names.length) violations.push(`sandboxed job ${ jobId } has no per-agent container (did the launch override apply?)`);
        for (const name of names) {
          containers++;
          const detail = (await this.guest.run(['docker', 'inspect', '-f', '{{index .Config.Labels "com.sulla.workload"}}|{{range .Mounts}}{{.Source}};{{end}}', name])).trim();
          const [workload, mounts] = detail.split('|');
          if (workload !== 'agent') violations.push(`${ name }: com.sulla.workload=${ workload || 'none' }, expected agent`);
          if (name.startsWith(SHARED_WORKSPACE_CONTAINER_PREFIX)) violations.push(`${ name }: sandbox container uses the shared-workspace name prefix`);
          if ((mounts ?? '').split(';').some(source => source.startsWith(SHARED_WORKSPACES_ROOT))) violations.push(`${ name }: sandbox mounts the shared workspace root`);
        }
      }
      const ws = (await this.guest.run(['docker', 'inspect', '-f', '{{.State.Running}}|{{index .Config.Labels "com.sulla.workload"}}', this.factory.layout.containerName]).catch(() => 'missing|')).trim();
      const [running, workload] = ws.split('|');
      if (running !== 'true') violations.push(`shared workspace container ${ this.factory.layout.containerName } is not running (${ running })`);
      if (workload !== SHARED_WORKSPACE_WORKLOAD) violations.push(`shared workspace container workload label is ${ workload || 'none' }`);
    } finally {
      await this.load.stopAll(level.jobIds);
    }
    return {
      pass:              violations.length === 0,
      sandboxedAgents,
      sandboxContainers: containers,
      sharedJoinsWhileSandboxed: shared,
      violations,
      notes:             level.launchErrors.map(error => `launch error: ${ error }`),
    };
  }
}
