// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { GuestWorkspaceLock } from './GuestWorkspaceLock';
import { WorkspaceInstallPausedError } from './SharedWorkspaceErrors';
import { SHARED_PACKAGE_STORE_MOUNT, SHARED_PACKAGE_STORE_VOLUME, SharedWorkspaceLayout } from './SharedWorkspaceLayout';
import type { WorkspaceResetGate } from './WorkspaceConcurrency';
import type { WorkspaceContainerShell } from './WorkspaceContainerShell';
import type { SharedWorkspace, WorkspaceGuestCommands, WorktreeDependencies } from './SharedWorkspaceTypes';

export const INSTALL_MIN_FREE_BYTES = 5 * 1024 * 1024 * 1024;

export interface SharedPackageStoreOptions {
  /** Refuse installs below this much free guest disk. Default 5 GB. */
  minFreeBytes?:       number;
  installTimeoutMs?:   number;
  /** How long an install waits for running test/run commands to finish. */
  installWaitSeconds?: number;
  /** How long a test/run command waits for an install to finish. */
  runWaitSeconds?:     number;
  /** Guest paths whose free space gates installs (the workspace root's disk and Docker's). */
  diskPaths?:          (workspace: SharedWorkspace) => string[];
  /** Shared reset gate: a public `install` holds a read token so a reset waits for it. */
  gate?:               WorkspaceResetGate;
  /** How long moving the main checkout waits for git.lock. */
  gitLockWaitSeconds?: number;
}

export interface InstallOptions {
  /** Re-checked under the exclusive lock: skip when the install marker already matches. */
  skipIfCurrent?:    boolean;
  /**
   * Main checkout only: `git checkout --detach <ref>` first, under the repo's
   * git.lock and the packages locks, so source and node_modules change together.
   */
  checkoutDetached?: string;
}

/** Marker a worktree's own install writes, so the next attach does not reinstall. */
const WORKTREE_INSTALL_MARKER = 'node_modules/.sulla-install.sha256';

/** The script that picks the repo's own package manager from its lockfile. Runs inside the container. */
const INSTALL_SCRIPT = [
  'set -eu',
  'cd "$1"; store="$2"',
  'if [ -f yarn.lock ] && [ -f .yarnrc.yml ]; then corepack yarn install --immutable',
  'elif [ -f yarn.lock ]; then',
  '  if command -v yarn >/dev/null 2>&1; then y=yarn; else y="corepack yarn"; fi',
  // --mutex: the yarn v1 cache is shared by every workspace; serialize its writers.
  '  $y install --frozen-lockfile --non-interactive --mutex "file:$store/.yarn-mutex"',
  'elif [ -f pnpm-lock.yaml ]; then corepack pnpm install --frozen-lockfile',
  'elif [ -f package-lock.json ]; then npm ci --no-audit --no-fund',
  'elif [ -f package.json ]; then npm install --no-audit --no-fund',
  'fi',
].join('\n');

const LOCKFILE_HASH = 'cat package.json yarn.lock .yarnrc.yml pnpm-lock.yaml package-lock.json 2>/dev/null | sha256sum | cut -d" " -f1';

/** Remove sibling write access without following a package-store symlink as root. */
const PACKAGE_STORE_READONLY_GROUP_SCRIPT = [
  "const fs=require('node:fs'),c=fs.constants;const [root,gidText]=process.argv.slice(1),gid=Number(gidText);",
  "if(!Number.isSafeInteger(gid)||gid<0||fs.realpathSync(root)!==root)process.exit(73);",
  "const flags=c.O_RDONLY|c.O_NOFOLLOW|c.O_NONBLOCK,dirFlags=flags|c.O_DIRECTORY;",
  "function open(path,mode){return fs.openSync(path,mode|c.O_NOFOLLOW|c.O_NONBLOCK);}",
  "function visit(fd){const s=fs.fstatSync(fd);if(!s.isDirectory()&&!s.isFile())return;if(s.isDirectory()){fs.fchownSync(fd,s.uid,gid);const owner=(s.mode&0o700)|0o700;fs.fchmodSync(fd,owner|0o2050);for(const name of fs.readdirSync('/proc/self/fd/'+fd)){let child;try{child=open('/proc/self/fd/'+fd+'/'+name,dirFlags);}catch(error){if(error.code==='ELOOP'||error.code==='ENOENT')continue;if(error.code==='ENOTDIR'){try{child=open('/proc/self/fd/'+fd+'/'+name,flags);}catch(next){if(next.code==='ELOOP'||next.code==='ENOENT')continue;throw next;}}else throw error;}try{const cs=fs.fstatSync(child);if(cs.isDirectory()){fs.closeSync(child);child=undefined;const childDir=open('/proc/self/fd/'+fd+'/'+name,dirFlags);try{visit(childDir);}finally{fs.closeSync(childDir);}}else if(cs.isFile()){if(cs.nlink>1)continue;const owner=(cs.mode&0o700)|0o600;fs.fchownSync(child,cs.uid,gid);fs.fchmodSync(child,owner|0o040|((owner&0o100)?0o010:0));}}finally{if(child!==undefined)fs.closeSync(child);}}}else{if(s.nlink>1)return;fs.fchownSync(fd,s.uid,gid);const owner=(s.mode&0o700)|0o600;fs.fchmodSync(fd,owner|0o040|((owner&0o100)?0o010:0));}}",
  "const fd=open(root,dirFlags);try{visit(fd);}finally{fs.closeSync(fd);}",
].join('\n');

