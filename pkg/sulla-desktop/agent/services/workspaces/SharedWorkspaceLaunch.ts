// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { SHARED_WORKSPACE_IMAGE_LABEL } from './EnsuredAgentImageProvider';
import { BranchWriterBusyError } from './SharedWorkspaceErrors';
import { SharedWorkspaceLayout } from './SharedWorkspaceLayout';
import {
  SHARED_WORKSPACE_PROVIDER_FILES_MOUNT, SHARED_WORKSPACE_SECRETS_MOUNT, SharedWorkspaceSession, SharedWorkspaceSessionDirectories,
} from './SharedWorkspaceSession';
import { SharedWorkspaceSessionRelease, WorkspaceDetachPolicy, type SharedWorkspaceSessionReleaseReport, type WorkspaceDetachContext } from './WorkspaceDetachPolicy';
import type { SharedWorkspaceServices } from './SharedWorkspaceServices';
import type {
  AgentImageProvider, AttachedWorktree, GuestIdentityProvider, SharedWorkspace, WorkspaceGuestCommands,
} from './SharedWorkspaceTypes';
import type { WorkspaceNeedDecision } from './WorkspaceNeedPolicy';

/** What the launcher knows about one launch when it asks to join a shared workspace. */
export interface SharedWorkspaceJoinRequest {
  jobId:     string;
  taskIndex: number;
  provider:  string;
  /** The caller's decision; anything but `shared` never joins. */
  decision:  WorkspaceNeedDecision | undefined;
  /** `AgentContainerLifecycleRun.kind`. */
  kind:      string;
  /** `AgentContainerLifecycleRun.profile`. */
  profile?:  string;
  /** Number of pinned provider CLIs (`providerCliContainerSettings().pinned.length`). */
  pinnedClis?: number;
  /** `AgentContainerLifecycleRun.workspacePath`: a seed request (a sandbox feature). */
  workspacePath?: string;
  /** `AgentContainerLifecycleRun.recoverExistingWorkspace`: re-attach the holder's own lease. */
  recoverExistingWorkspace?: boolean;
}

/** One agent's live session in a workspace container. */
export interface SharedWorkspaceJoin {
  session:   SharedWorkspaceSession;
  workspace: SharedWorkspace;
  worktree:  AttachedWorktree;
  /** The session home did not exist: provider homes start empty, so stored provider session ids must be reset. */
  homeIsNew: boolean;
  /** Env the shared package store sets at container create; sessions must not override it. */
  storeEnv:  Record<string, string>;
  /** The decision that asked for this join (for the perf line). */
  decision:  Extract<WorkspaceNeedDecision, { mode: 'shared' }>;
  /** Phase timings for the `[WorkspaceJoin]` perf line (W2). */
  timings:   { imageMs: number; ensureMs: number; checkMs: number; attachMs: number; dirsMs: number };
}

/** `joined`: run the shared path. `sandboxed`: run today's per-agent path, logging `reason`. */
export type SharedWorkspaceJoinOutcome =
  | { kind: 'joined'; join: SharedWorkspaceJoin }
  | { kind: 'sandboxed'; reason: string };

/**
 * Checks that an existing workspace container can host sessions: an image
 * whose CLI accepts `SULLA_AGENT_SESSION_DIR` (label
 * `com.sulla.agent.shared-workspace=1`; container labels include the image's),
 * and the read-only session parent binds that are only set at create. A
 * workspace container a tool created with an unlabelled image, or before the
 * launcher's create args existed, fails this and the launch runs sandboxed.
 */
export class SharedWorkspaceContainerCompatibility {
  constructor(private readonly guest: WorkspaceGuestCommands, private readonly timeoutMs = 30_000) {}

