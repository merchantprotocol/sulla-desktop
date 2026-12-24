// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { GuestRuntimeIdentity } from '../GuestRuntimeTransport';

/**
 * Runs one bounded command in the Sulla guest VM (the `sulla-runtime exec --`
 * channel). `GuestRuntimeWorkspaceCommands` adapts the existing `runGuest`
 * helper; tests pass a fake.
 */
export interface WorkspaceGuestCommands {
  run(args: string[], input?: string | Buffer, timeoutMs?: number): Promise<string>;
}

/**
 * Resolves the agent image for a workspace container: the same image the
 * per-agent launcher ensures (see EnsuredAgentImageProvider). May throw
 * SharedWorkspaceImageUnsupportedError; the launch then runs sandboxed.
 */
export interface AgentImageProvider {
  image(): Promise<string>;
}

/** The guest login identity every workspace process runs as. */
export interface GuestIdentityProvider {
  identity(): Promise<GuestRuntimeIdentity>;
}

/**
 * Answers whether a writer-lease holder still exists; a lease of a dead
 * holder is stale. Launches hold leases as `<jobId>#<taskIndex>`
 * (SharedWorkspaceSession.holderId); a bare job id means the whole job.
 */
export interface JobLivenessProbe {
  isJobAlive(holderId: string): Promise<boolean>;
}

/** Token-free VM mirror of a GitHub repo (see gitCache/GitMirrorCache). Returns the guest mirror path. */
export interface WorkspaceMirrorSource {
  ensure(owner: string, repo: string): Promise<string>;
}

/** One long-lived per-repo workspace: a container, one main checkout, one install. */
export interface SharedWorkspace {
  /** Normalized `owner/name`, lower case. */
  repo:          string;
  containerName: string;
  /** Main checkout (detached at the default branch); worktrees live in its sibling `wt/`. */
  checkoutPath:  string;
  /** Named Docker volume holding the shared package caches. */
  storeVolume:   string;
}

/**
 * How a worktree got its node_modules: symlinks into the main install
 * (lockfiles match), its own earlier install (still matching), or a fresh
 * install because its lockfiles differ from the main checkout's.
 */
export type WorktreeDependencies = 'shared' | 'own-install' | 'installed';

/**
 * Local branch vs `origin/<branch>` at attach: `fast-forwarded` (local was
 * behind and moved), `diverged` (both have commits; left alone), `ahead`
 * (unpushed local commits), `current`, `from-origin` (new local branch
 * tracking origin), `new` (not on origin).
 */
export type BranchOriginSync = 'current' | 'fast-forwarded' | 'ahead' | 'diverged' | 'behind' | 'from-origin' | 'new';

/** A branch worktree an agent works in. */
export interface AttachedWorktree {
  workspace:     SharedWorkspace;
  branch:        string;
  path:          string;
  readOnly:      boolean;
  dependencies?: WorktreeDependencies;
  /** Writer attach only. `behind` = a resumed worktree origin is ahead of (not moved: it may hold uncommitted work). */
  originSync?:   BranchOriginSync;
}

/** Contents of a branch writer lease file. */
export interface WriterLease {
  jobId:      string;
  instance:   string;
  branch:     string;
  acquiredAt: number;
}

/** What a worktree holds that GitHub does not. */
export interface WorktreeLocalState {
  branch:          string;
  path:            string;
  /** Commits on the branch that are not on any origin ref the mirror knows. */
  unpushedCommits: number;
  /** Uncommitted tracked changes or untracked files. */
  dirty:           boolean;
  /**
   * `inspected`: the counts above are real. `missing`: the directory does not
   * exist (nothing to lose). `unknown`: git could not read it (container
   * down, broken worktree): treat as holding local work; never delete it.
   */
  condition:       'inspected' | 'missing' | 'unknown';
}

export interface DetachReport {
  jobId:    string;
  branch:   string;
  path:     string;
  removed:  boolean;
  /** Set when the worktree was kept (or removed under force) with local-only work. */
  localState: WorktreeLocalState;
}