/**
 * One named Docker volume, mounted read-write into every workspace container,
 * holds the yarn/npm/pnpm caches and Corepack's package-manager downloads.
 *
 * Locking, per workspace: an install takes the packages lock exclusively; a
 * test or run command takes it shared. A two-lock gate stops a steady stream
 * of test runs from starving an install: the installer holds the gate while it
 * waits, and readers pass the gate (briefly, shared) before taking their lock.
 * Every lock is taken inside the container, around the yarn/test process
 * itself, under an in-container deadline shorter than the host timeout.
 */
export class SharedPackageStore {
  private readonly minFreeBytes: number;
  private readonly installTimeoutMs: number;
  private readonly installWaitSeconds: number;
  private readonly runWaitSeconds: number;
  private readonly diskPaths: (workspace: SharedWorkspace) => string[];
  private readonly gate?: WorkspaceResetGate;
  private readonly gitLockWaitSeconds: number;
  private readonly sessionAccessPrepared = new Set<string>();
  private readonly sessionGroupIds = new Map<string, number>();

  constructor(
    private readonly guest: WorkspaceGuestCommands,
    private readonly shell: WorkspaceContainerShell,
    private readonly locks: GuestWorkspaceLock = new GuestWorkspaceLock(),
    options: SharedPackageStoreOptions = {},
  ) {
    this.minFreeBytes = options.minFreeBytes ?? INSTALL_MIN_FREE_BYTES;
    this.installTimeoutMs = options.installTimeoutMs ?? 30 * 60_000;
    this.installWaitSeconds = options.installWaitSeconds ?? 30 * 60;
    this.runWaitSeconds = options.runWaitSeconds ?? 30 * 60;
    this.diskPaths = options.diskPaths ?? (workspace => [SharedWorkspaceLayout.forRepo(workspace.repo).root, '/var/lib/docker']);
    this.gate = options.gate;
    this.gitLockWaitSeconds = options.gitLockWaitSeconds ?? 120;
  }

  get volume(): string { return SHARED_PACKAGE_STORE_VOLUME }

  /** `docker create` mount and environment for a container that uses the store. */
  containerArgs(): string[] {
    const env = this.environment();
    return [
      '--volume', `${ SHARED_PACKAGE_STORE_VOLUME }:${ SHARED_PACKAGE_STORE_MOUNT }`,
      ...Object.entries(env).flatMap(([key, value]) => ['--env', `${ key }=${ value }`]),
    ];
  }

  environment(): Record<string, string> {
    return {
      YARN_CACHE_FOLDER:               `${ SHARED_PACKAGE_STORE_MOUNT }/yarn`,
      npm_config_cache:                `${ SHARED_PACKAGE_STORE_MOUNT }/npm`,
      npm_config_store_dir:            `${ SHARED_PACKAGE_STORE_MOUNT }/pnpm`,
      COREPACK_HOME:                   `${ SHARED_PACKAGE_STORE_MOUNT }/corepack`,
      COREPACK_ENABLE_DOWNLOAD_PROMPT: '0',
    };
  }

  /** Creates the volume once (idempotent; safe under races because `docker volume create` is). */
  async ensureVolume(): Promise<void> {
    await this.guest.run(['sh', '-c',
      'docker volume inspect "$1" >/dev/null 2>&1 || docker volume create --label com.sulla.workload=shared-package-store "$1" >/dev/null',
      'sulla-ws-store-volume', SHARED_PACKAGE_STORE_VOLUME]);
  }

