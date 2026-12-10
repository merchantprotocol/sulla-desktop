// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import * as childProcess from 'node:child_process';
import crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import seedBroker from '@pkg/assets/scripts/stable-seed-broker.py';
import seedGitlinks from '@pkg/assets/scripts/stable-seed-gitlinks.py';
import seedPublisher from '@pkg/assets/scripts/stable-seed-publisher.py';
import seedReader from '@pkg/assets/scripts/stable-seed-reader.py';
import { sullaRuntimeGuestUser } from '@pkg/backend/sullaRuntime/state';
import paths from '@pkg/utils/paths';

import { GuestCommandRunner, type GuestExecFile } from './GuestCommandRunner';
import { GuestDiskFullError } from './GuestDiskFullError';
import { GuestWorkspaceCleanupInspector, type GuestWorkspaceCleanupDecision } from './GuestWorkspaceCleanupInspector';

export const GUEST_RUNTIME_ROOT = '/mnt/data/sulla/runtime';
export const GUEST_AGENT_WORKSPACES_ROOT = `${ GUEST_RUNTIME_ROOT }/agents`;
export const GUEST_PROVIDER_FILES_ROOT = `${ GUEST_RUNTIME_ROOT }/provider-transport`;
export const GUEST_CONVERSATIONS_ROOT = `${ GUEST_RUNTIME_ROOT }/conversations`;

const GUEST_PATH_ROOTS = [GUEST_RUNTIME_ROOT, '/dev/shm/sulla-agent-secrets'];
const CAPTURE_LIMIT = 64 * 1024;
const COMMAND_TIMEOUT_MS = 30_000;
const TRANSFER_TIMEOUT_MS = 5 * 60_000;
const WORKSPACE_DISK_RESERVE_KIB = 1024 * 1024;

export interface GuestRuntimeIdentity {
  uid: number;
  gid: number;
}

export type { GuestWorkspaceCleanupDecision };

function assertGuestPath(candidate: string, roots = GUEST_PATH_ROOTS): string {
  const resolved = path.posix.resolve(candidate);
  if (!roots.some(root => resolved === root || resolved.startsWith(`${ root }/`))) {
    throw new Error(`Guest runtime path escaped its bounded root: ${ candidate }`);
  }
  return resolved;
}

function guestEnvironment(): NodeJS.ProcessEnv {
  return { ...process.env, TERM: 'dumb' };
}

function boundedAppend(current: string, chunk: unknown): string {
  return `${ current }${ String(chunk) }`.slice(-CAPTURE_LIMIT);
}

function safeErrorText(value: string): string {
  return value
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1[redacted]@')
    .replace(/(authorization|token|password|secret)([=:][^\s]+)/gi, '$1=[redacted]')
    .trim()
    .slice(-8_192);
}

const guestCommands = new GuestCommandRunner({
  runtimeBinary: () => paths.sullaRuntime,
  execFile:      childProcess.execFile as GuestExecFile,
  environment:   guestEnvironment,
  redact:        safeErrorText,
  warn:          message => console.warn(message),
});

export function runGuest(args: string[], input?: string | Buffer, timeoutMs = COMMAND_TIMEOUT_MS): Promise<string> {
  return guestCommands.run(args, input, timeoutMs);
}

let guestIdentity: { user: string; identity: GuestRuntimeIdentity } | undefined;

/** The container runs as the actual guest login identity, never a host-derived or guessed UID. */
export async function getGuestRuntimeIdentity(): Promise<GuestRuntimeIdentity> {
  // Guest commands run as root on the Sulla runtime; there the login account
  // is the one the runtime created for this Mac user, looked up by name.
  const runtimeUser = sullaRuntimeGuestUser()?.name ?? '';
  if (guestIdentity?.user === runtimeUser) return guestIdentity.identity;
  const output = runtimeUser
    ? await runGuest(['sh', '-c', 'set -eu; id -u "$1"; id -g "$1"', 'sulla-guest-id', runtimeUser])
    : await runGuest(['sh', '-c', 'set -eu; id -u; id -g']);
  const [uid, gid] = output.split(/\s+/).map(Number);
  if (![uid, gid].every(value => Number.isSafeInteger(value) && value >= 0)) {
    throw new Error('Could not resolve the Sulla guest runtime identity');
  }
  guestIdentity = { user: runtimeUser, identity: { uid, gid } };
  return guestIdentity.identity;
}

async function existingGuestPath(target: string, roots = GUEST_PATH_ROOTS): Promise<string> {
  const boundedTarget = assertGuestPath(target, roots);
  const resolved = await runGuest([
    'sh', '-c',
    'set -eu; resolved=$(realpath "$1"); case "$resolved" in "$2"|"$2"/*) printf "%s" "$resolved";; *) exit 73;; esac',
    'sulla-guest-path', boundedTarget, roots[0],
  ]);
  return assertGuestPath(resolved, roots);
}

export async function createGuestRuntimeDirectory(parent: string, prefix: string): Promise<string> {
  const boundedParent = assertGuestPath(parent, [GUEST_RUNTIME_ROOT]);
  const safePrefix = prefix.replace(/[^a-zA-Z0-9_.-]/g, '-').slice(0, 80) || 'runtime-';
  const { uid, gid } = await getGuestRuntimeIdentity();
  const created = await runGuest([
    'sh', '-c',
    [
      'set -eu',
      'umask 077',
      '[ ! -L "$5" ]',
      'sudo install -d -m 0700 -o "$3" -g "$4" "$5"',
      '[ "$(realpath "$5")" = "$5" ]',
      '[ "$(stat -c %u:%g "$5")" = "$3:$4" ]',
      '[ ! -L "$1" ]',
      'sudo install -d -m 0700 -o "$3" -g "$4" "$1"',
      'parent=$(realpath "$1")',
      'case "$parent" in "$5"|"$5"/*) ;; *) exit 73;; esac',
      '[ "$(stat -c %u:%g "$parent")" = "$3:$4" ]',
      '[ -w "$parent" ] && [ -x "$parent" ]',
      'mktemp -d "$parent/$2XXXXXXXX"',
    ].join('; '),
    'sulla-guest-mkdir', boundedParent, safePrefix, String(uid), String(gid), GUEST_RUNTIME_ROOT,
  ]);
  return await existingGuestPath(created, [boundedParent]);
}

