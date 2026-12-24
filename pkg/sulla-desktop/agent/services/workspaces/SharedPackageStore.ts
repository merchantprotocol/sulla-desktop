// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { GuestWorkspaceLock } from './GuestWorkspaceLock';
import { WorkspaceInstallPausedError } from './SharedWorkspaceErrors';
import { SHARED_PACKAGE_STORE_MOUNT, SHARED_PACKAGE_STORE_VOLUME, SharedWorkspaceLayout } from './SharedWorkspaceLayout';
import type { WorkspaceContainerShell } from './WorkspaceContainerShell';
import type { SharedWorkspace, WorkspaceGuestCommands } from './SharedWorkspaceTypes';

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
}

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

/**
 * One named Docker volume, mounted read-write into every workspace container,
 * holds the yarn/npm/pnpm caches and Corepack's package-manager downloads.
 *
 * Locking, per workspace: an install takes the packages lock exclusively; a
 * test or run command takes it shared. A two-lock gate stops a steady stream
 * of test runs from starving an install: the installer holds the gate while it
 * waits, and readers pass the gate (briefly, shared) before taking their lock.
 */
export class SharedPackageStore {
  private readonly minFreeBytes: number;
  private readonly installTimeoutMs: number;
  private readonly installWaitSeconds: number;
  private readonly runWaitSeconds: number;
  private readonly diskPaths: (workspace: SharedWorkspace) => string[];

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
   */
  async install(workspace: SharedWorkspace, cwd: string, skipIfCurrent = false): Promise<void> {
    await this.assertDiskRoom(workspace);
    const layout = SharedWorkspaceLayout.forRepo(workspace.repo);
    const script = [
      'set -eu',
      // Re-checked under the exclusive lock: a second Sulla process that raced here installs nothing.
      `if [ "$5" = skip-if-current ] && [ -f "$4" ] && [ "$(cat "$4")" = "$(cd "$1" && ${ LOCKFILE_HASH })" ]; then exit 0; fi`,
      'if [ "$1" != "$3" ]; then find "$1" -maxdepth 4 -name node_modules -type l -exec rm -f -- {} + ; fi',
      `(\n${ INSTALL_SCRIPT }\n)`,
      `if [ "$1" = "$3" ]; then (cd "$1" && ${ LOCKFILE_HASH }) > "$4.next" && mv -f "$4.next" "$4"; fi`,
    ].join('\n');
    const exec = ['docker', 'exec', '--workdir', cwd, workspace.containerName, 'sh', '-c', script, 'sulla-ws-install',
      cwd, SHARED_PACKAGE_STORE_MOUNT, workspace.checkoutPath, layout.installMarker, skipIfCurrent ? 'skip-if-current' : 'always'];
    // Gate first (held while waiting, so new readers queue behind this install), then the packages lock.
    const locked = this.locks.wrap(layout.packagesGateLock, 'exclusive', this.installWaitSeconds,
      this.locks.wrap(layout.packagesLock, 'exclusive', this.installWaitSeconds, exec));
    try {
      await this.guest.run(locked, undefined, this.installTimeoutMs);
    } catch (error) {
      throw this.locks.translate(error, layout.packagesLock, this.installWaitSeconds);
    }
  }

  /** Installs in the main checkout only when its lockfiles changed since the last install. */
  async installIfNeeded(workspace: SharedWorkspace): Promise<boolean> {
    if (await this.installIsCurrent(workspace)) return false;
    await this.install(workspace, workspace.checkoutPath, true);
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

  /**
   * Runs a test/run command under the shared packages lock: it waits while an
   * install runs and blocks a new install until it finishes. Returns stdout.
   */
  async runShared(workspace: SharedWorkspace, cwd: string, script: string, args: string[] = [], timeoutMs = 30 * 60_000): Promise<string> {
    const layout = SharedWorkspaceLayout.forRepo(workspace.repo);
    const exec = ['docker', 'exec', '--workdir', cwd, workspace.containerName, 'sh', '-c', script, 'sulla-ws-run', ...args];
    const gated = ['sh', '-c',
      'w="$1"; gate="$2"; lock="$3"; shift 3; flock -s -w "$w" -E 75 "$gate" true || exit $?; exec flock -s -w "$w" -E 75 "$lock" "$@"',
      'sulla-ws-shared-lock', String(this.runWaitSeconds), layout.packagesGateLock, layout.packagesLock, ...exec];
    try {
      return await this.guest.run(gated, undefined, timeoutMs);
    } catch (error) {
      throw this.locks.translate(error, layout.packagesLock, this.runWaitSeconds);
    }
  }

  /**
   * Points a worktree's node_modules (root and every workspace package) at the
   * main checkout's install: a new worktree costs only its source files.
   * `node_modules` (no slash) goes in the shared info/exclude because a
   * `node_modules/` gitignore rule does not match a symlink.
   */
  async linkSharedModules(workspace: SharedWorkspace, worktreePath: string): Promise<void> {
    await this.shell.script(workspace.containerName, 'sulla-ws-link-modules', [
      'set -eu',
      'main="$1"; wt="$2"',
      'exclude="$(git -C "$main" rev-parse --git-common-dir)/info/exclude"',
      'case "$exclude" in /*) ;; *) exclude="$main/$exclude";; esac',
      'mkdir -p "$(dirname "$exclude")"',
      'grep -qx node_modules "$exclude" 2>/dev/null || printf "node_modules\\n" >> "$exclude"',
      'cd "$main"',
      'find . -maxdepth 4 -path ./.git -prune -o -name node_modules -type d -prune -print | while IFS= read -r rel; do',
      '  rel="${rel#./}"; target="$wt/$rel"; parent=$(dirname "$target")',
      '  if [ -d "$parent" ] && [ ! -e "$target" ] && [ ! -L "$target" ]; then ln -s "$main/$rel" "$target"; fi',
      'done',
    ].join('\n'), [workspace.checkoutPath, worktreePath]);
  }
}