  /** The volume is root-owned when Docker creates it; give the store to the workspace user. */
  async prepareOwnership(workspace: SharedWorkspace, uid: number, gid: number): Promise<void> {
    await this.shell.script(workspace.containerName, 'sulla-ws-store-owner', [
      'set -eu',
      'mkdir -p "$1/yarn" "$1/npm" "$1/pnpm" "$1/corepack"',
      '[ "$(stat -c %u:%g "$1")" = "$2:$3" ] || chown "$2:$3" "$1" "$1/yarn" "$1/npm" "$1/pnpm" "$1/corepack"',
    ].join('\n'), [SHARED_PACKAGE_STORE_MOUNT, String(uid), String(gid)], { asRoot: true });
  }

  /** One-time group access for isolated shared-workspace session uids. */
  async prepareSharedSessionAccess(workspace: SharedWorkspace, gid: number): Promise<void> {
    if (!Number.isSafeInteger(gid) || gid < 0) throw new Error('Invalid shared package-store group');
    this.sessionGroupIds.set(workspace.repo, gid);
    const accessKey = `${ workspace.containerName }:${ gid }`;
    if (this.sessionAccessPrepared.has(accessKey)) return;
    await this.shell.script(workspace.containerName, 'sulla-ws-store-session-access', [
      'set -eu', 'node -e "$1" "$2" "$3"',
    ].join('\n'), [PACKAGE_STORE_READONLY_GROUP_SCRIPT, SHARED_PACKAGE_STORE_MOUNT, String(gid)], { asRoot: true });
    this.sessionAccessPrepared.add(accessKey);
  }

  /** Throws WorkspaceInstallPausedError when the guest disk is below the install floor. */
  async assertDiskRoom(workspace: SharedWorkspace): Promise<void> {
    const output = await this.guest.run(['sh', '-c',
      'df -Pk "$@" 2>/dev/null | awk \'NR>1 {print $4}\' | sort -n | head -1',
      'sulla-ws-store-df', ...this.diskPaths(workspace)]);
    const freeKb = Number(output.trim());
    if (!Number.isFinite(freeKb) || output.trim() === '') return; // unknown: do not block on a probe failure
    const freeBytes = freeKb * 1024;
    if (freeBytes < this.minFreeBytes) throw new WorkspaceInstallPausedError(freeBytes, this.minFreeBytes);
  }

  /**
   * Installs in `cwd` (the main checkout, or a worktree whose branch changed
   * dependencies) under the exclusive lock. In a worktree the shared
   * node_modules symlinks are replaced first, so a branch's install can never
   * rewrite the main checkout's packages that other agents are using.
   * Holds a reset-gate read token: a reset waits for a running install.
   */
  async install(workspace: SharedWorkspace, cwd: string, options: InstallOptions = {}): Promise<void> {
    if (!this.gate) return this.installNow(workspace, cwd, options);
    return this.gate.withReader(workspace.repo, () => this.installNow(workspace, cwd, options));
  }

  /**
   * Brings the main checkout to origin's default branch and installs when its
   * lockfiles changed. Caller holds the reset gate (SharedWorkspaceRegistry)
   * or is the reset itself.
   */
  async syncMain(workspace: SharedWorkspace): Promise<void> {
    await this.installNow(workspace, workspace.checkoutPath, { skipIfCurrent: true, checkoutDetached: 'origin/HEAD' });
  }

  /** Installs in the main checkout only when its lockfiles changed since the last install. Caller holds the gate. */
  async installIfNeeded(workspace: SharedWorkspace): Promise<boolean> {
    if (await this.installIsCurrent(workspace)) return false;
    await this.installNow(workspace, workspace.checkoutPath, { skipIfCurrent: true });
    return true;
  }

  async installIsCurrent(workspace: SharedWorkspace): Promise<boolean> {
    const layout = SharedWorkspaceLayout.forRepo(workspace.repo);
    const state = await this.shell.script(workspace.containerName, 'sulla-ws-install-current', [
      'cd "$1" || { echo stale; exit 0; }',
      'now=$(' + LOCKFILE_HASH + ')',
      'if [ -f "$2" ] && [ "$(cat "$2")" = "$now" ]; then echo current; else echo stale; fi',
    ].join('\n'), [workspace.checkoutPath, layout.installMarker]);
    return state.trim() === 'current';
  }