/** Create or reopen one stable, guest-owned runtime directory. */
export async function ensureGuestRuntimeDirectory(parent: string, name: string): Promise<string> {
  const boundedParent = assertGuestPath(parent, [GUEST_RUNTIME_ROOT]);
  if (!/^[a-zA-Z0-9_.-]{1,120}$/.test(name)) throw new Error('Invalid stable guest runtime directory name');
  const { uid, gid } = await getGuestRuntimeIdentity();
  const target = assertGuestPath(path.posix.join(boundedParent, name), [boundedParent]);
  await runGuest([
    'sh', '-c',
    [
      'set -eu', 'umask 077',
      'sudo install -d -m 0700 -o "$3" -g "$4" "$1"',
      '[ "$(realpath "$1")" = "$1" ]',
      'sudo install -d -m 0700 -o "$3" -g "$4" "$2"',
      '[ "$(realpath "$2")" = "$2" ]',
      '[ "$(stat -c %u:%g "$2")" = "$3:$4" ]',
    ].join('; '),
    'sulla-stable-guest-mkdir', boundedParent, target, String(uid), String(gid),
  ]);
  return await existingGuestPath(target, [boundedParent]);
}

/** Create or reopen a validated directory tree in one guest runtime round trip. */
export async function ensureGuestRuntimeDirectories(parent: string, relativeNames: string[]): Promise<string[]> {
  const boundedParent = assertGuestPath(parent, [GUEST_RUNTIME_ROOT]);
  const targets = relativeNames.map(name => {
    const segments = name.split('/');
    if (segments.length === 0 || segments.some(segment => !/^[a-zA-Z0-9_.-]{1,120}$/.test(segment))) {
      throw new Error('Invalid stable guest runtime directory name');
    }
    return assertGuestPath(path.posix.join(boundedParent, ...segments), [boundedParent]);
  });
  const { uid, gid } = await getGuestRuntimeIdentity();
  await runGuest([
    'sh', '-c',
    [
      'set -eu', 'umask 077',
      'parent="$1"; uid="$2"; gid="$3"; root="$4"; shift 4',
      '[ "$(realpath -m "$parent")" = "$parent" ]',
      'sudo install -d -m 0700 -o "$uid" -g "$gid" "$parent"',
      '[ "$(realpath "$parent")" = "$parent" ]',
      'case "$parent" in "$root"|"$root"/*) ;; *) exit 73;; esac',
      [
        'for target; do',
        'case "$target" in "$parent"/*) ;; *) exit 73;; esac',
        '[ "$(realpath -m "$target")" = "$target" ]',
        'sudo install -d -m 0700 -o "$uid" -g "$gid" "$target"',
        '[ "$(realpath "$target")" = "$target" ]',
        '[ "$(stat -c %u:%g "$target")" = "$uid:$gid" ]',
        'done',
      ].join('\n'),
    ].join('; '),
    'sulla-stable-guest-mkdirs', boundedParent, String(uid), String(gid), GUEST_RUNTIME_ROOT, ...targets,
  ]);
  return targets;
}

/** Prepare the private scratch directory without changing an existing worktree root. */
interface StableSeedRuntime {
  image: string;
  identity?: () => Promise<GuestRuntimeIdentity>;
}

async function configuredSeedIdentity(): Promise<GuestRuntimeIdentity> {
  const login = sullaRuntimeGuestUser();
  if (!login?.name || !Number.isSafeInteger(login.uid) || login.uid <= 0) throw new Error('Missing guest seed identity');
  const identity = await getGuestRuntimeIdentity();
  if (identity.uid !== login.uid) throw new Error('Guest seed identity does not match the configured account');
  return identity;
}

/**
 * Initialize a stable conversation workspace from a clean VM worktree once.
 * The marker lives inside .git, so it never dirties the worker checkout. The
 * staged clone and marker move into place together; a crash cannot publish a
 * half-cloned workspace as resumable.
 */
export async function seedGitWorktreeIntoStableGuest(source: string, target: string, existingJobKey: string | undefined, runtime: StableSeedRuntime): Promise<string> {
  const identity = await (runtime.identity ?? configuredSeedIdentity)();
  if (![identity?.uid, identity?.gid].every(id => Number.isSafeInteger(id) && id > 0)) throw new Error('Invalid guest seed identity');
  if (!runtime.image || runtime.image.startsWith('-')) throw new Error('Missing trusted seed image');
  if (/[\r\n\0]/.test(source)) throw new Error('Invalid stable seed path');
  const normalizedSource = path.posix.resolve(source);
  if (normalizedSource !== '/mnt/worktrees' && !normalizedSource.startsWith('/mnt/worktrees/')) {
    throw new Error('Container workspacePath must be an existing worktree under /mnt/worktrees');
  }
  const boundedTarget = assertGuestPath(target, [GUEST_CONVERSATIONS_ROOT]);
  if (existingJobKey && !/^[a-zA-Z0-9_.-]+$/.test(existingJobKey)) throw new Error('Invalid existing worktree job key');
  const workspace = await runGuest([
    '/usr/bin/python3', '-IS', '-c', seedGitlinks + '\n' + seedBroker, normalizedSource, boundedTarget, GUEST_CONVERSATIONS_ROOT,
    GUEST_AGENT_WORKSPACES_ROOT, '/mnt/data/.sulla-stable-seed', String(identity.uid), String(identity.gid),
    runtime.image, String(WORKSPACE_DISK_RESERVE_KIB), existingJobKey ?? '', seedReader + '\n' + seedPublisher,
  ], undefined, TRANSFER_TIMEOUT_MS);
  if (workspace === boundedTarget) return workspace;
  if (!existingJobKey || path.posix.dirname(workspace) !== GUEST_AGENT_WORKSPACES_ROOT) throw new Error('Invalid retained workspace');
  return assertGuestPath(workspace, [GUEST_AGENT_WORKSPACES_ROOT]);
}

