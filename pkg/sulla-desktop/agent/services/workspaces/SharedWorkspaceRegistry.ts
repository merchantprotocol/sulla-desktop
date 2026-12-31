// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { AGENT_NETWORK } from '@pkg/backend/threatProxyEgress';

import { CONTAINER_GIT_CACHE_ROOT, VM_GIT_CACHE_ROOT } from '../gitCache/GitCachePaths';

import type { SharedPackageStore } from './SharedPackageStore';
import { SHARED_WORKSPACES_ROOT, SharedWorkspaceLayout } from './SharedWorkspaceLayout';
import { SharedWorkspaceSessionRoots } from './SharedWorkspaceSession';
import type { SharedWorkspaceSessionSweep } from './SharedWorkspaceSessionSweeper';
import { KeyedSingleFlight, WorkspaceResetGate } from './WorkspaceConcurrency';
import type { WorkspaceContainerShell } from './WorkspaceContainerShell';
import type { WorkspaceOriginRefresher } from './WorkspaceOriginRefresher';
import type {
  AgentImageProvider, GuestIdentityProvider, SharedWorkspace, WorkspaceGuestCommands, WorkspaceMirrorSource,
} from './SharedWorkspaceTypes';

export interface SharedWorkspaceRegistryDependencies {
  guest:    WorkspaceGuestCommands;
  shell:    WorkspaceContainerShell;
  identity: GuestIdentityProvider;
  image:    AgentImageProvider;
  mirror:   WorkspaceMirrorSource;
  store:    SharedPackageStore;
  /** Shared with BranchWorktreeManager: TTL'd mirror + workspace fetch, outside git.lock. */
  refresher: WorkspaceOriginRefresher;
  /** Shared with BranchWorktreeManager and WorkspaceReset: an ensure holds a read token; a reset waits for it. */
  gate:     WorkspaceResetGate;
  /** Extra `docker create` args (egress proxy env/labels, resource limits) supplied by the launcher wiring. */
  extraCreateArgs?: (layout: SharedWorkspaceLayout) => Promise<string[]>;
  /**
   * Runs after every slow-path container create/start, before the clone
   * (the launcher wiring joins the service network and registers the
   * workspace Files actor here). Must be idempotent: a container another
   * process already started runs it again.
   */
  afterStart?: (layout: SharedWorkspaceLayout) => Promise<void>;
  /** Removes leftovers of dead shared sessions; failures never fail an ensure. */
  sessionSweeper?: SharedWorkspaceSessionSweep;
  network?: string;
  /** A ready workspace re-verified within this window is returned without a guest round trip. */
  verifiedTtlMs?: number;
  ensureWaitSeconds?: number;
  cloneTimeoutMs?: number;
  now?: () => number;
}

/** Keeps the container alive with no agent process in it; `--init` reaps the many `docker exec` children. */
const KEEPALIVE = ['--init', '--entrypoint', 'sleep'];

/**
 * One long-lived container per repo, with one main checkout and one install.
 *
 * `ensure(repo)` is idempotent and race-safe:
 * - in-process: concurrent calls for one repo share one in-flight promise;
 * - cross-process: container create/start and the first clone run under a
 *   guest flock on the repo's `ensure.lock`, and each step re-checks state
 *   inside the lock, so exactly one container, clone and install happen.
 * Every ensure also brings the main checkout to origin's default branch
 * (detached) and reinstalls when its lockfiles changed, so new worktrees
 * never link to stale node_modules.
 * An ensure holds a reset-gate read token; a reset waits for it to finish.
 * No restart policy: after a VM restart the next ensure starts it again.
 */
export class SharedWorkspaceRegistry {
  private readonly flights = new KeyedSingleFlight<SharedWorkspace>();
  private readonly verifiedAt = new Map<string, number>();
  private readonly verifiedTtlMs: number;
  private readonly ensureWaitSeconds: number;
  private readonly cloneTimeoutMs: number;
  private readonly now: () => number;
  private readonly network: string;

  constructor(private readonly deps: SharedWorkspaceRegistryDependencies) {
    this.verifiedTtlMs = deps.verifiedTtlMs ?? 5_000;
    this.ensureWaitSeconds = deps.ensureWaitSeconds ?? 15 * 60;
    this.cloneTimeoutMs = deps.cloneTimeoutMs ?? 15 * 60_000;
    this.now = deps.now ?? Date.now;
    this.network = deps.network ?? AGENT_NETWORK;
  }