  /** True when the main checkout sits at origin's default branch and its install matches its lockfiles. */
  async mainIsCurrent(workspace: SharedWorkspace): Promise<boolean> {
    const layout = SharedWorkspaceLayout.forRepo(workspace.repo);
    const state = await this.shell.script(workspace.containerName, 'sulla-ws-main-current', [
      'cd "$1" || { echo stale; exit 0; }',
      'head=$(git rev-parse -q --verify HEAD 2>/dev/null || echo none)',
      'want=$(git rev-parse -q --verify origin/HEAD 2>/dev/null || echo "$head")',
      '[ "$head" = "$want" ] || { echo stale; exit 0; }',
      'now=$(' + LOCKFILE_HASH + ')',
      'if [ -f "$2" ] && [ "$(cat "$2")" = "$now" ]; then echo current; else echo stale; fi',
    ].join('\n'), [workspace.checkoutPath, layout.installMarker]);
    return state.trim() === 'current';
  }

  private async installNow(workspace: SharedWorkspace, cwd: string, options: InstallOptions): Promise<void> {
    await this.assertDiskRoom(workspace);
    const layout = SharedWorkspaceLayout.forRepo(workspace.repo);
    const isMain = cwd === workspace.checkoutPath;
    const script = [
      'set -eu',
      // $6: main checkout only, moved to origin's default branch under the same locks as its install.
      // git.lock only around the checkout: attaches are not held up for a whole install.
      'if [ "$1" = "$3" ] && [ -n "$6" ] && git -C "$1" rev-parse -q --verify "$6" >/dev/null; then flock -x -w "$9" -E 75 "$8" git -C "$1" checkout --quiet --detach "$6"; fi',
      'if [ "$1" = "$3" ]; then marker="$4"; else marker="$1/$7"; fi',
      // Re-checked under the exclusive lock: a second Sulla process that raced here installs nothing.
      `if [ "$5" = skip-if-current ] && [ -f "$marker" ] && [ "$(cat "$marker")" = "$(cd "$1" && ${ LOCKFILE_HASH })" ]; then exit 0; fi`,
      'if [ "$1" != "$3" ]; then find "$1" -maxdepth 4 -name node_modules -type l -exec rm -f -- {} + ; fi',
      `(\n${ INSTALL_SCRIPT }\n)`,
      `if [ "$1" = "$3" ] || [ -d "$1/node_modules" ]; then (cd "$1" && ${ LOCKFILE_HASH }) > "$marker.next" && mv -f "$marker.next" "$marker"; fi`,
    ].join('\n');
    // Inside the container: the gate first (held while waiting, so new readers queue behind this
    // install), then the packages lock; git.lock is taken last and only for the main checkout move.
    // Nothing takes the packages locks while holding git.lock, so this order cannot deadlock.
    const locks = [layout.packagesGateLock, layout.packagesLock]
      .map(path => ({ path, mode: 'exclusive' as const, waitSeconds: this.installWaitSeconds }));
    await this.shell.script(workspace.containerName, 'sulla-ws-install', script, [
      cwd, SHARED_PACKAGE_STORE_MOUNT, workspace.checkoutPath, layout.installMarker,
      options.skipIfCurrent ? 'skip-if-current' : 'always', isMain ? options.checkoutDetached ?? '' : '', WORKTREE_INSTALL_MARKER,
      layout.gitLock, String(this.gitLockWaitSeconds),
    ], { cwd, timeoutMs: this.installTimeoutMs, lock: locks });
  }

