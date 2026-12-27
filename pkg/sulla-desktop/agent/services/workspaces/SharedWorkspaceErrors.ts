// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Another live agent job already holds the writer lease on this branch. */
export class BranchWriterBusyError extends Error {
  constructor(readonly repo: string, readonly branch: string, readonly holderJobId: string) {
    super(`Branch ${ branch } of ${ repo } already has a writer (job ${ holderJobId }). Attach read-only, or pick another branch.`);
    this.name = 'BranchWriterBusyError';
  }
}

/** Package installs are paused because the guest disk is nearly full. */
export class WorkspaceInstallPausedError extends Error {
  constructor(readonly freeBytes: number, readonly requiredBytes: number) {
    super(`Package installs are paused: the Sulla VM has ${ Math.floor(freeBytes / 1024 / 1024) } MB free and installs need at least ${ Math.floor(requiredBytes / 1024 / 1024) } MB. Free up space in the Sulla VM (old agent workspaces, Docker images) and try again.`);
    this.name = 'WorkspaceInstallPausedError';
  }
}

/** A guest lock could not be taken within its wait bound. */
export class WorkspaceLockTimeoutError extends Error {
  constructor(readonly lockPath: string, readonly waitSeconds: number) {
    super(`Timed out after ${ waitSeconds }s waiting for workspace lock ${ lockPath }`);
    this.name = 'WorkspaceLockTimeoutError';
  }
}

/** A workspace command ran past its in-container deadline and was killed (with its whole process group). */
export class WorkspaceCommandTimeoutError extends Error {
  constructor(readonly label: string, readonly seconds: number) {
    super(`Workspace command ${ label } ran longer than ${ seconds }s and was stopped inside the container`);
    this.name = 'WorkspaceCommandTimeoutError';
  }
}

/**
 * A reset refused to start because the agent image for the rebuilt container
 * could not be resolved (not pulled/built yet, or missing the shared-workspace
 * label). Nothing was removed, wiped or bundled; the workspace is untouched.
 */
export class WorkspaceResetImageUnavailableError extends Error {
  constructor(readonly repo: string, readonly imageError: unknown) {
    super(`Reset of ${ repo } did not start: the agent image for the rebuilt workspace is unavailable (${ imageError instanceof Error ? imageError.message : String(imageError) }). Nothing was removed or wiped; try again once the agent image is ready.`);
    this.name = 'WorkspaceResetImageUnavailableError';
  }
}

/**
 * run_branch_tests refused a command that would write to the tree it runs
 * in (the writer's live worktree, or the shared packages): an install or a
 * snapshot update. Nothing ran.
 */
export class BranchTestCommandRefusedError extends Error {
  constructor(readonly command: string, readonly detail: string) {
    super(`run_branch_tests refused "${ command }": ${ detail }. The command runs against the worker's own tree and must not write to it; run read-only test commands only (installs and snapshot updates belong to the worker).`);
    this.name = 'BranchTestCommandRefusedError';
  }
}

/** The same job task already has a live session in this workspace; a second one would share its worktree, lease and home. */
export class SharedWorkspaceSessionBusyError extends Error {
  constructor(readonly holderId: string, readonly containerName: string) {
    super(`Job task ${ holderId } already has a live session in ${ containerName }; close it before starting another.`);
    this.name = 'SharedWorkspaceSessionBusyError';
  }
}
