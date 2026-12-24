// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { WORKSPACE_GIT_STATE_RECEIPT_VERSION } from '@pkg/agent/services/AgentWorkspaceGitStateRecorder';

import type { AgentContainerInventoryItem, AgentWorkspaceGitStateReading } from './AgentContainerPruneTypes';
import type { AgentWorkspaceDirectoryPort } from './GuestConversationWorkspaceRemover';
import type { StoppedAgentContainerGitRoots, StoppedAgentContainerGitState, StoppedAgentContainerGitStatePort } from './StoppedAgentContainerGitStateProbe';

/** Why a container must be kept: proven unpushed/dirty work, or git state that cannot be proven clean. */
export type AgentContainerGitSafetyKeepReason = 'unpushed-work' | 'git-state-unknown' | 'recovery-backup-failed';

export type AgentContainerGitSafetyVerdict =
  /** `proof` says how the clean state was proven (receipt or offline probe); logged with the removal. */
  | { safe: true; proof?: string }
  | { safe: false; reason: AgentContainerGitSafetyKeepReason; message: string };

/** A receipt that lists only clean repositories: removal still needs the offline listing to agree. */
type CleanReceiptCandidate = { safe: 'candidate'; proof: string; repoPaths: string[] };

/** What AgentContainerRemover asks right before `docker rm -v`. */
export interface AgentContainerGitSafetyPort {
  check(container: AgentContainerInventoryItem): Promise<AgentContainerGitSafetyVerdict>;
}

export interface AgentContainerGitSafetyGateDependencies {
  directories: Pick<AgentWorkspaceDirectoryPort, 'readGitStates'>;
  /**
   * Offline look at a STOPPED container: its repository listing cross-checks a
   * clean receipt, and its full probe decides when the receipt is missing,
   * errored, stale, foreign, or did not cover every repository. Absent = no
   * container can be proven clean, so every one is kept.
   */
  stoppedProbe?: StoppedAgentContainerGitStatePort;
  /** A live container is inspected with docker exec against that ID, never via shared-hash receipts. */
  runningProbe?: Pick<import('./RunningAgentContainerGitStateProbe').RunningAgentContainerGitStateProbe, 'check'>;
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
 * - a receipt with no error, the current schema version and at least one
 *   repository, every one clean, is only a CANDIDATE proof: its scan is partial
 *   (fixed roots, depth 4). The container may only be removed on it when the
 *   offline listing (docker diff + anonymous volumes) of every repository
 *   `docker rm -v` would destroy is complete and each listed root appears in
 *   the receipt's repos. Any repository the receipt did not cover, or a listing
 *   that fails, sends the container to the full offline probe.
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
    if (container.running) {
      return this.dependencies.runningProbe
        ? this.dependencies.runningProbe.check(container)
        : this.unknown(container, 'no docker-exec Git probe is wired for a running container');
    }
    const receipt = await this.checkReceipt(container);
    // A receipt only ever KEEPS on its own (proven unpushed or dirty work); it never removes on its own.
    if (receipt.safe === false && receipt.reason !== 'git-state-unknown') return receipt;
    const probe = this.dependencies.stoppedProbe;
    let verdict: AgentContainerGitSafetyVerdict;
    if (receipt.safe === 'candidate') {
      if (!probe || container.running) return this.unknown(container, `${ receipt.proof }, but no offline listing can confirm it covered every repository`);
      verdict = await this.crossCheck(container, receipt, probe);
    } else {
      if (!probe || container.running) return receipt;
      verdict = receipt;
    }
    if (verdict.safe) return verdict;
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

  /**
   * A clean receipt only proves the repositories it scanned. Removal is allowed on it only when every
   * repository root the offline listing finds is one of the receipt's repos; otherwise `unknown`.
   */
  private async crossCheck(container: AgentContainerInventoryItem, candidate: CleanReceiptCandidate, probe: StoppedAgentContainerGitStatePort): Promise<AgentContainerGitSafetyVerdict> {
    const proof = candidate.proof;
    const covered = new Set(candidate.repoPaths.map(repoPath => this.normalize(repoPath)));
    let listing: StoppedAgentContainerGitRoots;
    try {
      listing = await probe.listGitRoots(container);
    } catch (error) {
      return this.unknown(container, `${ proof }, but the repository listing failed: ${ String(error) }`);
    }
    if (listing.state !== 'listed') return this.unknown(container, `${ proof }, but the repository listing is unknown: ${ listing.detail }`);
    const uncovered = listing.roots.filter(root => !covered.has(this.normalize(root)));
    if (uncovered.length) {
      return this.unknown(container, `${ proof }, but it did not cover ${ uncovered.length } repositories: ${ uncovered.slice(0, 5).join(', ') }`);
    }

    return { safe: true, proof: `${ proof }; covers all ${ listing.roots.length } repositories in the writable layer and anonymous volumes` };
  }

  private normalize(repoPath: string): string {
    return repoPath.length > 1 ? repoPath.replace(/\/+$/, '') : repoPath;
  }

  /** The receipt written at task close by AgentWorkspaceGitStateRecorder; see the class comment. */
  private async checkReceipt(container: AgentContainerInventoryItem): Promise<AgentContainerGitSafetyVerdict | CleanReceiptCandidate> {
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

    return { safe: 'candidate', proof: `receipt v${ gitState.version }: ${ gitState.repos.length } repositories clean`, repoPaths: gitState.repos.map(repo => repo.path) };
  }

  private unknown(container: AgentContainerInventoryItem, reason: string): AgentContainerGitSafetyVerdict {
    return {
      safe:    false,
      reason:  'git-state-unknown',
      message: `agent container ${ container.name } (job ${ container.labels['com.sulla.job-id'] ?? 'unknown' }): git state unknown (${ reason })`,
    };
  }
}
