// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { SHARED_WORKSPACE_IMAGE_LABEL } from './EnsuredAgentImageProvider';
import type { AgentWorkspaceGitStateSummary } from '../AgentWorkspaceGitStateRecorder';
import { BranchWriterBusyError } from './SharedWorkspaceErrors';
import { SharedWorkspaceLayout } from './SharedWorkspaceLayout';
import { SharedWorkspaceLiveSessions } from './SharedWorkspaceLiveSessions';
import { StaleWorkspaceContainerRecycler } from './StaleWorkspaceContainerRecycler';
import {
  SHARED_WORKSPACE_PROVIDER_FILES_MOUNT, SHARED_WORKSPACE_SECRETS_MOUNT, SharedWorkspaceSession, SharedWorkspaceSessionDirectories,
} from './SharedWorkspaceSession';
import { SharedWorkspaceSessionRelease, WorkspaceDetachPolicy, type SharedWorkspaceSessionReleaseReport, type WorkspaceDetachContext } from './WorkspaceDetachPolicy';
import type { SharedWorkspaceServices } from './SharedWorkspaceServices';
import type { GuestRuntimeIdentity } from '../GuestRuntimeTransport';
import type {
  AgentImageProvider, AttachedWorktree, DetachReport, GuestIdentityProvider, SharedWorkspace, WorkspaceGuestCommands, WorktreeLocalState,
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
  /** `AgentContainerLifecycleRun.recoverExistingWorkspace` (or a pinned shared resume): re-attach the holder's own lease. */
  recoverExistingWorkspace?: boolean;
  /**
   * The threat-proxy egress state of this launch (the launcher's
   * prepareAgentEgress). When egress is enforced, the workspace container's
   * CA label and mount must match it: sessions inherit the container's
   * create-time trust env, never a fresh one.
   */
  egress?: SharedWorkspaceEgressState;
}

/** What the launcher knows about egress right now. */
export interface SharedWorkspaceEgressState {
  enforced:    boolean;
  /** The proxy CA bundle exists now. */
  caPresent:   boolean;
  /** In-container destination of the CA trust bind (AGENT_CA_MOUNT). */
  caMountPath: string;
}

/** One agent's live session in a workspace container. */
export interface SharedWorkspaceJoin {
  session:   SharedWorkspaceSession;
  workspace: SharedWorkspace;
  worktree:  AttachedWorktree;
  /** Kernel uid/gid selected for this session's execs and lease files. */
  identity:  GuestRuntimeIdentity;
  /** The workspace container's create-time CA trust (label `sulla.threat-proxy.ca=present` and its CA mount). */
  caPresent: boolean;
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

/** A workspace container's fitness to host a session, and its create-time CA trust. */
export interface SharedWorkspaceContainerFitness {
  /** `null` when the container can host sessions, else the reason it cannot. */
  problem:   string | null;
  /** Create-time CA trust: label `present` (and, when egress is enforced, the CA mount). */
  caPresent: boolean;
  /** The container's CA trust no longer matches the CA state now: recreate it once idle. */
  stale:     boolean;
  /**
   * The only problem is `absent` at create while the CA is present now: the
   * container runs direct, as every session in it already did. A resume
   * (pinned shared) accepts it instead of failing while other sessions keep
   * it busy; the container stays marked stale.
   */
  caBehind?: boolean;
}

/**
 * Checks that an existing workspace container can host sessions: an image
 * whose CLI accepts `SULLA_AGENT_SESSION_DIR` (label
 * `com.sulla.agent.shared-workspace=1`; container labels include the image's),
 * and the read-only session parent binds that are only set at create. A
 * workspace container a tool created with an unlabelled image, or before the
 * launcher's create args existed, fails this and the launch runs sandboxed.
 *
 * Egress: a session inherits the container's create-time trust env (the
 * CA env is container env; `docker exec` has no other source for it). So
 * when egress is enforced, the container's CA label must match the CA state
 * now, and a `present` label needs its CA mount. A mismatch is a problem
 * and `stale` either way: `absent` while the CA is present now holds the
 * threat-proxy watcher in direct mode; `present` while it is absent now
 * points the trust env at a CA that is gone. Both are recreated once no
 * session runs in them, so the next launch gets a matching container.
 */
export class SharedWorkspaceContainerCompatibility {
  static readonly CA_LABEL = 'sulla.threat-proxy.ca';

  constructor(private readonly guest: WorkspaceGuestCommands, private readonly timeoutMs = 30_000) {}

