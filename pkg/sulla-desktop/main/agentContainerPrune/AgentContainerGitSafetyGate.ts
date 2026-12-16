// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { WORKSPACE_GIT_STATE_RECEIPT_VERSION } from '@pkg/agent/services/AgentWorkspaceGitStateRecorder';

import type { AgentContainerInventoryItem, AgentWorkspaceGitStateReading } from './AgentContainerPruneTypes';
import type { AgentWorkspaceDirectoryPort } from './GuestConversationWorkspaceRemover';
import type { StoppedAgentContainerGitState, StoppedAgentContainerGitStatePort } from './StoppedAgentContainerGitStateProbe';

/** Why a container must be kept: proven unpushed/dirty work, or git state that cannot be proven clean. */
export type AgentContainerGitSafetyKeepReason = 'unpushed-work' | 'git-state-unknown';

export type AgentContainerGitSafetyVerdict =
  /** `proof` says how the clean state was proven (receipt or offline probe); logged with the removal. */
  | { safe: true; proof?: string }
  | { safe: false; reason: AgentContainerGitSafetyKeepReason; message: string };

/** What AgentContainerRemover asks right before `docker rm -v`. */
export interface AgentContainerGitSafetyPort {
  check(container: AgentContainerInventoryItem): Promise<AgentContainerGitSafetyVerdict>;
}

export interface AgentContainerGitSafetyGateDependencies {
  directories: Pick<AgentWorkspaceDirectoryPort, 'readGitStates'>;
  /**
   * Offline proof for a STOPPED container whose receipt cannot prove it clean
   * (missing, errored, stale, or written for another generation). Absent =
   * such containers stay unknown and are kept.
   */
  stoppedProbe?: StoppedAgentContainerGitStatePort;
}

/**
 * An agent's checkout and its unpushed commits live in the container's
 * writable layer, so `docker rm -v` destroys them. A stopped container may
 * only be removed with positive proof that nothing unpushed would be lost.
 *
 * The git-state receipt written at task close is read first. It is only used
 * when it was written by THIS container (generations of one job share a
 * persistence hash, so an older generation's receipt has been overwritten) and
 * during this container's current run (checkedAt >= StartedAt). Then:
 * - any repo with dirty files or unpushed commits/stashes keeps the container
 *   as `unpushed-work`, whatever else the receipt says; nothing overrides that;
 * - the receipt alone proves the container clean only when it has no error,
 *   carries the current schema version, and lists at least one repository,
 *   every one clean.
 * A receipt that lists ZERO repositories is never proof on its own: an older
 * recorder scanned a VM path that does not exist inside container-local
 * agents and reported "0 repositories" while the agent's real checkout sat in
 * /workspace/sulla-agents/<hash>. Such receipts, receipts from an older schema
 * version, errored, stale, missing or foreign receipts are all "unknown", and
 * for a STOPPED container the offline probe (docker diff, anonymous volumes,
 * sandboxed git) decides: only its proven-clean answer allows removal.
 * Anything else keeps the container.
 */
export class AgentContainerGitSafetyGate implements AgentContainerGitSafetyPort {
  constructor(
    private readonly dependencies: AgentContainerGitSafetyGateDependencies,
    private readonly receiptVersion: number = WORKSPACE_GIT_STATE_RECEIPT_VERSION,
  ) {}

  async check(container: AgentContainerInventoryItem): Promise<AgentContainerGitSafetyVerdict> {
    const verdict = await this.checkReceipt(container);
    if (verdict.safe || verdict.reason !== 'git-state-unknown') return verdict;
    const probe = this.dependencies.stoppedProbe;
    if (!probe || container.running) return verdict;
    let offline: StoppedAgentContainerGitState;
    try {
      offline = await probe.probe(container);
    } catch (error) {
      return { ...verdict, message: `${ verdict.message }; offline probe failed: ${ String(error) }` };
    }
    if (offline.state === 'clean') return { safe: true, proof: `offline probe: ${ offline.detail }` };
    if (offline.state === 'unpushed-work') {
      return { safe: false, reason: 'unpushed-work', message: `agent container ${ container.name } (job ${ container.labels['com.sulla.job-id'] ?? 'unknown' }) has unpushed work (offline probe): ${ offline.detail }` };
    }

    return { ...verdict, message: `${ verdict.message }; offline probe: ${ offline.detail }` };
  }

  /** The receipt written at task close by AgentWorkspaceGitStateRecorder; see the class comment. */
  private async checkReceipt(container: AgentContainerInventoryItem): Promise<AgentContainerGitSafetyVerdict> {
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
    if (!gitState) return this.unknown(container, reading?.gitStateError ?? 'no .workspace-git-state.json receipt');
    if (gitState.containerName !== container.name) {
      return this.unknown(container, `receipt belongs to ${ gitState.containerName || 'an unnamed container' }, not this generation`);
    }
    const startedAtMs = container.startedAt ? Date.parse(container.startedAt) : Number.NaN;
    if (!Number.isFinite(startedAtMs) || startedAtMs <= 0) return this.unknown(container, 'container start time unknown');
    if (!Number.isFinite(gitState.checkedAt) || gitState.checkedAt < startedAtMs) {
      return this.unknown(container, `receipt checkedAt ${ gitState.checkedAt } is older than the container start ${ container.startedAt }`);
    }
    // Proven work in this run's receipt always keeps the container, even when the receipt is also errored or old-schema.
    const unsafeRepos = gitState.repos.filter(repo => repo.dirtyFiles > 0 || repo.unpushedCommits > 0);
    if (unsafeRepos.length) {
      const details = unsafeRepos
        .map(repo => `${ repo.path } branch ${ repo.branch ?? '(detached)' } ${ repo.unpushedCommits } unpushed commits, ${ repo.dirtyFiles } dirty files`)
        .join('; ');

      return { safe: false, reason: 'unpushed-work', message: `agent container ${ container.name } (job ${ jobId ?? 'unknown' }) has unpushed work: ${ details }` };
    }
    if (gitState.error || reading?.gitStateError) return this.unknown(container, gitState.error ?? reading?.gitStateError ?? 'receipt error');
    if (gitState.version !== this.receiptVersion) {
      return this.unknown(container, `receipt schema version ${ gitState.version } is not the current version ${ this.receiptVersion }`);
    }
    if (!gitState.repos.length) return this.unknown(container, 'receipt lists no repositories, which alone does not prove the checkout is gone');
    if (gitState.repos.some(repo => repo.dirtyFiles !== 0 || repo.unpushedCommits !== 0)) {
      return this.unknown(container, 'receipt has repositories whose git counts are unreadable');
    }

    return { safe: true, proof: `receipt v${ gitState.version }: ${ gitState.repos.length } repositories clean` };
  }

  private unknown(container: AgentContainerInventoryItem, reason: string): AgentContainerGitSafetyVerdict {
    return {
      safe:    false,
      reason:  'git-state-unknown',
      message: `agent container ${ container.name } (job ${ container.labels['com.sulla.job-id'] ?? 'unknown' }): git state unknown (${ reason })`,
    };
  }
}