export async function writeGuestFileAtomic(target: string, data: string | Buffer, mode = 0o600): Promise<void> {
  const boundedTarget = assertGuestPath(target);
  if (!Number.isInteger(mode) || mode < 0 || mode > 0o777) throw new Error('Invalid guest file mode');
  await runGuest([
    'sh', '-c',
    [
      'set -eu',
      'umask 077',
      'parent=$(realpath "$(dirname "$1")")',
      'case "$parent" in "$4"|"$4"/*) ;; *) exit 73;; esac',
      '[ ! -L "$1" ]',
      'next="$parent/.$(basename "$1").next-$3"',
      'trap \'rm -f -- "$next"\' EXIT',
      'cat > "$next"',
      'chmod "$2" "$next"',
      'mv -f -- "$next" "$1"',
      'trap - EXIT',
    ].join('; '),
    'sulla-guest-write', boundedTarget, mode.toString(8), crypto.randomUUID(), GUEST_RUNTIME_ROOT,
  ], data);
}

export async function chmodGuestPath(target: string, mode: number): Promise<void> {
  if (!Number.isInteger(mode) || mode < 0 || mode > 0o777) throw new Error('Invalid guest path mode');
  const resolved = await existingGuestPath(target);
  await runGuest(['chmod', mode.toString(8), '--', resolved]);
}

export async function chownGuestPath(target: string, identity: GuestRuntimeIdentity): Promise<void> {
  await chownGuestPaths([target], identity);
}

/** Validate and chown several bounded guest paths in one runtime round trip. */
export async function chownGuestPaths(targets: string[], identity: GuestRuntimeIdentity): Promise<void> {
  if (![identity.uid, identity.gid].every(value => Number.isSafeInteger(value) && value >= 0)) {
    throw new Error('Invalid guest path ownership');
  }
  const boundedTargets = targets.map(target => assertGuestPath(target));
  if (boundedTargets.length === 0) return;
  await runGuest([
    'sh', '-c',
    [
      'set -eu',
      'uid="$1"; gid="$2"; root="$3"; shift 3',
      [
        'for target; do',
        'resolved=$(realpath "$target")',
        'case "$resolved" in "$root"|"$root"/*) ;; *) exit 73;; esac',
        'sudo chown -hR "$uid:$gid" -- "$resolved"',
        '[ "$(stat -c %u:%g "$resolved")" = "$uid:$gid" ]',
        '[ -w "$resolved" ] && [ -x "$resolved" ]',
        'done',
      ].join('\n'),
    ].join('; '),
    'sulla-guest-chown', String(identity.uid), String(identity.gid), GUEST_RUNTIME_ROOT, ...boundedTargets,
  ]);
}

export async function removeGuestPathAtomic(target: string): Promise<void> {
  const boundedTarget = assertGuestPath(target);
  if (boundedTarget === GUEST_RUNTIME_ROOT) throw new Error('Refusing to remove the guest runtime root');
  await runGuest([
    'sh', '-c',
    [
      'set -eu',
      '[ -e "$1" ] || exit 0',
      'resolved=$(realpath "$1")',
      'case "$resolved" in "$3"/*) ;; *) exit 73;; esac',
      '[ "$resolved" != "$3" ]',
      'parent=$(dirname "$resolved")',
      'tombstone="$parent/.$(basename "$resolved").deleting-$2"',
      'mv -- "$resolved" "$tombstone"',
      'rm -rf -- "$tombstone"',
    ].join('; '),
    'sulla-guest-remove', boundedTarget, crypto.randomUUID(), GUEST_RUNTIME_ROOT,
  ]);
}

function spawnCapture(command: string, args: string[], timeoutMs = COMMAND_TIMEOUT_MS): Promise<string> {
  return new Promise((resolve, reject) => {
    const proc = childProcess.spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      proc.kill('SIGKILL');
      reject(new Error(`${ command } timed out`));
    }, timeoutMs);
    timer.unref();
    proc.stdout.on('data', chunk => { stdout = boundedAppend(stdout, chunk) });
    proc.stderr.on('data', chunk => { stderr = boundedAppend(stderr, chunk) });
    proc.once('error', error => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    proc.once('close', code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) resolve(stdout.trim());
      else reject(new Error(safeErrorText(stderr) || `${ command } exited ${ code }`));
    });
  });
}

