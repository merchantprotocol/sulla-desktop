// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentContainerInventoryItem, AgentWorkspaceGitStateReading } from './AgentContainerPruneTypes';
import type { AgentWorkspaceDirectoryPort } from './GuestConversationWorkspaceRemover';

/** Why a container must be kept: proven unpushed/dirty work, or git state that cannot be proven clean. */
export type AgentContainerGitSafetyKeepReason = 'unpushed-work' | 'git-state-unknown';

export type AgentContainerGitSafetyVerdict =
  | { safe: true }
  | { safe: false; reason: AgentContainerGitSafetyKeepReason; message: string };

/** What AgentContainerRemover asks right before `docker rm -v`. */
export interface AgentContainerGitSafetyPort {
  check(container: AgentContainerInventoryItem): Promise<AgentContainerGitSafetyVerdict>;
}

export interface AgentContainerGitSafetyGateDependencies {
  directories: Pick<AgentWorkspaceDirectoryPort, 'readGitStates'>;
}

/**
 * An agent's checkout and its unpushed commits live in the container's
 * writable layer, so `docker rm -v` destroys them. A stopped container may
 * only be removed when its own git-state receipt proves every repo clean:
 * - the receipt exists, was read without error and has no error itself;
 * - it was written by THIS container (generations of one job share a
 *   persistence hash, so an older generation's receipt has been overwritten
 *   by a newer one and counts as unknown);
 * - it was written during this container's current run (checkedAt >= StartedAt);
 * - every repo has 0 dirty files and 0 unpushed commits.
 * Anything else keeps the container.
 */
export class AgentContainerGitSafetyGate implements AgentContainerGitSafetyPort {
  constructor(private readonly dependencies: AgentContainerGitSafetyGateDependencies) {}

  async check(container: AgentContainerInventoryItem): Promise<AgentContainerGitSafetyVerdict> {
    const hash = container.persistenceHash;
    const jobId = container.labels['com.sulla.job-id'];
    if (!hash) return this.unknown(container, 'container has no conversation workspace hash');
    let reading: AgentWorkspaceGitStateReading | undefined;
    try {
      reading = (await this.dependencies.directories.readGitStates([hash])).get(hash);
    } catch (error) {
      return this.unknown(container, `receipt read failed: ${ String(error) }`);
    }
    const gitState = reading?.gitState ?? null;
    if (!gitState || gitState.error || reading?.gitStateError) {
      return this.unknown(container, gitState?.error ?? reading?.gitStateError ?? 'no .workspace-git-state.json receipt');
    }
    if (gitState.containerName !== container.name) {
      return this.unknown(container, `receipt belongs to ${ gitState.containerName || 'an unnamed container' }, not this generation`);
    }
    const startedAtMs = container.startedAt ? Date.parse(container.startedAt) : Number.NaN;
    if (!Number.isFinite(startedAtMs) || startedAtMs <= 0) return this.unknown(container, 'container start time unknown');
    if (!Number.isFinite(gitState.checkedAt) || gitState.checkedAt < startedAtMs) {
      return this.unknown(container, `receipt checkedAt ${ gitState.checkedAt } is older than the container start ${ container.startedAt }`);
    }
    const unsafeRepos = gitState.repos.filter(repo => !(repo.dirtyFiles === 0 && repo.unpushedCommits === 0));
    if (!unsafeRepos.length) return { safe: true };
    const details = unsafeRepos
      .map(repo => `${ repo.path } branch ${ repo.branch ?? '(detached)' } ${ repo.unpushedCommits } unpushed commits, ${ repo.dirtyFiles } dirty files`)
      .join('; ');

    return { safe: false, reason: 'unpushed-work', message: `agent container ${ container.name } (job ${ jobId ?? 'unknown' }) has unpushed work: ${ details }` };
  }

  private unknown(container: AgentContainerInventoryItem, reason: string): AgentContainerGitSafetyVerdict {
    return {
      safe:    false,
      reason:  'git-state-unknown',
      message: `agent container ${ container.name } (job ${ container.labels['com.sulla.job-id'] ?? 'unknown' }): git state unknown (${ reason })`,
    };
  }
}
