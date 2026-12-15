// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import path from 'node:path';

import type { AgentContainerPruneLogger } from './AgentContainerPruner';
import type {
  AgentWorkspaceDirectoryListing,
  AgentWorkspaceGitStateReading,
  AgentWorkspaceGitStateVerdict,
  AgentWorkspaceShallowEntry,
} from './AgentContainerPruneTypes';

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

export type AgentWorkspaceGitStateProofInput = AgentWorkspaceGitStateReading & Partial<Pick<AgentWorkspaceDirectoryListing, 'hash' | 'shallowEntries'>>;

export type AgentWorkspaceGitStateSaveProofResult =
  | { proven: true; message: string }
  | { proven: false; reason: string; message: string };

/**
 * Evaluates whether a workspace's `.workspace-git-state.json` receipt appears clean and complete
 * enough for diagnostics. Receipt evidence is never deletion authority because it cannot establish
 * that the recorded commits still exist on GitHub:
 * a readable receipt without a probe error, at least one repo, every repo with zero dirty files
 * (git status --porcelain, so untracked files count), zero unpushed commits and an upstream, and
 * a checkedAt no older than the workspace's newest content modification (newestContentMtimeMs: direct
 * children only, excluding the receipt, its temp files and the directory's own mtime).
 *
 * The receipt only covers git repos, so every remaining entry of the workspace directory must be
 * covered too: either Sulla runtime state (the provider session homes under `home/`, the launch
 * lease and provider layout markers) or the root of a repo the receipt lists, at the top level or
 * under the legacy bind-mounted `workspace/`. Anything else, or an unknown content mtime or entry
 * list, is not proof.
 */
export class AgentWorkspaceGitStateSaveProof {
  /** Sulla-written runtime state that is not user work and is recreated on the next launch. */
  private static readonly RUNTIME_DIRECTORIES: ReadonlySet<string> = new Set(['home', 'home/claude', 'home/codex', 'home/antigravity']);
  private static readonly RUNTIME_FILE = /^(?:\.launch-lease|\.provider-workspace-layout-[0-9a-f]{32}\.marker)$/;
  private static readonly LEGACY_WORKSPACE = 'workspace';

  /** @param conversationsRoot guest directory holding `<hash>/` workspaces; receipt repo paths are relative to `<root>/<hash>`. */
  constructor(private readonly conversationsRoot: string) {}

  evaluate(listing: AgentWorkspaceGitStateProofInput | undefined, newestContentMtimeMs: number | null | undefined): AgentWorkspaceGitStateSaveProofResult {
    const gitState = listing?.gitState ?? null;
    if (!gitState) {
      return listing?.gitStateError
        ? this.notProven('unreadable', `git-state receipt unreadable (${ listing.gitStateError })`)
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

    const entries = listing?.shallowEntries;
    if (!Array.isArray(entries) || typeof listing?.hash !== 'string' || !listing.hash) {
      return this.notProven('entries-unknown', 'workspace entries are unknown, so the receipt cannot cover them');
    }
    const repoRoots = this.listedRepoRoots(listing.hash, gitState.repos);
    const uncovered = entries.filter(entry => !this.covered(entry, repoRoots)).map(entry => entry.path);
    if (uncovered.length) {
      return this.notProven('uncovered-entries', `workspace holds entries the git-state receipt does not cover: ${ uncovered.slice(0, 5).join(', ') }${ uncovered.length > 5 ? ` (+${ uncovered.length - 5 } more)` : '' }`);
    }

    return { proven: true, message: `clean git-state receipt (${ gitState.repos.length } repos pushed, checkedAt ${ checkedAt })` };
  }

  /** Listed repo paths inside this workspace directory, relative to it; repos elsewhere (container-local, /tmp) are dropped. */
  private listedRepoRoots(hash: string, repos: { path: string }[]): Set<string> {
    const base = `${ path.posix.normalize(`${ this.conversationsRoot }/${ hash }`).replace(/\/+$/, '') }/`;
    const roots = new Set<string>();
    for (const repo of repos) {
      if (typeof repo.path !== 'string' || !repo.path.startsWith('/')) continue;
      const normalized = path.posix.normalize(repo.path).replace(/\/+$/, '');
      if (normalized.startsWith(base) && normalized.length > base.length) roots.add(normalized.slice(base.length));
    }

    return roots;
  }

  private covered(entry: AgentWorkspaceShallowEntry, repoRoots: Set<string>): boolean {
    if (!entry.directory) return AgentWorkspaceGitStateSaveProof.RUNTIME_FILE.test(entry.path);
    if (AgentWorkspaceGitStateSaveProof.RUNTIME_DIRECTORIES.has(entry.path)) return true;
    // The legacy bind-mounted workspace is covered when each of its children (listed separately) is.
    if (entry.path === AgentWorkspaceGitStateSaveProof.LEGACY_WORKSPACE) return true;
    const depth = entry.path.split('/').length;
    const topLevel = depth === 1;
    const legacyChild = depth === 2 && entry.path.startsWith(`${ AgentWorkspaceGitStateSaveProof.LEGACY_WORKSPACE }/`);

    return (topLevel || legacyChild) && repoRoots.has(entry.path);
  }

  private paths(repos: { path: string }[]): string {
    return repos.map(repo => repo.path).join(', ');
  }

  private notProven(reason: string, message: string): AgentWorkspaceGitStateSaveProofResult {
    return { proven: false, reason, message };
  }
}
