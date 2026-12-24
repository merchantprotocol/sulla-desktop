// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { SharedWorkspaceServices } from '../../pkg/sulla-desktop/agent/services/workspaces/SharedWorkspaceServices';
import type { SharedWorkspace } from '../../pkg/sulla-desktop/agent/services/workspaces/SharedWorkspaceTypes';
import { WorkspaceContainerShell } from '../../pkg/sulla-desktop/agent/services/workspaces/WorkspaceContainerShell';

import type { CleanupLedger } from './CleanupLedger';
import type { LocalGuestCommands } from './LocalGuestCommands';
import type { WorkspaceHarnessServices } from './WorkspaceHarnessServices';

export const HARNESS_BRANCH_PREFIX = 'sulla-acceptance/';

export interface SyntheticAgent {
  jobId:  string;
  branch: string;
}

export interface AttachedAgent extends SyntheticAgent {
  path: string;
}

/**
 * A "direct shared-workspace session": what the S2 launcher will do for a new
 * agent, done with the real S1 classes. Each synthetic agent gets its own job
 * id and its own `sulla-acceptance/<run>/<name>` branch, and its cleanup
 * (forced detach + delete of that harness-only branch ref) is registered
 * before the attach starts, so a failure mid-attach is cleaned too.
 */
export class SharedWorkspaceSessions {
  private readonly shell: WorkspaceContainerShell;

  constructor(
    private readonly factory: WorkspaceHarnessServices,
    guest: LocalGuestCommands,
    private readonly ledger: CleanupLedger,
    private readonly runToken: string,
  ) {
    this.shell = new WorkspaceContainerShell(guest);
  }

  agent(name: string): SyntheticAgent {
    return { jobId: `sulla-acceptance-${ this.runToken }-${ name }`, branch: `${ HARNESS_BRANCH_PREFIX }${ this.runToken }/${ name }` };
  }

  /** Registers cleanup, then attaches a writer worktree. Returns the ledger id so callers can clean early. */
  async attach(services: SharedWorkspaceServices, workspace: SharedWorkspace, agent: SyntheticAgent, sparse: string[]): Promise<{ attached: AttachedAgent; cleanupId: number }> {
    const cleanupId = this.ledger.add(`detach ${ agent.jobId } and delete ${ agent.branch }`, () => this.remove(services, workspace, agent));
    const worktree = await services.worktrees.attach(workspace, agent.branch, agent.jobId, sparse.length ? { sparse } : {});
    return { attached: { ...agent, path: worktree.path }, cleanupId };
  }

  /** The agent's first command, run in its worktree the way an agent shell would (`docker exec --workdir`). */
  async firstCommand(workspace: SharedWorkspace, attached: AttachedAgent): Promise<string> {
    return (await this.shell.script(workspace.containerName, 'sulla-acceptance-first-command', 'git rev-parse --show-toplevel && git status --short | wc -l', [], { cwd: attached.path })).trim();
  }

  private async remove(services: SharedWorkspaceServices, workspace: SharedWorkspace, agent: SyntheticAgent): Promise<void> {
    if (!agent.branch.startsWith(HARNESS_BRANCH_PREFIX)) throw new Error(`Refusing to delete non-harness branch ${ agent.branch }`);
    await services.worktrees.detach(agent.jobId, { force: true });
    const layout = this.factory.layout;
    // A reader of the reset gate like every other workspace change, so a reset never runs under it.
    await services.gate.withReader(layout.repo, () => this.shell.script(workspace.containerName, 'sulla-acceptance-branch-delete', [
      'main="$1"; branch="$2"',
      'if git -C "$main" show-ref --verify --quiet "refs/heads/$branch"; then git -C "$main" branch -D -- "$branch" >/dev/null; fi',
      'git -C "$main" worktree prune',
    ].join('\n'), [workspace.checkoutPath, agent.branch], { lock: { path: layout.gitLock, mode: 'exclusive', waitSeconds: 120 } }));
  }
}