  /** `null` when the container can host sessions, else the reason it cannot. */
  async problem(containerName: string): Promise<string | null> {
    let out: string;
    try {
      out = await this.guest.run([
        'docker', 'inspect', '--format',
        `{{index .Config.Labels "${ SHARED_WORKSPACE_IMAGE_LABEL }"}}|{{range .Mounts}}{{.Destination}},{{end}}`,
        containerName,
      ], undefined, this.timeoutMs);
    } catch (error) {
      return `workspace container ${ containerName } could not be inspected: ${ (error as Error).message }`;
    }
    const [label, mounts = ''] = out.trim().split('|');
    if (label !== '1') return `workspace container ${ containerName } runs an image without ${ SHARED_WORKSPACE_IMAGE_LABEL }=1`;
    const destinations = new Set(mounts.split(',').filter(Boolean));
    for (const required of [SHARED_WORKSPACE_SECRETS_MOUNT, SHARED_WORKSPACE_PROVIDER_FILES_MOUNT]) {
      if (!destinations.has(required)) return `workspace container ${ containerName } lacks the session parent bind ${ required }`;
    }
    return null;
  }
}

/** Checks that can send a shared decision back to the sandboxed path before any guest work. */
export class SharedWorkspaceLaunchEligibility {
  /** `null` when this launch may join a shared workspace, else why it runs sandboxed. */
  problem(request: SharedWorkspaceJoinRequest): string | null {
    if (request.profile === 'subconscious-writer') return 'subconscious writers always run sandboxed';
    if (request.kind === 'standalone') return 'standalone launches always run sandboxed';
    if (request.provider === 'antigravity') return 'antigravity keeps a per-container home (not supported in shared workspaces yet)';
    if ((request.pinnedClis ?? 0) > 0) return 'pinned provider CLIs are mounted per container (not supported in shared workspaces yet)';
    if (request.workspacePath) return 'workspacePath seeding is a sandbox feature';
    return null;
  }
}

export interface SharedWorkspaceLaunchDependencies {
  /** The app's one SharedWorkspaceServices (same reset gate, ensure single-flight and fetch TTL as the tools). */
  services:      SharedWorkspaceServices;
  /** The launcher-ensured image, accepted only with the shared-workspace label (EnsuredAgentImageProvider). */
  labelledImage: AgentImageProvider;
  guest:         WorkspaceGuestCommands;
  identity:      GuestIdentityProvider;
  compatibility?: SharedWorkspaceContainerCompatibility;
  eligibility?:   SharedWorkspaceLaunchEligibility;
  directories?:   SharedWorkspaceSessionDirectories;
  release?:       SharedWorkspaceSessionRelease;
  now?:           () => number;
}

/**
 * Joins and leaves a shared workspace for one launch (S2 plan §1, §4):
 * eligibility → labelled image → `registry.ensure(repo)` → container check →
 * writer `attach` (default branch `sulla/<jobId>-t<taskIndex>`) → session
 * home/tmp dirs. Anything that makes the workspace unusable returns
 * `sandboxed` with a reason, so the launch runs exactly today's per-agent
 * path (W8). The one hard failure is another live writer on the branch
 * (`BranchWriterBusyError`): a writer is never silently attached read-only
 * or moved to a private container beside the other writer.
 *
 * `leave` never stops or removes the workspace container.
 */
export class SharedWorkspaceLaunch {
  private readonly compatibility: SharedWorkspaceContainerCompatibility;
  private readonly eligibility: SharedWorkspaceLaunchEligibility;
  private readonly directories: SharedWorkspaceSessionDirectories;
  private readonly release: SharedWorkspaceSessionRelease;
  private readonly now: () => number;

  constructor(private readonly deps: SharedWorkspaceLaunchDependencies) {
    this.compatibility = deps.compatibility ?? new SharedWorkspaceContainerCompatibility(deps.guest);
    this.eligibility = deps.eligibility ?? new SharedWorkspaceLaunchEligibility();
    this.directories = deps.directories ?? new SharedWorkspaceSessionDirectories(deps.guest, deps.identity);
    this.release = deps.release ?? new SharedWorkspaceSessionRelease({
      policy: new WorkspaceDetachPolicy(), worktrees: deps.services.worktrees, directories: this.directories,
    });
    this.now = deps.now ?? Date.now;
  }

