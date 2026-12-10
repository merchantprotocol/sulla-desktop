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
