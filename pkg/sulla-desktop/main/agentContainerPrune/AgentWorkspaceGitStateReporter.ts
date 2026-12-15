// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentContainerPruneLogger } from './AgentContainerPruner';
import type { AgentWorkspaceGitStateReading, AgentWorkspaceGitStateVerdict } from './AgentContainerPruneTypes';

export interface AgentWorkspaceGitStateReport {
  verdict: AgentWorkspaceGitStateVerdict;
  message: string;
}

/**
 * Logs what is about to be lost before an agent's work is deleted: unpushed commits or dirty files
 * warn, a missing or failed receipt warns as unknown, and a clean receipt is informational.
 */
export class AgentWorkspaceGitStateReporter {
  constructor(private readonly logger: AgentContainerPruneLogger) {}

  /** Logs the report: warn for unpushed or unknown, info when clean. */
  report(subject: string, jobId: string | undefined, reading: AgentWorkspaceGitStateReading | undefined): AgentWorkspaceGitStateReport {
    const report = this.describe(subject, jobId, reading);
    if (report.verdict === 'clean') this.logger.info(report.message);
    else this.logger.warn(report.message);

    return report;
  }

  /** @param subject e.g. "agent workspace <hash>" or "agent container <name>" */
  describe(subject: string, jobId: string | undefined, reading: AgentWorkspaceGitStateReading | undefined): AgentWorkspaceGitStateReport {
    const owner = `${ subject } (job ${ jobId ?? 'unknown' })`;
    const gitState = reading?.gitState ?? null;
    if (!gitState || gitState.error) {
      const reason = gitState?.error ?? reading?.gitStateError ?? 'no .workspace-git-state.json receipt';
      const message = `Removing ${ owner }: git state unknown (${ reason })`;

      return { verdict: 'unknown', message };
    }

    const unsafeRepos = gitState.repos.filter(repo => repo.dirtyFiles > 0 || repo.unpushedCommits > 0);
    if (unsafeRepos.length) {
      const details = unsafeRepos
        .map(repo => `${ repo.path } branch ${ repo.branch ?? '(detached)' } ${ repo.unpushedCommits } unpushed commits, ${ repo.dirtyFiles } dirty files`)
        .join('; ');
      const message = `Removing ${ owner } with unpushed work: ${ details }`;

      return { verdict: 'unpushed', message };
    }

    const message = `Removing ${ owner }: git state clean (${ gitState.repos.length } repos checked)`;

    return { verdict: 'clean', message };
  }
}

export type AgentWorkspaceGitStateSaveProofResult =
  | { proven: true; message: string }
  | { proven: false; reason: string; message: string };

/**
 * Decides whether a workspace's `.workspace-git-state.json` receipt proves its work is on GitHub:
 * a readable receipt without a probe error, at least one repo, every repo with zero dirty files
 * (git status --porcelain, so untracked files count), zero unpushed commits and an upstream, and
 * a checkedAt no older than the workspace's newest content modification (newestContentMtimeMs: direct
 * children only, excluding the receipt, its temp files and the directory's own mtime). Anything else
 * is not proof, including an unknown content mtime.
 */
export class AgentWorkspaceGitStateSaveProof {
  evaluate(reading: AgentWorkspaceGitStateReading | undefined, newestContentMtimeMs: number | null | undefined): AgentWorkspaceGitStateSaveProofResult {
    const gitState = reading?.gitState ?? null;
    if (!gitState) {
      return reading?.gitStateError
        ? this.notProven('unreadable', `git-state receipt unreadable (${ reading.gitStateError })`)
        : this.notProven('missing', 'no .workspace-git-state.json receipt');
    }
    if (gitState.error) return this.notProven('unknown', `git-state receipt recorded an error (${ gitState.error })`);
    if (!gitState.repos.length) return this.notProven('no-repos', 'git-state receipt lists no repos, so nothing proves the work is on GitHub');

    const dirty = gitState.repos.filter(repo => repo.dirtyFiles !== 0);
    if (dirty.length) return this.notProven('dirty', `git-state receipt has dirty or untracked files in ${ this.paths(dirty) }`);
    const unpushed = gitState.repos.filter(repo => repo.unpushedCommits !== 0);
    if (unpushed.length) return this.notProven('unpushed', `git-state receipt has unpushed commits in ${ this.paths(unpushed) }`);
    const untracked = gitState.repos.filter(repo => !repo.upstream);
    if (untracked.length) return this.notProven('no-upstream', `git-state receipt has no upstream for ${ this.paths(untracked) }`);

    const checkedAt = gitState.checkedAt;
    if (typeof newestContentMtimeMs !== 'number' || !Number.isFinite(newestContentMtimeMs) || newestContentMtimeMs <= 0) {
      return this.notProven('content-mtime-unknown', 'newest workspace content modification time is unknown');
    }
    if (typeof checkedAt !== 'number' || !Number.isFinite(checkedAt) || checkedAt <= 0 || checkedAt < newestContentMtimeMs) {
      return this.notProven('stale', `git-state receipt checkedAt ${ checkedAt } predates the newest workspace content modification ${ newestContentMtimeMs }`);
    }

    return { proven: true, message: `clean git-state receipt (${ gitState.repos.length } repos pushed, checkedAt ${ checkedAt })` };
  }

  private paths(repos: { path: string }[]): string {
    return repos.map(repo => repo.path).join(', ');
  }

  private notProven(reason: string, message: string): AgentWorkspaceGitStateSaveProofResult {
    return { proven: false, reason, message };
  }
}