async function pipeToGuest(
  sourceCommand: string,
  sourceArgs: string[],
  guestArgs: string[],
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const source = childProcess.spawn(sourceCommand, sourceArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
    const guest = childProcess.spawn(paths.sullaRuntime, ['exec', '--', ...guestArgs], {
      env:   guestEnvironment(),
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    let sourceError = '';
    let guestError = '';
    let sourceCode: number | null = null;
    let guestCode: number | null = null;
    let settled = false;
    const stop = () => {
      source.stdout.unpipe(guest.stdin);
      if (source.exitCode === null) source.kill('SIGKILL');
      if (guest.exitCode === null) guest.kill('SIGKILL');
    };
    const fail = (message: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stop();
      reject(new Error(message));
    };
    const finish = () => {
      if (settled || sourceCode === null || guestCode === null) return;
      settled = true;
      clearTimeout(timer);
      if (sourceCode === 0 && guestCode === 0) resolve();
      else reject(GuestDiskFullError.fromGuestFailure(
        safeErrorText(guestError) || safeErrorText(sourceError), `Guest transfer failed (${ sourceCode }/${ guestCode })`,
      ));
    };
    const timer = setTimeout(() => fail('Guest transfer timed out'), TRANSFER_TIMEOUT_MS);
    timer.unref();
    source.stderr.on('data', chunk => { sourceError = boundedAppend(sourceError, chunk) });
    guest.stderr.on('data', chunk => { guestError = boundedAppend(guestError, chunk) });
    guest.stdin.on('error', error => {
      if ((error as NodeJS.ErrnoException).code === 'EPIPE') {
        if (source.exitCode === null) source.kill('SIGKILL');
        return;
      }
      fail('Guest transfer input failed');
    });
    source.once('error', () => fail('Guest transfer source failed to start'));
    guest.once('error', () => fail('Guest transfer destination failed to start'));
    source.once('close', code => { sourceCode = code ?? 1; finish() });
    guest.once('close', code => {
      guestCode = code ?? 1;
      if (guestCode !== 0 && source.exitCode === null) source.kill('SIGKILL');
      finish();
    });
    source.stdout.pipe(guest.stdin);
  });
}

export async function seedGitWorktreeIntoGuest(source: string, jobKey: string): Promise<string> {
  const expectedRoot = '/mnt/worktrees';
  const resolved = fs.realpathSync(source);
  const allowedRoot = fs.realpathSync(expectedRoot);
  if ((!resolved.startsWith(allowedRoot + path.sep) && resolved !== allowedRoot) || !fs.statSync(resolved).isDirectory()) {
    throw new Error('Container workspacePath must be an existing worktree under /mnt/worktrees');
  }
  if (!fs.statSync(resolved).isDirectory()) throw new Error(`Container workspacePath is not a directory: ${ source }`);
  const git = (...args: string[]) => spawnCapture('git', ['-C', resolved, ...args]);
  const [top, commonGitDir, head, branch, remoteUrl, dirty] = await Promise.all([
    git('rev-parse', '--show-toplevel'),
    git('rev-parse', '--path-format=absolute', '--git-common-dir'),
    git('rev-parse', 'HEAD'),
    git('symbolic-ref', '--quiet', '--short', 'HEAD').catch(() => ''),
    git('remote', 'get-url', 'origin').catch(() => ''),
    git('status', '--porcelain=v1', '--untracked-files=normal'),
  ]);
  if (dirty) throw new Error('Container workspacePath must be clean before guest transport; commit or preserve every source change first');
  if (fs.realpathSync(top) !== resolved) throw new Error('container workspacePath must be a Git worktree root');
  if (/[^\x20-\x7e]/.test(branch) || /[\0\r\n]/.test(remoteUrl)) throw new Error('Container workspacePath has invalid Git metadata');
  let parsed: URL | undefined;
  try { parsed = new URL(remoteUrl) } catch { /* scp-style SSH remote or absent */ }
  if (parsed?.username || parsed?.password) throw new Error('Refusing to transport a Git remote containing credentials');
  if (branch && await git('rev-parse', `refs/heads/${ branch }`) !== head) {
    throw new Error('Container workspacePath branch moved while preparing guest transport');
  }
  const sourceRemoteHead = branch
    ? await git('rev-parse', `refs/remotes/origin/${ branch }`).catch(() => '')
    : '';

  const repository = path.basename(path.dirname(commonGitDir));
  const prefix = `${ repository }-${ branch || `detached-${ head.slice(0, 12) }` }-${ jobKey }-`;
  const checkout = await createGuestRuntimeDirectory(GUEST_AGENT_WORKSPACES_ROOT, prefix);
  const bundle = assertGuestPath(`${ checkout }.bundle-${ crypto.randomUUID() }`, [GUEST_AGENT_WORKSPACES_ROOT]);
  const approvedRef = branch ? `refs/heads/${ branch }` : 'HEAD';
  try {
    await pipeToGuest('git', ['-C', resolved, 'bundle', 'create', '-', approvedRef], [
      'sh', '-c',
      [
        'set -eu',
        'umask 077',
        'cat > "$1"',
        'git clone --no-local "$1" "$2" >/dev/null 2>&1',
        'git -C "$2" checkout --detach "$4" >/dev/null 2>&1',
        '[ "$(git -C "$2" rev-parse HEAD)" = "$4" ]',
        'if [ -n "$3" ]; then git -C "$2" checkout -B "$3" "$4" >/dev/null 2>&1; fi',
        'if [ -n "$5" ]; then git -C "$2" remote set-url origin "$5"; fi',
        'if [ -n "$3" ]; then if [ -n "$6" ]; then git -C "$2" update-ref "refs/remotes/origin/$3" "$6"; else git -C "$2" update-ref -d "refs/remotes/origin/$3"; fi; fi',
        'rm -f -- "$1"',
      ].join('; '),
      'sulla-git-seed', bundle, checkout, branch, head, remoteUrl, sourceRemoteHead,
    ]);
    return checkout;
  } catch (error) {
    try { await removeGuestPathAtomic(checkout) } catch { /* retain original failure */ }
    try { await removeGuestPathAtomic(bundle) } catch { /* already absent */ }
    throw error;
  }
}

export type ContainerWorkspaceSeedResult = 'seeded' | 'already-seeded';

export interface ContainerWorkspaceSeedCaller {
  podId: string;
  workspacePath: string;
  origin?: 'desktop' | 'inventory';
}

interface WorkspaceSeedMetadata {
  branch: string;
  head: string;
  remoteUrl: string;
  remoteHead: string;
}

interface StagedWorkspaceSeed extends WorkspaceSeedMetadata {
  bundlePath: string;
}

/** Seeds clean Git checkouts into a worker's writable layer. */
export class ContainerWorkspaceSeeder {
  constructor(
    private readonly runGuestCommand: typeof runGuest = runGuest,
    private readonly pipe: typeof pipeToGuest = pipeToGuest,
    private readonly capture: typeof spawnCapture = spawnCapture,
    private readonly resolveVmPath: (source: string) => string = source => fs.realpathSync(source),
  ) {}

  async ensureDirectory(containerId: string, target: string, identity: GuestRuntimeIdentity): Promise<void> {
    this.assertContainerPath(target);
    this.assertIdentity(identity);
    await this.runGuestCommand([
      'docker', 'exec', '--user', '0:0', containerId, 'sh', '-c', [
        'set -eu',
        'mkdir -p -- "$1"',
        'chown "$2:$3" -- "$1"',
        'chmod u+rwx -- "$1"',
      ].join('; '),
      'sulla-workspace-directory', target, String(identity.uid), String(identity.gid),
    ]);
  }

  /** Stages caller-container seeds and the in-container working directory before Docker starts the worker. */
  async startWithSeed(
    containerId: string,
    target: string,
    identity: GuestRuntimeIdentity,
    start: () => Promise<void>,
    source?: string,
    caller?: ContainerWorkspaceSeedCaller,
    jobId = 'workspace',
    preserveExistingWorkspace = false,
  ): Promise<void> {
    this.assertContainerIdentity(containerId, 'worker');
    this.assertContainerPath(target);
    this.assertIdentity(identity);
    let staged: StagedWorkspaceSeed | undefined;
    let vmSource: string | undefined;
    if (source && !preserveExistingWorkspace) {
      if (this.isLegacyVmWorkspace(source)) vmSource = this.resolveLegacyVmWorkspace(source);
      else {
        if (!caller) throw new Error('Container workspacePath requires a verified caller container');
        staged = await this.stageCallerContainerSeed(source, containerId, identity, caller, jobId);
      }
    }
    if (!preserveExistingWorkspace) await this.prepareDirectoryBeforeStart(containerId, target, jobId);
    await start();
    if (preserveExistingWorkspace) return;
    await this.ensureDirectory(containerId, target, identity);
    if (staged) await this.installStagedSeed(staged, containerId, target, identity);
    else if (vmSource) await this.seedLegacyVmWorkspace(vmSource, containerId, target, identity);
  }

  async seed(
    source: string,
    containerId: string,
    target: string,
    identity: GuestRuntimeIdentity,
    caller?: ContainerWorkspaceSeedCaller,
    jobId = 'workspace',
  ): Promise<ContainerWorkspaceSeedResult> {
    if (this.isLegacyVmWorkspace(source)) {
      return await this.seedLegacyVmWorkspace(this.resolveLegacyVmWorkspace(source), containerId, target, identity);
    }
    if (!caller) throw new Error('Container workspacePath requires a verified caller container');
    const staged = await this.stageCallerContainerSeed(source, containerId, identity, caller, jobId);
    return await this.installStagedSeed(staged, containerId, target, identity);
  }

  private isLegacyVmWorkspace(source: string): boolean {
    return source === '/mnt/worktrees' || source.startsWith('/mnt/worktrees/');
  }

  private async stageCallerContainerSeed(
    source: string,
    childContainerId: string,
    identity: GuestRuntimeIdentity,
    caller: ContainerWorkspaceSeedCaller,
    jobId: string,
  ): Promise<StagedWorkspaceSeed> {
    this.assertContainerIdentity(caller.podId, 'caller');
    this.assertContainerIdentity(childContainerId, 'worker');
    this.assertContainerPath(caller.workspacePath);
    this.assertContainerPath(source);
    this.assertIdentity(identity);
    if (caller.origin === 'inventory') throw new Error('Workspace seeds require a live verified caller container binding');
    if (/[\r\n\0]/.test(source)) throw new Error('Invalid container workspacePath source');

    const resolvedOutput = await this.runGuestCommand([
      'docker', 'exec', '--user', String(identity.uid) + ':' + String(identity.gid), caller.podId, 'sh', '-c', [
        'set -eu',
        'source=$(realpath -- "$1")',
        'workspace=$(realpath -- "$2")',
        'temporary=$(realpath -- /tmp)',
        '[ -d "$source" ]',
        'printf "%s\\n%s\\n%s" "$source" "$workspace" "$temporary"',
      ].join('; '),
      'sulla-workspace-resolve', source, caller.workspacePath,
    ]);
    const [resolved, workspaceRoot, temporaryRoot, ...extra] = resolvedOutput.split('\n');
    if (extra.length || !resolved || !workspaceRoot || !temporaryRoot ||
      ![resolved, workspaceRoot, temporaryRoot].every(candidate => path.posix.isAbsolute(candidate) && path.posix.normalize(candidate) === candidate)) {
      throw new Error('Caller container returned an invalid workspacePath resolution');
    }
    if (!this.isInside(workspaceRoot, resolved) && !this.isInside(temporaryRoot, resolved)) {
      throw new Error('Container workspacePath must resolve inside the caller working directory or /tmp');
    }

    const metadata = await this.inspectRepository(resolved, identity, caller.podId);
    const bundleName = 'sulla-agent-workspace-' + crypto.randomUUID() + '.bundle';
    const bundlePath = '/tmp/' + bundleName;
    const tempDirectory = await this.createJobTempDirectory('seed', jobId);
    let operationError: unknown;
    try {
      await this.runGuestCommand([
        'sh', '-c', [
          'set -eu',
          'directory="$1"; source_container="$2"; source_path="$3"; ref="$4"; bundle="$5"; destination="$6"; uid="$7"; gid="$8"',
          'docker exec --user "$uid:$gid" "$source_container" git -C "$source_path" bundle create - "$ref" > "$bundle"',
          '[ -s "$bundle" ]',
          'docker cp "$bundle" "$destination"',
        ].join('; '),
        'sulla-workspace-stage', tempDirectory, caller.podId, resolved,
        metadata.branch ? 'refs/heads/' + metadata.branch : 'HEAD',
        tempDirectory + '/' + bundleName, childContainerId + ':' + bundlePath,
        String(identity.uid), String(identity.gid),
      ]);
    } catch (error) {
      operationError = error;
    }
    try {
      await this.removeJobTempDirectory(tempDirectory, 'seed', jobId);
    } catch (cleanupError) {
      if (operationError) throw new AggregateError([operationError, cleanupError], 'Workspace seed staging and cleanup both failed');
      throw cleanupError;
    }
    if (operationError) throw operationError;
    return { ...metadata, bundlePath };
  }

  private async seedLegacyVmWorkspace(
    resolved: string,
    containerId: string,
    target: string,
    identity: GuestRuntimeIdentity,
  ): Promise<ContainerWorkspaceSeedResult> {
    this.assertContainerPath(target);
    this.assertContainerIdentity(containerId, 'worker');
    this.assertIdentity(identity);
    const metadata = await this.inspectRepository(resolved, identity);
    const bundleName = 'sulla-agent-workspace-' + crypto.randomUUID() + '.bundle';
    const state = await this.assertEmptyTarget(containerId, target);
    if (state === 'existing') return 'already-seeded';
    await this.pipe('git', [
      '-C', resolved, 'bundle', 'create', '-', metadata.branch ? 'refs/heads/' + metadata.branch : 'HEAD',
    ], [
      'docker', 'exec', '--interactive', '--user', '0:0', containerId, 'sh', '-c', this.installScript(true),
      'sulla-workspace-seed', target, metadata.branch, metadata.head, metadata.remoteUrl, metadata.remoteHead,
      String(identity.uid), String(identity.gid), '/tmp/' + bundleName,
    ]);
    return 'seeded';
  }

  private async installStagedSeed(
    staged: StagedWorkspaceSeed,
    containerId: string,
    target: string,
    identity: GuestRuntimeIdentity,
  ): Promise<ContainerWorkspaceSeedResult> {
    this.assertContainerPath(target);
    this.assertContainerIdentity(containerId, 'worker');
    this.assertIdentity(identity);
    const state = await this.assertEmptyTarget(containerId, target, staged.bundlePath);
    if (state === 'existing') return 'already-seeded';
    const result = await this.runGuestCommand([
      'docker', 'exec', '--user', '0:0', containerId, 'sh', '-c', this.installScript(false),
      'sulla-workspace-seed', target, staged.branch, staged.head, staged.remoteUrl, staged.remoteHead,
      String(identity.uid), String(identity.gid), staged.bundlePath,
    ]);
    if (result !== 'seeded') throw new Error('Worker workspace ' + target + ' is occupied and cannot be replaced');
    return 'seeded';
  }

  private async assertEmptyTarget(containerId: string, target: string, bundlePath = ''): Promise<'empty' | 'existing'> {
    const result = await this.runGuestCommand([
      'docker', 'exec', '--user', '0:0', containerId, 'sh', '-c', [
        'set -eu',
        'target="$1"; bundle="$2"',
        'if [ -d "$target/.git" ] && git -C "$target" rev-parse --is-inside-work-tree >/dev/null 2>&1; then [ -z "$bundle" ] || rm -f -- "$bundle"; printf existing; exit 0; fi',
        'mkdir -p -- "$target"',
        'if [ -n "$(find "$target" -mindepth 1 -maxdepth 1 -print -quit)" ]; then [ -z "$bundle" ] || rm -f -- "$bundle"; printf occupied; exit 0; fi',
        'printf empty',
      ].join('; '),
      'sulla-workspace-inspect', target, bundlePath,
    ]);
    if (result === 'occupied') throw new Error('Worker workspace ' + target + ' is occupied and cannot be replaced');
    if (result !== 'empty' && result !== 'existing') throw new Error('Unexpected workspace inspection result: ' + result);
    return result;
  }

  private installScript(bundleOnStdin: boolean): string {
    return [
      'set -eu',
      'target="$1"; branch="$2"; head="$3"; remote="$4"; remote_head="$5"; uid="$6"; gid="$7"; bundle="$8"',
      'umask 077',
      'failed=1',
      'trap \'rm -f -- "$bundle"; [ "$failed" = 0 ] || rm -rf -- "$target"\' EXIT',
      ...(bundleOnStdin ? ['cat > "$bundle"'] : []),
      'git clone --no-local --no-checkout "$bundle" "$target" >/dev/null 2>&1',
      'git -C "$target" checkout --detach "$head" >/dev/null 2>&1',
      '[ "$(git -C "$target" rev-parse HEAD)" = "$head" ]',
      'if [ -n "$branch" ]; then git -C "$target" checkout -B "$branch" "$head" >/dev/null 2>&1; fi',
      'if [ -n "$remote" ]; then git -C "$target" remote set-url origin "$remote"; fi',
      'if [ -n "$branch" ]; then if [ -n "$remote_head" ]; then git -C "$target" update-ref "refs/remotes/origin/$branch" "$remote_head"; else git -C "$target" update-ref -d "refs/remotes/origin/$branch"; fi; fi',
      'chown -hR "$uid:$gid" -- "$target"',
      'failed=0',
      'printf seeded',
    ].join('; ');
  }

  private async inspectRepository(sourcePath: string, identity: GuestRuntimeIdentity, sourceContainerId?: string): Promise<WorkspaceSeedMetadata> {
    const git = (...args: string[]) => sourceContainerId
      ? this.runGuestCommand(['docker', 'exec', '--user', String(identity.uid) + ':' + String(identity.gid), sourceContainerId, 'git', '-C', sourcePath, ...args])
      : this.capture('git', ['-C', sourcePath, ...args]);
    const [top, head, branch, remoteUrl, dirty] = await Promise.all([
      git('rev-parse', '--show-toplevel'),
      git('rev-parse', 'HEAD'),
      git('symbolic-ref', '--quiet', '--short', 'HEAD').catch(() => ''),
      git('remote', 'get-url', 'origin').catch(() => ''),
      git('status', '--porcelain=v1', '--untracked-files=normal'),
    ]);
    const resolvedTop = sourceContainerId ? path.posix.resolve(top) : this.resolveVmPath(top);
    if (dirty) throw new Error('Container workspacePath must be clean before it can seed a worker checkout');
    if (resolvedTop !== sourcePath) throw new Error('container workspacePath must be a Git worktree root');
    if (/[^\x20-\x7e]/.test(branch) || /[\0\r\n]/.test(remoteUrl)) throw new Error('Container workspacePath has invalid Git metadata');
    let parsed: URL | undefined;
    try { parsed = new URL(remoteUrl) } catch { /* scp-style SSH remote or absent */ }
    if (parsed?.username || parsed?.password) throw new Error('Refusing to transport a Git remote containing credentials');
    if (branch && await git('rev-parse', 'refs/heads/' + branch) !== head) {
      throw new Error('Container workspacePath branch moved while preparing workspace seed');
    }
    const remoteHead = branch ? await git('rev-parse', 'refs/remotes/origin/' + branch).catch(() => '') : '';
    return { branch, head, remoteUrl, remoteHead };
  }

  private resolveLegacyVmWorkspace(source: string): string {
    if (!this.isLegacyVmWorkspace(source)) {
      throw new Error('Container workspacePath must be under /mnt/worktrees or inside the verified caller container');
    }
    const root = this.resolveVmPath('/mnt/worktrees');
    const resolved = this.resolveVmPath(source);
    if (!this.isInside(root, resolved) || !fs.statSync(resolved).isDirectory()) {
      throw new Error('Container workspacePath must resolve to an existing worktree under /mnt/worktrees');
    }
    return resolved;
  }

  private async prepareDirectoryBeforeStart(containerId: string, target: string, jobId: string): Promise<void> {
    const tempDirectory = await this.createJobTempDirectory('directory', jobId);
    let operationError: unknown;
    try {
      await this.runGuestCommand([
        'sh', '-c', [
          'set -eu',
          'root="$1/root"; target="$2"; container="$3"',
          'mkdir -p -- "$root$target"',
          'docker cp "$root/." "$container:/"',
        ].join('; '),
        'sulla-workspace-directory-stage', tempDirectory, target, containerId,
      ]);
    } catch (error) {
      operationError = error;
    }
    try {
      await this.removeJobTempDirectory(tempDirectory, 'directory', jobId);
    } catch (cleanupError) {
      if (operationError) throw new AggregateError([operationError, cleanupError], 'Workspace directory preparation and cleanup both failed');
      throw cleanupError;
    }
    if (operationError) throw operationError;
  }

  private async createJobTempDirectory(kind: 'seed' | 'directory', jobId: string): Promise<string> {
    const job = jobId.replace(/[^a-zA-Z0-9_.-]/g, '-').slice(0, 64) || 'workspace';
    const result = await this.runGuestCommand([
      'sh', '-c', 'set -eu; umask 077; mktemp -d -- "/tmp/sulla-agent-workspace-' + kind + '-$1-XXXXXXXX"',
      'sulla-workspace-temp', job,
    ]);
    const prefix = '/tmp/sulla-agent-workspace-' + kind + '-' + job + '-';
    if (!result.startsWith(prefix) || !/^\/tmp\/[a-zA-Z0-9_.-]+$/.test(result) || path.posix.dirname(result) !== '/tmp') {
      throw new Error('Guest runtime returned an invalid workspace seed temp directory');
    }
    return result;
  }

  private async removeJobTempDirectory(directory: string, kind: 'seed' | 'directory', jobId: string): Promise<void> {
    const job = jobId.replace(/[^a-zA-Z0-9_.-]/g, '-').slice(0, 64) || 'workspace';
    const prefix = '/tmp/sulla-agent-workspace-' + kind + '-' + job + '-';
    if (!directory.startsWith(prefix) || path.posix.dirname(directory) !== '/tmp') {
      throw new Error('Refusing to remove an unowned workspace temp directory');
    }
    await this.runGuestCommand(['rm', '-rf', '--', directory]);
  }

  private isInside(root: string, candidate: string): boolean {
    const relative = path.posix.relative(root, candidate);
    return relative === '' || (relative !== '..' && !relative.startsWith('../') && !path.posix.isAbsolute(relative));
  }

  private assertContainerIdentity(identity: string, label: string): void {
    if (!identity || /[\0\r\n]/.test(identity)) throw new Error('Invalid ' + label + ' container identity');
  }

  private assertContainerPath(candidate: string): void {
    if (typeof candidate !== 'string' || !path.posix.isAbsolute(candidate) || /[:\0\r\n]/.test(candidate) || path.posix.normalize(candidate) !== candidate) {
      throw new Error('Worker workspace must be a normalized absolute container path');
    }
  }

  private assertIdentity(identity: GuestRuntimeIdentity): void {
    if (![identity.uid, identity.gid].every(value => Number.isSafeInteger(value) && value >= 0)) {
      throw new Error('Invalid worker container ownership');
    }
  }
}
const workspaceCleanup = new GuestWorkspaceCleanupInspector({
  ephemeralRoot:  GUEST_AGENT_WORKSPACES_ROOT,
  persistentRoot: GUEST_CONVERSATIONS_ROOT,
});

export async function inspectGuestWorkspaceForCleanup(workspacePath: string): Promise<GuestWorkspaceCleanupDecision> {
  return await workspaceCleanup.inspect(workspacePath);
}

const contentAddressedSeeds = new Map<string, Promise<string>>();
const directoryDigests = new Map<string, string>();

function hashDirectoryTree(root: string): string {
  const hash = crypto.createHash('sha256');
  const visit = (directory: string, relative = '') => {
    for (const name of fs.readdirSync(directory).sort()) {
      const absolute = path.join(directory, name);
      const childRelative = path.posix.join(relative, name);
      const stat = fs.lstatSync(absolute);
      hash.update(`${ childRelative }\0${ stat.mode }\0`);
      if (stat.isDirectory()) visit(absolute, childRelative);
      else if (stat.isSymbolicLink()) hash.update(`link\0${ fs.readlinkSync(absolute) }\0`);
      else if (stat.isFile()) hash.update(fs.readFileSync(absolute));
      else throw new Error(`Guest seed source contains unsupported entry: ${ absolute }`);
    }
  };
  visit(root);
  const digest = hash.digest('hex');
  directoryDigests.set(root, digest);
  return digest;
}

/**
 * Seed immutable directory content once per digest and reuse it across containers.
 * The caller must mount the returned guest directory read-only; shared seeds are
 * intentionally not lifecycle cleanup paths.
 */
export async function seedContentAddressedDirectoryIntoGuest(source: string, parent: string, label: string): Promise<string> {
  const resolved = fs.realpathSync(source);
  if (!fs.statSync(resolved).isDirectory()) throw new Error(`Guest seed source is not a directory: ${ source }`);
  const boundedParent = assertGuestPath(parent, [GUEST_RUNTIME_ROOT]);
  const safeLabel = label.replace(/[^a-zA-Z0-9_.-]/g, '-').slice(0, 40) || 'seed';
  // Packaged docs are immutable for the process lifetime; hash them once per app run.
  const digest = directoryDigests.get(resolved) ?? hashDirectoryTree(resolved);
  const target = assertGuestPath(path.posix.join(boundedParent, `${ safeLabel }-${ digest }`), [boundedParent]);
  const cacheKey = `${ resolved }\0${ target }`;
  let seeded = contentAddressedSeeds.get(cacheKey);
  if (!seeded) {
    seeded = (async() => {
      const { uid, gid } = await getGuestRuntimeIdentity();
      const status = await runGuest([
        'sh', '-c',
        [
          'set -eu', 'umask 077',
          'sudo install -d -m 0700 -o "$3" -g "$4" "$1"',
          '[ "$(realpath "$1")" = "$1" ]',
          'case "$2" in "$1"/*) ;; *) exit 73;; esac',
          '[ ! -L "$2" ]',
          'if [ -f "$2/.sulla-content-digest" ] && [ "$(cat "$2/.sulla-content-digest")" = "$5" ]; then printf hit; exit 0; fi',
          'if [ -e "$2" ]; then resolved=$(realpath "$2"); [ "$resolved" = "$2" ]; case "$resolved" in "$1"/*) ;; *) exit 73;; esac; sudo rm -rf -- "$resolved"; fi',
          'sudo install -d -m 0700 -o "$3" -g "$4" "$2"',
          'printf miss',
        ].join('; '),
        'sulla-content-seed', boundedParent, target, String(uid), String(gid), digest,
      ]);
      if (status === 'miss') {
        await pipeToGuest('tar', ['-C', resolved, '-cf', '-', '.'], [
          'sh', '-c',
          [
            'set -eu',
            'target=$(realpath "$1")',
            'case "$target" in "$2"/*) ;; *) exit 73;; esac',
            'tar --no-same-owner -C "$target" -xf -',
            'sudo chown -hR "$4:$5" -- "$target"',
            'printf "%s" "$3" > "$target/.sulla-content-digest"',
            'chmod 0400 "$target/.sulla-content-digest"',
          ].join('; '),
          'sulla-content-seed-transfer', target, boundedParent, digest, String(uid), String(gid),
        ]);
      }
      return target;
    })();
    contentAddressedSeeds.set(cacheKey, seeded);
    seeded.catch(() => contentAddressedSeeds.delete(cacheKey));
  }
  return await seeded;
}

export async function seedDirectoryIntoGuest(source: string, parent: string, prefix: string): Promise<string> {
  const resolved = fs.realpathSync(source);
  if (!fs.statSync(resolved).isDirectory()) throw new Error(`Guest seed source is not a directory: ${ source }`);
  const target = await createGuestRuntimeDirectory(parent, prefix);
  try {
    await pipeToGuest('tar', ['-C', resolved, '-cf', '-', '.'], [
      'sh', '-c', 'set -eu; target=$(realpath "$1"); case "$target" in "$2"/*) ;; *) exit 73;; esac; tar -C "$target" -xf -',
      'sulla-directory-seed', target, GUEST_RUNTIME_ROOT,
    ]);
    return target;
  } catch (error) {
    try { await removeGuestPathAtomic(target) } catch { /* retain original failure */ }
    throw error;
  }
}