  describe(repo: string): SharedWorkspace {
    const layout = SharedWorkspaceLayout.forRepo(repo);
    return {
      repo:          layout.repo,
      containerName: layout.containerName,
      checkoutPath:  layout.checkoutPath,
      storeVolume:   this.deps.store.volume,
    };
  }

  async ensure(repo: string): Promise<SharedWorkspace> {
    const layout = SharedWorkspaceLayout.forRepo(repo);
    return this.deps.gate.withReader(layout.repo, () => this.flights.run(layout.repo, () => this.ensureNow(layout, false)));
  }

  /**
   * For WorkspaceReset only (it holds the gate as writer): a fresh ensure
   * that bypasses both the in-process single-flight (an in-flight pre-reset
   * promise must not be reused) and the verified-TTL cache.
   */
  async ensureDuringReset(repo: string): Promise<SharedWorkspace> {
    const layout = SharedWorkspaceLayout.forRepo(repo);
    this.invalidate(layout.repo);
    return this.ensureNow(layout, true);
  }

  /**
   * Resolves the agent image through the same provider a slow-path ensure
   * uses to create the container. WorkspaceReset calls it before it removes
   * or wipes anything, so a reset never leaves a repo without a container
   * because the image is not ready. Throws whatever the provider throws.
   */
  async resolveImage(): Promise<string> {
    return this.deps.image.image();
  }

  /** Forget the cached verification (after a reset removed the container). */
  invalidate(repo: string): void {
    const normalized = SharedWorkspaceLayout.forRepo(repo).repo;
    this.verifiedAt.delete(normalized);
    this.deps.refresher.invalidate(normalized);
  }

  /**
   * Removes only the workspace container, so the next ensure recreates it
   * with the current create args (StaleWorkspaceContainerRecycler). The
   * root, checkout, worktrees, leases, homes and session dirs are binds and
   * stay. Holds the reset gate closed (no ensure or attach runs meanwhile,
   * and launches see it as resetting) and the repo's ensure.lock (no other
   * Sulla process creates it mid-removal). Throws when a reset already runs.
   */
  async recycleContainer(repo: string): Promise<void> {
    const layout = SharedWorkspaceLayout.forRepo(repo);
    const reopen = await this.deps.gate.close(layout.repo);
    try {
      await this.deps.shell.guestScript('sulla-ws-recycle', [
        'set -eu',
        'docker rm --force "$1" >/dev/null 2>&1 || true',
      ].join('\n'), [layout.containerName], {
        lock: { path: layout.ensureLock, mode: 'exclusive', waitSeconds: this.ensureWaitSeconds },
      });
      this.invalidate(layout.repo);
    } finally {
      reopen();
    }
  }

  private async ensureNow(layout: SharedWorkspaceLayout, fresh: boolean): Promise<SharedWorkspace> {
    const workspace = this.describe(layout.repo);
    const verified = this.verifiedAt.get(layout.repo);
    if (!fresh && verified !== undefined && this.now() - verified < this.verifiedTtlMs) return workspace;

    if (await this.isReady(layout)) {
      await this.syncMainCheckout(workspace);
      this.verifiedAt.set(layout.repo, this.now());
      this.sweepSessions(layout, false);
      return workspace;
    }

    const { uid, gid } = await this.deps.identity.identity();
    await this.prepareDirectories(layout, uid, gid);
    const mirrorPath = this.containerMirrorPath(await this.deps.mirror.ensure(layout.owner, layout.name));
    await this.deps.store.ensureVolume();
    await this.ensureContainer(layout, uid, gid);
    await this.deps.afterStart?.(layout);
    await this.deps.store.prepareOwnership(workspace, uid, gid);
    await this.ensureCheckout(layout, mirrorPath);
    await this.syncMainCheckout(workspace);
    this.verifiedAt.set(layout.repo, this.now());
    this.sweepSessions(layout, true);
    return workspace;
  }

  /** Never awaited and never throws: a sweep must not slow or fail an ensure (W2). */
  private sweepSessions(layout: SharedWorkspaceLayout, slowPath: boolean): void {
    const sweeper = this.deps.sessionSweeper;
    if (!sweeper) return;
    sweeper.afterEnsure(layout, slowPath).catch(() => { /* best effort; the next sweep retries */ });
  }

  /**
   * Main checkout to origin/HEAD and install current. Cheap when nothing
   * changed: one TTL'd fetch (shared with attaches) and one probe; the
   * checkout move and install run only when origin or the lockfiles moved,
   * under git.lock and the packages locks.
   */
  private async syncMainCheckout(workspace: SharedWorkspace): Promise<void> {
    await this.deps.refresher.refresh(workspace);
    if (await this.deps.store.mainIsCurrent(workspace)) return;
    await this.deps.store.syncMain(workspace);
  }