  /**
   * Runs a test/run command under the shared packages lock: it waits while an
   * install runs and blocks a new install until it finishes. Returns stdout.
   */
  async runShared(workspace: SharedWorkspace, cwd: string, script: string, args: string[] = [], timeoutMs = 30 * 60_000): Promise<string> {
    const layout = SharedWorkspaceLayout.forRepo(workspace.repo);
    let gid = this.sessionGroupIds.get(workspace.repo);
    if (gid === undefined) {
      const observed = Number((await this.shell.script(workspace.containerName, 'sulla-ws-run-group', 'id -g', [])).trim());
      if (!Number.isSafeInteger(observed) || observed < 0) throw new Error('Could not resolve the shared-workspace command group');
      gid = observed;
      this.sessionGroupIds.set(workspace.repo, gid);
    }
    // Both shared locks are taken inside the container, so they last as long as the test process itself.
    const wait = Math.min(this.runWaitSeconds, Math.max(0, this.shell.deadlineSeconds(timeoutMs) - 1));
    const command = ['sh', '-c',
      'w="$1"; gate="$2"; lock="$3"; gid="$4"; shift 4; exec flock -s -w "$w" -E 75 "$gate" sh -c '\''w="$1"; lock="$2"; gid="$3"; shift 3; exec flock -s -w "$w" -E 75 "$lock" env HOME=/tmp TMPDIR=/tmp GIT_OPTIONAL_LOCKS=0 setpriv --reuid=65534 --regid="$gid" --clear-groups --inh-caps=-all --bounding-set=-all --no-new-privs -- "$@"'\'' sulla-ws-inner-lock "$w" "$lock" "$gid" "$@"',
      'sulla-ws-shared-lock', String(wait), layout.packagesGateLock, layout.packagesLock, String(gid),
      'sh', '-c', script, 'sulla-ws-run', ...args];
    try {
      return await this.shell.containerRun(workspace.containerName, 'sulla-ws-run', command, { cwd, timeoutMs, asRoot: true });
    } catch (error) {
      throw this.locks.translate(error, layout.packagesLock, wait);
    }
  }

  /**
   * Points a worktree's node_modules (root and every workspace package) at the
   * main checkout's install: a new worktree costs only its source files.
   * `node_modules` (no slash) goes in the shared info/exclude because a
   * `node_modules/` gitignore rule does not match a symlink.
   *
   * Never links a branch to packages installed for different lockfiles: when
   * the worktree's lockfile hash differs from the main install's marker, the
   * worktree gets its own install instead (`installed`), and a worktree whose
   * own install already matches is left alone (`own-install`). Caller holds
   * the reset gate or is the reset.
   */
  async linkSharedModules(workspace: SharedWorkspace, worktreePath: string): Promise<WorktreeDependencies> {
    const layout = SharedWorkspaceLayout.forRepo(workspace.repo);
    await this.shell.script(workspace.containerName, 'sulla-ws-exclude', [
      'set -eu',
      'main="$1"; git_dir="$main/.git"; info="$git_dir/info"; exclude="$info/exclude"',
      '[ -d "$git_dir" ] && [ ! -L "$git_dir" ] && [ ! -L "$info" ] || exit 73',
      'mkdir -p "$info"; chown 0:0 "$info"; chmod 0755 "$info"',
      '[ ! -L "$exclude" ] || exit 73',
      '[ -e "$exclude" ] || install -m 0644 -o 0 -g 0 /dev/null "$exclude"',
      '[ "$(stat -c %h "$exclude")" -eq 1 ] || exit 73',
      'grep -qx node_modules "$exclude" 2>/dev/null || printf "node_modules\\n" >> "$exclude"',
      'chown 0:0 "$exclude"; chmod 0644 "$exclude"',
    ].join('\n'), [workspace.checkoutPath], { asRoot: true });
    const output = await this.shell.script(workspace.containerName, 'sulla-ws-link-modules', [
      'set -eu',
      'main="$1"; wt="$2"; marker="$3"; own="$2/$4"',
      `want=$(cd "$wt" && ${ LOCKFILE_HASH })`,
      'if [ -f "$own" ] && [ "$(cat "$own")" = "$want" ]; then echo own-install; exit 0; fi',
      'if [ ! -f "$marker" ] || [ "$(cat "$marker")" != "$want" ]; then echo stale; exit 0; fi',
      'cd "$main"',
      'find . -maxdepth 4 -path ./.git -prune -o -name node_modules -type d -prune -print | while IFS= read -r rel; do',
      '  rel="${rel#./}"; target="$wt/$rel"; parent=$(dirname "$target")',
      '  if [ -d "$parent" ] && [ ! -e "$target" ] && [ ! -L "$target" ]; then ln -s "$main/$rel" "$target"; fi',
      'done',
      'echo shared',
    ].join('\n'), [workspace.checkoutPath, worktreePath, layout.installMarker, WORKTREE_INSTALL_MARKER]);
    const state = output.trim().split('\n').pop();
    if (state === 'own-install') return 'own-install';
    if (state === 'shared') return 'shared';
    await this.installNow(workspace, worktreePath, {});
    return 'installed';
  }
}
