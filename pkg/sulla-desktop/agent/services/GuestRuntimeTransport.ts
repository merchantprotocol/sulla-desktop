// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import * as childProcess from 'node:child_process';
import crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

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

export async function createGuestRuntimeDirectory(parent: string, prefix: string, options: { parentMode?: number; owner?: GuestRuntimeIdentity } = {}): Promise<string> {
  const boundedParent = assertGuestPath(parent, [GUEST_RUNTIME_ROOT]);
  const safePrefix = prefix.replace(/[^a-zA-Z0-9_.-]/g, '-').slice(0, 80) || 'runtime-';
  const parentMode = options.parentMode ?? 0o700;
  if (parentMode !== 0o700 && parentMode !== 0o711) throw new Error('Invalid guest runtime parent mode');
  const runtimeIdentity = await getGuestRuntimeIdentity();
  const owner = options.owner ?? runtimeIdentity;
  if (![owner.uid, owner.gid].every(value => Number.isSafeInteger(value) && value >= 0)) throw new Error('Invalid guest directory ownership');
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
      'sudo install -d -m "$6" -o "$3" -g "$4" "$1"',
      'parent=$(realpath "$1")',
      'case "$parent" in "$5"|"$5"/*) ;; *) exit 73;; esac',
      '[ "$(stat -c %u:%g "$parent")" = "$3:$4" ]',
      '[ -w "$parent" ] && [ -x "$parent" ]',
      'created=$(mktemp -d "$parent/$2XXXXXXXX")',
      'sudo chown -h "$7:$8" "$created"',
      'sudo chmod 0700 "$created"',
      'printf "%s" "$created"',
    ].join('; '),
    'sulla-guest-mkdir', boundedParent, safePrefix, String(runtimeIdentity.uid), String(runtimeIdentity.gid), GUEST_RUNTIME_ROOT,
    parentMode.toString(8), String(owner.uid), String(owner.gid),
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

/** Legacy name kept only to fail closed for callers still passing a VM worktree. */
export async function seedGitWorktreeIntoStableGuest(
  _source: string,
  _target: string,
  _existingJobKey: string | undefined,
  _runtime: { image: string; identity?: () => Promise<GuestRuntimeIdentity> },
): Promise<string> {
  throw new Error('Legacy /mnt/worktrees seed transport is unsupported; use a verified caller-container checkout.');
}