  /** Fast path for W2 (join in <5 s): one guest call, no clone. */
  private async isReady(layout: SharedWorkspaceLayout): Promise<boolean> {
    const state = await this.deps.guest.run(['sh', '-c', [
      'running=$(docker inspect -f "{{.State.Running}}" "$1" 2>/dev/null || echo missing)',
      'mode=$(docker inspect -f "{{index .Config.Labels \\"com.sulla.workspace-mode\\"}}" "$1" 2>/dev/null || echo none)',
      'if [ "$running" = true ] && [ "$mode" = "$3" ] && [ -d "$2/.git" ]; then echo ready; else echo not-ready; fi',
    ].join('\n'), 'sulla-ws-probe', layout.containerName, layout.checkoutPath, layout.labels()['com.sulla.workspace-mode']]);
    return state.trim() === 'ready';
  }

  /**
   * Also creates the shared-session parents: the secret and provider-files
   * parents must exist before `docker create`/`start` binds them (a missing
   * bind source fails the start, and /dev/shm is empty after a VM restart),
   * and `.sulla/agents` holds the session homes. The secret parent is
   * root-owned 0711: a session can reach its own 0700, session-uid-owned dir
   * by name but cannot list or traverse the other sessions' dirs.
   * Every write under it runs as root (sudo) in the guest.
   */
  private async prepareDirectories(layout: SharedWorkspaceLayout, uid: number, gid: number): Promise<void> {
    const sessions = SharedWorkspaceSessionRoots.forLayout(layout);
    const dirs = [
      SHARED_WORKSPACES_ROOT, layout.root, layout.stateDir, layout.leasesDir, `${ layout.stateDir }/home`,
      sessions.sessionsDir, sessions.providerFilesParent,
    ];
    await this.deps.guest.run(['sh', '-c', [
      'set -eu', 'umask 077',
      'uid="$1"; gid="$2"; secrets="$3"; count="$4"; shift 4',
      // install -d does not always re-own an existing dir, so chown/chmod explicitly (an older parent was user-owned 0700).
      '[ ! -L "$secrets" ]; sudo install -d -m 0711 -o 0 -g 0 "$secrets"; sudo chown 0:0 "$secrets"; sudo chmod 0711 "$secrets"',
      'i=0; while [ "$i" -lt "$count" ]; do d="$1"; shift; i=$((i + 1)); [ ! -L "$d" ]; sudo install -d -m 0700 -o "$uid" -g "$gid" "$d"; done',
      'shared_root="$1"; root="$2"; state="$3"; sessions="$4"; provider_files="$5"; shift 5',
      'sudo chown "$uid:$gid" "$shared_root" "$root" "$state"; sudo chmod 0710 "$shared_root" "$root" "$state"',
      'sudo chown 0:0 "$sessions"; sudo chmod 0711 "$sessions"',
      'sudo chown "$uid:$gid" "$provider_files"; sudo chmod 0711 "$provider_files"',
      // Locks taken inside the container (as the workspace user) and on the guest (as root) are the
      // same files: create them owned by the workspace user so a root-created one never locks it out.
      'for f in "$@"; do [ ! -L "$f" ]; [ -e "$f" ] || sudo install -m 0600 -o "$uid" -g "$gid" /dev/null "$f"; sudo chown "$uid:$gid" "$f"; done',
    ].join('\n'), 'sulla-ws-dirs', String(uid), String(gid), sessions.secretsParent, String(dirs.length), ...dirs,
    SHARED_WORKSPACES_ROOT, layout.root, layout.stateDir, sessions.sessionsDir, sessions.providerFilesParent,
    layout.ensureLock, layout.gitLock, layout.packagesGateLock, layout.packagesLock]);
  }

  private containerMirrorPath(guestMirror: string): string {
    if (!guestMirror.startsWith(`${ VM_GIT_CACHE_ROOT }/`)) throw new Error(`Unexpected git mirror path: ${ guestMirror }`);
    return `${ CONTAINER_GIT_CACHE_ROOT }${ guestMirror.slice(VM_GIT_CACHE_ROOT.length) }`;
  }