  async check(containerName: string, egress?: SharedWorkspaceEgressState): Promise<SharedWorkspaceContainerFitness> {
    let out: string;
    try {
      out = await this.guest.run([
        'docker', 'inspect', '--format',
        `{{index .Config.Labels "${ SHARED_WORKSPACE_IMAGE_LABEL }"}}|{{index .Config.Labels "${ SharedWorkspaceContainerCompatibility.CA_LABEL }"}}|{{range .Mounts}}{{.Destination}},{{end}}`,
        containerName,
      ], undefined, this.timeoutMs);
    } catch (error) {
      return { problem: `workspace container ${ containerName } could not be inspected: ${ (error as Error).message }`, caPresent: false, stale: false };
    }
    const [label, caLabel = '', mounts = ''] = out.trim().split('|');
    const destinations = new Set(mounts.split(',').filter(Boolean));
    const caPresent = caLabel === 'present' && (!egress?.caMountPath || destinations.has(egress.caMountPath));
    const unfit = (problem: string, stale = false, caBehind = false): SharedWorkspaceContainerFitness => ({ problem, caPresent, stale, ...(caBehind ? { caBehind } : {}) });
    if (label !== '1') return unfit(`workspace container ${ containerName } runs an image without ${ SHARED_WORKSPACE_IMAGE_LABEL }=1`);
    for (const required of [SHARED_WORKSPACE_SECRETS_MOUNT, SHARED_WORKSPACE_PROVIDER_FILES_MOUNT]) {
      if (!destinations.has(required)) return unfit(`workspace container ${ containerName } lacks the session parent bind ${ required }`);
    }
    if (egress?.enforced) {
      if (caLabel === 'present' && !destinations.has(egress.caMountPath)) {
        return unfit(`workspace container ${ containerName } is labelled CA present but lacks the CA mount ${ egress.caMountPath }`, true);
      }
      if (caPresent !== egress.caPresent) {
        return unfit(
          `workspace container ${ containerName } was created with the threat-proxy CA ${ caPresent ? 'present' : 'absent' } but it is ${ egress.caPresent ? 'present' : 'absent' } now`,
          true,
          egress.caPresent && !caPresent,
        );
      }
    }
    return { problem: null, caPresent, stale: false };
  }
}

/** The cleanup receipt's git summary for a shared session, built from its worktree state (same shape as a sandboxed close). */
export class SharedWorkspaceGitStateSummary {
  fromStates(states: readonly WorktreeLocalState[], error: string | null = null): AgentWorkspaceGitStateSummary {
    const unknown = states.filter(state => state.condition === 'unknown').map(state => state.branch);
    return {
      // No receipt file: the worktree itself stays in the workspace root.
      receiptPath:     '',
      written:         false,
      repos:           states.filter(state => state.condition !== 'missing').length,
      // Worktree state is a dirty flag, not a file count: 1 per dirty worktree.
      dirtyFiles:      states.filter(state => state.condition === 'inspected' && state.dirty).length,
      unpushedCommits: states.reduce((sum, state) => sum + (state.condition === 'inspected' ? state.unpushedCommits : 0), 0),
      error:           error ?? (unknown.length ? `worktree state unknown: ${ unknown.join(', ') }` : null),
    };
  }

  fromReports(reports: readonly DetachReport[]): AgentWorkspaceGitStateSummary {
    return this.fromStates(reports.map(report => report.localState));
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
  /** Live sessions of this process per holder (one session per job task) and per container. */
  live?:          SharedWorkspaceLiveSessions;
  /** Default: recycles stale containers through `services.registry`. */
  recycler?:      StaleWorkspaceContainerRecycler;
  gitState?:      SharedWorkspaceGitStateSummary;
  warn?:          (message: string) => void;
  now?:           () => number;
}

/** A session close: the release report plus the receipt's git summary. */
export interface SharedWorkspaceLeaveReport extends SharedWorkspaceSessionReleaseReport {
  workspaceGitState: AgentWorkspaceGitStateSummary;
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
 * A second live join for the same job task is refused
 * (SharedWorkspaceSessionBusyError) rather than opening a second session
 * over the same worktree. A container found stale (CA `absent` while the CA
 * is present now) is removed once no session runs in it, so the next ensure
 * recreates it (StaleWorkspaceContainerRecycler).
 *
 * `leave` never stops the workspace container itself; it may trigger the
 * idle recycle of a stale one.
 */
export class SharedWorkspaceLaunch {
  private readonly compatibility: SharedWorkspaceContainerCompatibility;
  private readonly eligibility: SharedWorkspaceLaunchEligibility;
  private readonly directories: SharedWorkspaceSessionDirectories;
  private readonly release: SharedWorkspaceSessionRelease;
  private readonly live: SharedWorkspaceLiveSessions;
  private readonly recycler: StaleWorkspaceContainerRecycler;
  private readonly gitState: SharedWorkspaceGitStateSummary;
  private readonly now: () => number;