export async function writeGuestFileAtomic(target: string, data: string | Buffer, mode = 0o600, owner?: GuestRuntimeIdentity): Promise<void> {
  const boundedTarget = assertGuestPath(target);
  if (!Number.isInteger(mode) || mode < 0 || mode > 0o777) throw new Error('Invalid guest file mode');
  if (owner && ![owner.uid, owner.gid].every(value => Number.isSafeInteger(value) && value >= 0)) throw new Error('Invalid guest file ownership');
  // The owner path uses sudo for chown/atomic rename; it's safe for workspace provider files only because their container bind is read-only (:ro).
  await runGuest([
    ...(owner ? ['sudo'] : []),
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
      ...(owner ? ['chown "$5:$6" "$next"'] : []),
      'chmod "$2" "$next"',
      'mv -f -- "$next" "$1"',
      'trap - EXIT',
    ].join('; '),
    'sulla-guest-write', boundedTarget, mode.toString(8), crypto.randomUUID(), GUEST_RUNTIME_ROOT,
    ...(owner ? [String(owner.uid), String(owner.gid)] : []),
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

export async function removeGuestPathAtomic(target: string, options: { asRoot?: boolean } = {}): Promise<void> {
  const boundedTarget = assertGuestPath(target);
  if (boundedTarget === GUEST_RUNTIME_ROOT) throw new Error('Refusing to remove the guest runtime root');
  await runGuest([
    ...(options.asRoot ? ['sudo'] : []),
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

export async function seedGitWorktreeIntoGuest(_source: string, _jobKey: string): Promise<string> {
  throw new Error('Legacy /mnt/worktrees seed transport is unsupported; use a verified caller-container checkout.');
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
  gitCommonDir: string;
  remoteUrl: string;
  remoteRef: string;
  remoteHead: string;
}

interface StagedWorkspaceSeed extends WorkspaceSeedMetadata {
  /** Exact temporary ref advertised by the bundle and explicitly fetched into staging. */
  seedRef: string;
  /** Worker-local staging path; copied only after the worker's mounts are verified. */
  bundlePath: string;
  /** Guest-side bundle remains outside the worker until its post-start mount check passes. */
  guestBundlePath: string;
  tempDirectory: string;
  jobId: string;
  bundleCopyAttempted: boolean;
}

interface CallerEffectiveMount {
  type: string;
  source: string;
  target: string;
  readWrite: boolean;
}

/** Seeds clean Git checkouts into a worker's writable layer. */
export class ContainerWorkspaceSeeder {
  constructor(
    private readonly runGuestCommand: typeof runGuest = runGuest,
    private readonly pipe: typeof pipeToGuest = pipeToGuest,
    _legacyVmCapture?: unknown,
    _legacyVmPathResolver?: unknown,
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

  async ensurePreservedDirectory(
    containerId: string,
    target: string,
    identity: GuestRuntimeIdentity,
    legacyWorkingDir?: string,
  ): Promise<void> {
    this.assertContainerPath(target);
    this.assertIdentity(identity);
    const fallbackDir = legacyWorkingDir && legacyWorkingDir !== target && !/[\r\n\0]/.test(legacyWorkingDir) && path.posix.isAbsolute(legacyWorkingDir)
      ? path.posix.resolve(legacyWorkingDir)
      : '';
    await this.runGuestCommand([
      'docker', 'exec', '--user', '0:0', containerId, 'sh', '-c', [
        'set -eu',
        '[ -d "$1" ] && exit 0',
        'if [ -n "$4" ] && [ "$4" != "$1" ] && [ -d "$4" ]; then mkdir -p -- "$(dirname -- "$1")"; ln -s -- "$4" "$1"; exit 0; fi',
        'mkdir -p -- "$1"',
        'chown "$2:$3" -- "$1"',
        'chmod u+rwx -- "$1"',
      ].join('; '),
      'sulla-workspace-preserved-directory', target, String(identity.uid), String(identity.gid), fallbackDir,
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
    legacyWorkingDir?: string,
  ): Promise<void> {
    this.assertContainerIdentity(containerId, 'worker');
    this.assertContainerPath(target);
    this.assertIdentity(identity);
    let staged: StagedWorkspaceSeed | undefined;
    let operationError: unknown;
    try {
      if (source && !preserveExistingWorkspace) {
        if (this.isLegacyVmWorkspace(source)) throw new Error('Legacy /mnt/worktrees workspace seeds are unsupported; seed from a verified caller container.');
        if (!caller) throw new Error('Container workspacePath requires a verified caller container');
        staged = await this.stageCallerContainerSeed(source, containerId, identity, caller, jobId);
      }
      if (!preserveExistingWorkspace) await this.prepareDirectoryBeforeStart(containerId, target, jobId);
      await start();
      if (preserveExistingWorkspace) {
        await this.ensurePreservedDirectory(containerId, target, identity, legacyWorkingDir);
      } else {
        await this.ensureDirectory(containerId, target, identity);
        if (staged) await this.installStagedSeed(staged, containerId, target, identity);
      }
    } catch (error) {
      operationError = error;
    }
    if (staged) {
      try { await this.disposeStagedSeed(staged, containerId); } catch (cleanupError) {
        if (operationError) throw new AggregateError([operationError, cleanupError], 'Workspace seed and staging cleanup both failed');
        throw cleanupError;
      }
    }
    if (operationError) throw operationError;
  }

  async seed(
    source: string,
    containerId: string,
    target: string,
    identity: GuestRuntimeIdentity,
    caller?: ContainerWorkspaceSeedCaller,
    jobId = 'workspace',
  ): Promise<ContainerWorkspaceSeedResult> {
    if (this.isLegacyVmWorkspace(source)) throw new Error('Legacy /mnt/worktrees workspace seeds are unsupported; seed from a verified caller container.');
    if (!caller) throw new Error('Container workspacePath requires a verified caller container');
    const staged = await this.stageCallerContainerSeed(source, containerId, identity, caller, jobId);
    let result: ContainerWorkspaceSeedResult | undefined;
    let operationError: unknown;
    try { result = await this.installStagedSeed(staged, containerId, target, identity); } catch (error) {
      operationError = error;
    }
    try { await this.disposeStagedSeed(staged, containerId); } catch (cleanupError) {
      if (operationError) throw new AggregateError([operationError, cleanupError], 'Workspace seed and staging cleanup both failed');
      throw cleanupError;
    }
    if (operationError) throw operationError;
    return result!;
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
    if (this.isLegacyVmWorkspace(resolved)) throw new Error('Legacy /mnt/worktrees workspace seeds are unsupported; seed from a verified caller container.');
    if (!this.isInside(workspaceRoot, resolved) && !this.isInside(temporaryRoot, resolved)) {
      throw new Error('Container workspacePath must resolve inside the caller working directory or /tmp');
    }

    // Provenance is proven against the root that actually contains the checkout.
    const seedRoot = this.isInside(workspaceRoot, resolved) ? workspaceRoot : temporaryRoot;
    const metadata = await this.inspectRepository(resolved, identity, caller.podId, seedRoot);
    const bundleName = 'sulla-agent-workspace-' + crypto.randomUUID() + '.bundle';
    const bundlePath = '/tmp/' + bundleName;
    const tempDirectory = await this.createJobTempDirectory('seed', jobId);
    const guestBundlePath = tempDirectory + '/' + bundleName;
    const seedRef = 'refs/sulla-agent-seeds/' + crypto.randomUUID();
    const branchRef = metadata.branch ? 'refs/heads/' + metadata.branch : '';
    let operationError: unknown;
    try {
      // Recheck the effective mount inventory immediately before creating the bundle.
      await this.assertCallerWorkspaceMountBacking(caller.podId, seedRoot, resolved, metadata.gitCommonDir);
      await this.runGuestCommand([
        'sh', '-c', [
          'set -euC',
          'source_container="$2"; source_path="$3"; seed_ref="$4"; no_ref_oid="$5"; head="$6"; branch_ref="$7"; remote_ref="$8"; remote_head="$9"; bundle="${10}"; uid="${11}"; gid="${12}"; remote_url="${13}"; git_common_dir="${14}"',
          '[ "$(docker exec --user "$uid:$gid" "$source_container" git -C "$source_path" rev-parse --show-toplevel)" = "$source_path" ]',
          '[ "$(docker exec --user "$uid:$gid" "$source_container" git -C "$source_path" rev-parse --path-format=absolute --git-common-dir)" = "$git_common_dir" ]',
          '[ -z "$(docker exec --user "$uid:$gid" "$source_container" git -C "$source_path" status --porcelain=v1 --untracked-files=normal)" ]',
          '[ "$(docker exec --user "$uid:$gid" "$source_container" git -C "$source_path" rev-parse HEAD)" = "$head" ]',
          '[ -z "$branch_ref" ] || [ "$(docker exec --user "$uid:$gid" "$source_container" git -C "$source_path" rev-parse "$branch_ref")" = "$head" ]',
          '[ "$(docker exec --user "$uid:$gid" "$source_container" git -C "$source_path" remote get-url origin 2>/dev/null || true)" = "$remote_url" ]',
          '[ -z "$remote_ref" ] || { [ -n "$remote_url" ] && [ -n "$remote_head" ] && [ "$(docker exec --user "$uid:$gid" "$source_container" git -C "$source_path" rev-parse "$remote_ref")" = "$remote_head" ]; }',
          'docker exec --user "$uid:$gid" "$source_container" git -C "$source_path" update-ref "$seed_ref" "$head" "$no_ref_oid"',
          'trap \'docker exec --user "$uid:$gid" "$source_container" git -C "$source_path" update-ref -d "$seed_ref" "$head" >/dev/null\' EXIT',
          '[ "$(docker exec --user "$uid:$gid" "$source_container" git -C "$source_path" rev-parse "$seed_ref")" = "$head" ]',
          // Revalidate again after creating the ref and immediately before bundling.
          '[ "$(docker exec --user "$uid:$gid" "$source_container" git -C "$source_path" rev-parse --show-toplevel)" = "$source_path" ]',
          '[ "$(docker exec --user "$uid:$gid" "$source_container" git -C "$source_path" rev-parse --path-format=absolute --git-common-dir)" = "$git_common_dir" ]',
          '[ "$(docker exec --user "$uid:$gid" "$source_container" git -C "$source_path" rev-parse HEAD)" = "$head" ]',
          '[ -z "$branch_ref" ] || [ "$(docker exec --user "$uid:$gid" "$source_container" git -C "$source_path" rev-parse "$branch_ref")" = "$head" ]',
          '[ "$(docker exec --user "$uid:$gid" "$source_container" git -C "$source_path" remote get-url origin 2>/dev/null || true)" = "$remote_url" ]',
          '[ -z "$remote_ref" ] || [ "$(docker exec --user "$uid:$gid" "$source_container" git -C "$source_path" rev-parse "$remote_ref")" = "$remote_head" ]',
          '[ -z "$(docker exec --user "$uid:$gid" "$source_container" git -C "$source_path" status --porcelain=v1 --untracked-files=normal)" ]',
          'if [ -n "$remote_ref" ]; then docker exec --user "$uid:$gid" "$source_container" git -C "$source_path" bundle create - "$seed_ref" "$remote_ref" > "$bundle"; else docker exec --user "$uid:$gid" "$source_container" git -C "$source_path" bundle create - "$seed_ref" > "$bundle"; fi',
          '[ -s "$bundle" ]',
          'docker exec --user "$uid:$gid" "$source_container" git -C "$source_path" update-ref -d "$seed_ref" "$head"',
          'trap - EXIT',
        ].join('; '),
        'sulla-workspace-stage', tempDirectory, caller.podId, resolved, seedRef,
        metadata.head.replace(/[a-f0-9]/gi, '0'), metadata.head, branchRef, metadata.remoteRef, metadata.remoteHead,
        guestBundlePath, String(identity.uid), String(identity.gid), metadata.remoteUrl, metadata.gitCommonDir,
      ]);
    } catch (error) {
      operationError = error;
    }
    if (operationError) {
      try { await this.removeJobTempDirectory(tempDirectory, 'seed', jobId); } catch (cleanupError) {
        throw new AggregateError([operationError, cleanupError], 'Workspace seed staging and cleanup both failed');
      }
      throw operationError;
    }
    return { ...metadata, seedRef, bundlePath, guestBundlePath, tempDirectory, jobId, bundleCopyAttempted: false };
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
    const state = await this.assertEmptyTarget(containerId, target, staged);
    if (state === 'existing') return 'already-seeded';
    staged.bundleCopyAttempted = true;
    await this.runGuestCommand(['docker', 'cp', staged.guestBundlePath, containerId + ':' + staged.bundlePath]);
    const result = await this.runGuestCommand([
      'docker', 'exec', '--user', '0:0', containerId, 'sh', '-c', this.installScript(false),
      'sulla-workspace-seed', target, staged.branch, staged.head, staged.remoteUrl, staged.remoteHead,
      String(identity.uid), String(identity.gid), staged.bundlePath, staged.seedRef, staged.remoteRef,
    ]);
    // The install script's EXIT trap has removed the copied bundle on any exit.
    staged.bundleCopyAttempted = false;
    if (result !== 'seeded') throw new Error('Worker workspace ' + target + ' is occupied and cannot be replaced');
    return 'seeded';
  }

  private async assertEmptyTarget(containerId: string, target: string, expected: WorkspaceSeedMetadata): Promise<'empty' | 'existing'> {
    const result = await this.runGuestCommand([
      'docker', 'exec', '--user', '0:0', containerId, 'sh', '-c', [
        'set -eu',
        'target="$1"; branch="$2"; head="$3"; remote="$4"',
        'if [ -L "$target" ]; then printf occupied; exit 0; fi',
        'if [ -d "$target/.git" ] && [ ! -L "$target/.git" ] && git -C "$target" rev-parse --is-inside-work-tree >/dev/null 2>&1; then',
        '  top=$(git -C "$target" rev-parse --show-toplevel)',
        '  current_branch=$(git -C "$target" symbolic-ref --quiet --short HEAD || true)',
        '  current_remote=$(git -C "$target" remote get-url origin 2>/dev/null || true)',
        '  if [ "$top" = "$target" ] && [ "$current_branch" = "$branch" ] && [ "$current_remote" = "$remote" ] && git -C "$target" merge-base --is-ancestor "$head" HEAD; then printf existing; else printf identity-mismatch; fi',
        '  exit 0',
        'fi',
        'if [ -e "$target" ] && { [ ! -d "$target" ] || [ -n "$(find "$target" -mindepth 1 -maxdepth 1 -print -quit)" ]; }; then printf occupied; exit 0; fi',
        'printf empty',
      ].join('; '),
      'sulla-workspace-inspect', target, expected.branch, expected.head, expected.remoteUrl,
    ]);
    if (result === 'occupied') throw new Error('Worker workspace ' + target + ' is occupied and cannot be replaced');
    if (result === 'identity-mismatch') throw new Error('Worker workspace ' + target + ' contains a different Git checkout and cannot be replaced');
    if (result !== 'empty' && result !== 'existing') throw new Error('Unexpected workspace inspection result: ' + result);
    return result;
  }

  private async disposeStagedSeed(staged: StagedWorkspaceSeed, containerId: string): Promise<void> {
    const failures: unknown[] = [];
    if (staged.bundleCopyAttempted) {
      try {
        this.assertContainerPath(staged.bundlePath);
        if (!staged.bundlePath.startsWith('/tmp/sulla-agent-workspace-')) throw new Error('Refusing to remove an unowned worker seed bundle');
        await this.runGuestCommand(['docker', 'exec', '--user', '0:0', containerId, 'rm', '-f', '--', staged.bundlePath]);
      } catch (error) { failures.push(error) }
    }
    try { await this.removeJobTempDirectory(staged.tempDirectory, 'seed', staged.jobId) } catch (error) { failures.push(error) }
    if (failures.length) throw new AggregateError(failures, 'Workspace seed staging cleanup failed');
  }

  private installScript(bundleOnStdin: boolean): string {
    return [
      'set -eu',
      'target="$1"; branch="$2"; head="$3"; remote="$4"; remote_head="$5"; uid="$6"; gid="$7"; bundle="$8"; seed_ref="$9"; remote_ref="${10}"',
      'umask 077',
      'parent=$(dirname -- "$target")',
      'mkdir -p -- "$parent"',
      'staging=$(mktemp -d -- "$target.sulla-seed.XXXXXXXX")',
      'trap \'if [ -n "$staging" ]; then rm -rf -- "$staging"; fi; rm -f -- "$bundle"\' EXIT',
      ...(bundleOnStdin ? ['cat > "$bundle"'] : []),
      '[ -z "$remote_ref" ] || { [ -n "$remote" ] && [ -n "$remote_head" ]; }',
      'advertisements=$(git bundle list-heads "$bundle")',
      'expected=$(printf "%s %s" "$head" "$seed_ref")',
      'if [ -n "$remote_ref" ]; then expected=$(printf "%s %s\\n%s %s" "$head" "$seed_ref" "$remote_head" "$remote_ref"); fi',
      '[ "$(printf "%s\\n" "$advertisements" | LC_ALL=C sort)" = "$(printf "%s\\n" "$expected" | LC_ALL=C sort)" ]',
      'git init --quiet "$staging"',
      '[ "$(git -C "$staging" rev-parse --path-format=absolute --git-common-dir)" = "$staging/.git" ]',
      'git -C "$staging" fetch --quiet --no-tags "$bundle" "$seed_ref:$seed_ref"',
      '[ "$(git -C "$staging" rev-parse "$seed_ref")" = "$head" ]',
      'if [ -n "$remote_ref" ]; then git -C "$staging" fetch --quiet --no-tags "$bundle" "$remote_ref:$remote_ref"; [ "$(git -C "$staging" rev-parse "$remote_ref")" = "$remote_head" ]; fi',
      'git -C "$staging" checkout --detach "$head" >/dev/null 2>&1',
      '[ "$(git -C "$staging" rev-parse HEAD)" = "$head" ]',
      'if [ -n "$branch" ]; then git -C "$staging" checkout -B "$branch" "$head" >/dev/null 2>&1; [ "$(git -C "$staging" rev-parse "refs/heads/$branch")" = "$head" ]; [ "$(git -C "$staging" symbolic-ref --quiet --short HEAD)" = "$branch" ]; else [ -z "$(git -C "$staging" symbolic-ref --quiet --short HEAD || true)" ]; fi',
      'if [ -n "$remote" ]; then git -C "$staging" remote add origin "$remote"; [ "$(git -C "$staging" remote get-url origin)" = "$remote" ]; else [ -z "$(git -C "$staging" remote)" ]; fi',
      'if [ -n "$remote_ref" ]; then [ -n "$remote" ] && [ "$(git -C "$staging" rev-parse "$remote_ref")" = "$remote_head" ]; git -C "$staging" branch --set-upstream-to="origin/$branch" "$branch" >/dev/null; [ "$(git -C "$staging" rev-parse --abbrev-ref --symbolic-full-name "@{upstream}")" = "origin/$branch" ]; else [ -z "$(git -C "$staging" for-each-ref refs/remotes/origin)" ]; fi',
      'git -C "$staging" update-ref -d "$seed_ref" "$head"',
      'if git -C "$staging" show-ref --verify --quiet "$seed_ref"; then exit 73; fi',
      '[ -z "$(git -C "$staging" for-each-ref refs/tags)" ]',
      '[ -z "$(git -C "$staging" status --porcelain=v1 --untracked-files=all)" ]',
      'if [ -e "$target" ] || [ -L "$target" ]; then [ -d "$target" ] && [ ! -L "$target" ] && [ -z "$(find "$target" -mindepth 1 -maxdepth 1 -print -quit)" ] || exit 74; rmdir -- "$target"; fi',
      'mv -T -- "$staging" "$target"',
      'staging=""',
      'chown -hR "$uid:$gid" -- "$target"',
      'printf seeded',
    ].join('; ');
  }

  private async inspectRepository(
    sourcePath: string,
    identity: GuestRuntimeIdentity,
    sourceContainerId: string,
    workspaceRoot: string,
  ): Promise<WorkspaceSeedMetadata> {
    const git = (...args: string[]) => this.runGuestCommand([
      'docker', 'exec', '--user', String(identity.uid) + ':' + String(identity.gid), sourceContainerId, 'git', '-C', sourcePath, ...args,
    ]);
    const [top, head, branch, remoteUrl, dirty, gitCommonDir] = await Promise.all([
      git('rev-parse', '--show-toplevel'),
      git('rev-parse', 'HEAD'),
      git('symbolic-ref', '--quiet', '--short', 'HEAD').catch(() => ''),
      git('remote', 'get-url', 'origin').catch(() => ''),
      git('status', '--porcelain=v1', '--untracked-files=normal'),
      git('rev-parse', '--path-format=absolute', '--git-common-dir'),
    ]);
    const resolvedTop = path.posix.resolve(top);
    if (dirty) throw new Error('Container workspacePath must be clean before it can seed a worker checkout');
    if (resolvedTop !== sourcePath) throw new Error('container workspacePath must be a Git worktree root');
    if (path.posix.resolve(gitCommonDir) !== path.posix.join(sourcePath, '.git')) {
      throw new Error('Container workspacePath must use a standalone Git checkout with a normal .git directory');
    }
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(head)) throw new Error('Container workspacePath has an invalid Git head');
    if (/[^\x20-\x7e]/.test(branch) || /[\0\r\n]/.test(remoteUrl)) throw new Error('Container workspacePath has invalid Git metadata');
    if (branch) {
      try { await git('check-ref-format', 'refs/heads/' + branch) } catch {
        throw new Error('Container workspacePath has an invalid current branch');
      }
      if (await git('rev-parse', 'refs/heads/' + branch) !== head) {
        throw new Error('Container workspacePath branch moved while preparing workspace seed');
      }
    }
    let parsed: URL | undefined;
    try { parsed = remoteUrl ? new URL(remoteUrl) : undefined } catch { /* scp-style SSH remote */ }
    if (parsed?.username || parsed?.password) throw new Error('Refusing to transport a Git remote containing credentials');
    await this.assertCallerWorkspaceMountBacking(sourceContainerId, workspaceRoot, sourcePath, gitCommonDir);

    let remoteRef = '';
    let remoteHead = '';
    // Tracking refs are optional and are not exported at all unless origin has an actual URL.
    if (remoteUrl && branch) {
      const candidateRef = 'refs/remotes/origin/' + branch;
      const trackingResult = await this.runGuestCommand([
        'docker', 'exec', '--user', String(identity.uid) + ':' + String(identity.gid), sourceContainerId,
        'sh', '-c', [
          'set +e',
          'git -C "$1" show-ref --verify --quiet "$2" 2>/dev/null',
          'status=$?',
          'if [ "$status" -eq 0 ]; then git -C "$1" show-ref --verify --hash "$2"; exit "$?"; fi',
          'if [ "$status" -eq 1 ]; then printf missing; exit 0; fi',
          'exit "$status"',
        ].join('; '),
        'sulla-origin-tracking-ref', sourcePath, candidateRef,
      ]);
      if (trackingResult !== 'missing') {
        if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(trackingResult)) {
          throw new Error('Container workspacePath has an invalid origin tracking ref');
        }
        remoteRef = candidateRef;
        remoteHead = trackingResult;
      }
    }
    return { branch, head, gitCommonDir, remoteUrl, remoteRef, remoteHead };
  }

  /**
   * Prove that the checkout tree, its physical Git store and its root are
   * container-local in the caller. Missing inventory and any bind, volume or
   * nested mount that overlaps the checkout fail closed.
   */
  private async assertCallerWorkspaceMountBacking(
    containerId: string,
    workspaceRoot: string,
    sourcePath: string,
    gitCommonDir: string,
  ): Promise<void> {
    let output: string;
    try {
      output = await this.runGuestCommand([
        'docker', 'inspect', '--type', 'container', '--format', '{{json .Mounts}}', containerId,
      ]);
    } catch {
      throw new Error('Caller container effective mount inventory is unavailable; refusing Git workspace seed');
    }
    let inventory: unknown;
    try { inventory = JSON.parse(output) } catch {
      throw new Error('Caller container effective mount inventory is malformed; refusing Git workspace seed');
    }
    if (!Array.isArray(inventory)) {
      throw new Error('Caller container effective mount inventory is unavailable; refusing Git workspace seed');
    }
    const mounts: CallerEffectiveMount[] = inventory.map(candidate => {
      if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
        throw new Error('Caller container effective mount inventory is malformed; refusing Git workspace seed');
      }
      const item = candidate as Record<string, unknown>;
      const type = item.Type;
      const target = item.Destination;
      const source = typeof item.Source === 'string' ? item.Source : '';
      const readWrite = item.RW;
      if (typeof type !== 'string' || !type || typeof target !== 'string' ||
        !path.posix.isAbsolute(target) || path.posix.normalize(target) !== target || /[\0\r\n]/.test(target) ||
        typeof readWrite !== 'boolean') {
        throw new Error('Caller container effective mount inventory is malformed; refusing Git workspace seed');
      }
      if (type === 'bind' && (!source || !path.posix.isAbsolute(source) || path.posix.normalize(source) !== source || /[\0\r\n]/.test(source))) {
        throw new Error('Caller container effective bind source is invalid; refusing Git workspace seed');
      }
      return { type, source, target, readWrite };
    });
    const seenTargets = new Set<string>();
    for (const mount of mounts) {
      if (seenTargets.has(mount.target)) throw new Error('Caller container has duplicate effective mounts; refusing Git workspace seed');
      seenTargets.add(mount.target);
    }

    const relatedMounts = mounts.filter(mount =>
      this.pathsOverlap(mount.target, workspaceRoot) || this.pathsOverlap(mount.target, sourcePath) ||
      this.pathsOverlap(mount.target, gitCommonDir));
    // S1: agent workspaces live in the caller container itself. The only
    // accepted provenance is the container's own writable layer (no effective
    // mount anywhere on the checkout, its Git store or its root) or the
    // container-private /tmp tmpfs. Any bind or volume on that path would be
    // host/VM-backed or foreign storage, so the seed is refused.
    // workspaceRoot is already constrained to the caller's live binding
    // workspace or its /tmp, so "no overlapping mount" means its writable layer.
    const writableLayer = relatedMounts.length === 0;
    const temporaryTmpfs = this.isInside('/tmp', workspaceRoot) && relatedMounts.length === 1 &&
      relatedMounts[0].type === 'tmpfs' && relatedMounts[0].target === '/tmp' && relatedMounts[0].readWrite;
    if (!writableLayer && !temporaryTmpfs) {
      throw new Error('Caller workspace is not container-local (host-backed, foreign or nested mount); refusing Git workspace seed');
    }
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

  private pathsOverlap(left: string, right: string): boolean {
    return this.isInside(left, right) || this.isInside(right, left);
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