  /** The writer branch for a launch: the requested one, else `sulla/<jobId>-t<taskIndex>`. */
  static branchFor(decision: { branch?: string }, jobId: string, taskIndex: number): string {
    const requested = typeof decision.branch === 'string' ? decision.branch.trim() : '';
    return SharedWorkspaceLayout.assertBranch(requested || `sulla/${ jobId }-t${ taskIndex }`);
  }

  async join(request: SharedWorkspaceJoinRequest): Promise<SharedWorkspaceJoinOutcome> {
    const decision = request.decision;
    if (decision?.mode !== 'shared') return { kind: 'sandboxed', reason: `mode=${ decision?.mode ?? 'sandboxed' }` };
    const ineligible = this.eligibility.problem(request);
    if (ineligible) return { kind: 'sandboxed', reason: ineligible };
    let layout: SharedWorkspaceLayout;
    let branch: string;
    let session: SharedWorkspaceSession;
    try {
      layout = SharedWorkspaceLayout.forRepo(decision.repo);
      branch = SharedWorkspaceLaunch.branchFor(decision, request.jobId, request.taskIndex);
      session = SharedWorkspaceSession.for(layout, request.jobId, request.taskIndex);
    } catch (error) {
      return { kind: 'sandboxed', reason: `invalid shared workspace request: ${ (error as Error).message }` };
    }
    const services = this.deps.services;
    if (services.gate.isResetting(layout.repo)) return { kind: 'sandboxed', reason: `workspace ${ layout.repo } is being reset` };
    const timings = { imageMs: 0, ensureMs: 0, checkMs: 0, attachMs: 0, dirsMs: 0 };
    const timed = async <T>(name: keyof typeof timings, operation: () => Promise<T>): Promise<T> => {
      const startedAt = this.now();
      try {
        return await operation();
      } finally {
        timings[name] = this.now() - startedAt;
      }
    };

    try {
      await timed('imageMs', () => this.deps.labelledImage.image());
    } catch (error) {
      return { kind: 'sandboxed', reason: (error as Error).message };
    }
    let workspace: SharedWorkspace;
    try {
      workspace = await timed('ensureMs', () => services.registry.ensure(layout.repo));
    } catch (error) {
      return { kind: 'sandboxed', reason: `workspace ${ layout.repo } could not be ensured: ${ (error as Error).message }` };
    }
    const incompatible = await timed('checkMs', () => this.compatibility.problem(workspace.containerName));
    if (incompatible) return { kind: 'sandboxed', reason: incompatible };
    let worktree: AttachedWorktree;
    try {
      worktree = await timed('attachMs', () => services.worktrees.attach(workspace, branch, session.holderId));
    } catch (error) {
      if (error instanceof BranchWriterBusyError) throw error;
      return { kind: 'sandboxed', reason: `branch ${ branch } could not be attached: ${ (error as Error).message }` };
    }
    let homeIsNew: boolean;
    try {
      ({ homeIsNew } = await timed('dirsMs', () => this.directories.prepare(session)));
    } catch (error) {
      // A fresh attach is undone (detach keeps unpushed/dirty work); a resume keeps its lease for the next wake.
      if (!request.recoverExistingWorkspace) await services.worktrees.detach(session.holderId).catch(() => undefined);
      return { kind: 'sandboxed', reason: `session dirs for ${ session.sessionId } could not be created: ${ (error as Error).message }` };
    }
    return { kind: 'joined', join: { session, workspace, worktree, homeIsNew, storeEnv: services.store.environment(), decision, timings } };
  }

  /** The workspace half of a session close (keep or detach); never touches the workspace container. */
  async leave(join: SharedWorkspaceJoin, reason: string | null | undefined, context: WorkspaceDetachContext = {}): Promise<SharedWorkspaceSessionReleaseReport> {
    return this.release.release(join.session, reason, context);
  }
}