  constructor(private readonly deps: SharedWorkspaceLaunchDependencies) {
    this.compatibility = deps.compatibility ?? new SharedWorkspaceContainerCompatibility(deps.guest);
    this.eligibility = deps.eligibility ?? new SharedWorkspaceLaunchEligibility();
    this.directories = deps.directories ?? new SharedWorkspaceSessionDirectories(deps.guest, deps.identity);
    this.release = deps.release ?? new SharedWorkspaceSessionRelease({
      policy: new WorkspaceDetachPolicy(), worktrees: deps.services.worktrees, directories: this.directories,
    });
    this.live = deps.live ?? new SharedWorkspaceLiveSessions();
    this.recycler = deps.recycler ?? new StaleWorkspaceContainerRecycler(this.live, deps.services.registry, deps.warn);
    this.gitState = deps.gitState ?? new SharedWorkspaceGitStateSummary();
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
    // Throws SharedWorkspaceSessionBusyError for a second live session of this job task.
    this.live.claim(session.holderId, session.containerName);
    try {
      const outcome = await this.joinClaimed(request, decision, layout, branch, session);
      if (outcome.kind === 'sandboxed') this.live.release(session.holderId);
      return outcome;
    } catch (error) {
      this.live.release(session.holderId);
      throw error;
    } finally {
      if (this.recycler.isStale(layout.repo)) void this.recycler.recycleIfIdle(layout.repo);
    }
  }

  private async joinClaimed(
    request: SharedWorkspaceJoinRequest,
    decision: Extract<WorkspaceNeedDecision, { mode: 'shared' }>,
    layout: SharedWorkspaceLayout,
    branch: string,
    session: SharedWorkspaceSession,
  ): Promise<SharedWorkspaceJoinOutcome> {
    const services = this.deps.services;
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
    const fitness = await timed('checkMs', () => this.compatibility.check(workspace.containerName, request.egress));
    if (fitness.stale) this.recycler.mark(layout);
    // A resume joins a CA-behind container only while another session keeps it busy (it cannot be recycled yet).
    // Idle, the problem is returned: join releases the claim, its finally recycles the container, and the retried resume joins a fresh one.
    const resumeAcceptsStale = Boolean(request.recoverExistingWorkspace && fitness.caBehind && !this.live.idleExcept(workspace.containerName, session.holderId));
    if (resumeAcceptsStale) this.deps.warn?.(`resume joins stale ${ workspace.containerName } (it ran direct before): ${ fitness.problem }`);
    if (fitness.problem && !resumeAcceptsStale) return { kind: 'sandboxed', reason: fitness.stale ? `${ fitness.problem } (marked stale: recreated once no session runs in it)` : fitness.problem };
    let worktree: AttachedWorktree;
    try {
      worktree = await timed('attachMs', () => services.worktrees.attach(workspace, branch, session.holderId));
    } catch (error) {
      if (error instanceof BranchWriterBusyError) throw error;
      return { kind: 'sandboxed', reason: `branch ${ branch } could not be attached: ${ (error as Error).message }` };
    }
    let homeIsNew: boolean;
    let identity: GuestRuntimeIdentity;
    try {
      ({ homeIsNew, identity } = await timed('dirsMs', () => this.directories.prepare(session, worktree.path)));
      await services.store.prepareSharedSessionAccess(workspace, identity.gid);
    } catch (error) {
      // A fresh attach is undone (detach keeps unpushed/dirty work); a resume keeps its lease for the next wake.
      if (!request.recoverExistingWorkspace) await services.worktrees.detach(session.holderId).catch(() => undefined);
      return { kind: 'sandboxed', reason: `session dirs for ${ session.sessionId } could not be created: ${ (error as Error).message }` };
    }
    return { kind: 'joined', join: { session, workspace, worktree, identity, caPresent: fitness.caPresent, homeIsNew, storeEnv: services.store.environment(), decision, timings } };
  }

  /**
   * The workspace half of a session close (keep or detach) plus its git
   * summary. Ends this holder's live claim even when the release fails (the
   * lifecycle is closed either way; a re-join of the same holder re-acquires
   * its own lease). Never stops the workspace container; a stale one is
   * recycled once idle.
   */
  async leave(join: SharedWorkspaceJoin, reason: string | null | undefined, context: WorkspaceDetachContext = {}): Promise<SharedWorkspaceLeaveReport> {
    let report: SharedWorkspaceSessionReleaseReport;
    try {
      report = await this.release.release(join.session, reason, context);
    } finally {
      this.live.release(join.session.holderId);
      if (this.recycler.isStale(join.workspace.repo)) void this.recycler.recycleIfIdle(join.workspace.repo);
    }
    const workspaceGitState = report.action === 'keep'
      ? await this.deps.services.worktrees.localState(join.workspace, join.worktree.branch, join.worktree.path)
        .then(state => this.gitState.fromStates([state]), error => this.gitState.fromStates([], `worktree state unavailable: ${ (error as Error)?.message ?? String(error) }`))
      : this.gitState.fromReports(report.reports);
    return { ...report, workspaceGitState };
  }
}