  private async createArgs(layout: SharedWorkspaceLayout, uid: number, gid: number): Promise<string[]> {
    const labels = Object.entries(layout.labels()).flatMap(([key, value]) => ['--label', `${ key }=${ value }`]);
    return [
      '--name', layout.containerName, ...labels, ...KEEPALIVE,
      '--user', `${ uid }:${ gid }`,
      '--network', this.network,
      // Same path inside and outside: git worktree metadata stores absolute paths.
      '--volume', `${ layout.root }:${ layout.root }`,
      '--volume', `${ VM_GIT_CACHE_ROOT }:${ CONTAINER_GIT_CACHE_ROOT }:ro`,
      ...this.deps.store.containerArgs(),
      '--env', `HOME=${ layout.stateDir }/home`,
      '--workdir', layout.checkoutPath,
      ...(await this.deps.extraCreateArgs?.(layout) ?? []),
      await this.deps.image.image(), 'infinity',
    ];
  }

  /** Create-or-start under the repo's ensure lock; re-checks inside the lock. Never a restart policy. */
  private async ensureContainer(layout: SharedWorkspaceLayout, uid: number, gid: number): Promise<void> {
    const create = await this.createArgs(layout, uid, gid);
    await this.deps.shell.guestScript('sulla-ws-container', [
      'set -eu',
      'name="$1"; shift',
      'state=$(docker inspect -f "{{.State.Running}}" "$name" 2>/dev/null || echo missing)',
      'case "$state" in',
      '  true) ;;',
      '  false) docker start "$name" >/dev/null ;;',
      '  *) docker create "$@" >/dev/null && docker start "$name" >/dev/null ;;',
      'esac',
    ].join('\n'), [layout.containerName, ...create], {
      lock: { path: layout.ensureLock, mode: 'exclusive', waitSeconds: this.ensureWaitSeconds },
    });
  }

  /**
   * First clone only, under the ensure lock: clone from the VM mirror into a
   * temp dir (objects borrowed through alternates; mirrors are never pruned, so near-zero extra disk),
   * point `origin` at GitHub for pushes, keep `mirror` for token-free fetches,
   * then rename into place. A crash mid-clone leaves only `main.tmp`, which
   * the next ensure discards. The main checkout is detached so every branch
   * stays free for a worktree.
   */
  private async ensureCheckout(layout: SharedWorkspaceLayout, mirrorPath: string): Promise<void> {
    // Git checks ownership before discovering a repository. This exact-path
    // system allowlist is root-owned and readable, but not writable, by sessions.
    await this.deps.guest.run([
      'docker', 'exec', '--user', '0:0', layout.containerName, 'sh', '-c', [
        'set -eu',
        'mirror="$1"; main="$2"; cfg=/etc/gitconfig',
        '[ ! -L "$cfg" ]',
        '[ -e "$cfg" ] || install -m 0644 -o 0 -g 0 /dev/null "$cfg"',
        'chown 0:0 "$cfg"; chmod 0644 "$cfg"',
        'for safe in "$mirror" "$main" "$main/.git"; do if ! git config --system --get-all safe.directory 2>/dev/null | grep -Fqx "$safe"; then git config --system --add safe.directory "$safe"; fi; done',
        'chown 0:0 "$cfg"; chmod 0644 "$cfg"',
      ].join('\n'), 'sulla-ws-system-gitconfig', mirrorPath, layout.checkoutPath,
    ]);
    await this.deps.shell.script(layout.containerName, 'sulla-ws-clone', [
      'set -eu',
      'main="$1"; mirror="$2"; remote="$3"; tmp="$1.tmp"',
      '[ -d "$main/.git" ] && exit 0',
      'rm -rf -- "$tmp"',
      // The mirror is root-owned and mounted read-only: trust it for upload-pack (global = $HOME in the state dir).
      'git config --global --get-all safe.directory 2>/dev/null | grep -qxF "$mirror" || git config --global --add safe.directory "$mirror"',
      // --shared: borrow the mirror's objects via alternates. A plain local clone would try hardlinks,
      // which fail across the read-only bind mount and fall back to copying every object.
      'git clone --quiet --shared "$mirror" "$tmp"',
      'git -C "$tmp" remote set-url origin "$remote"',
      'git -C "$tmp" remote add mirror "$mirror"',
      'git -C "$tmp" config remote.mirror.fetch "+refs/heads/*:refs/remotes/origin/*"',
      'git -C "$tmp" fetch --quiet mirror',
      'git -C "$tmp" checkout --quiet --detach',
      'mv -- "$tmp" "$main"',
    ].join('\n'), [layout.checkoutPath, mirrorPath, `https://github.com/${ layout.repo }.git`], {
      timeoutMs: this.cloneTimeoutMs,
      lock:      { path: layout.ensureLock, mode: 'exclusive', waitSeconds: this.ensureWaitSeconds },
    });
  }
}
