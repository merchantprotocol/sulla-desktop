// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import * as childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import * as path from 'node:path';

import { GitTraceSummary } from '../tools/github/gitTraceSummary';
import { WORKSPACE_GIT_STATE_FILE } from './AgentWorkspaceGitStateRecorder';

import type {
  AgentWorkspaceRemovalGatePort,
  AgentWorkspaceRestoreLogger,
  AgentWorkspaceRestoreTarget,
  ContainerBeforeStopHook,
  ReceiptRepo,
  RestoreRepoRequest,
  RestoredRepo,
  SavedWorkspaceBundleRef,
  SavedWorkspaceLookup,
  SavedWorkspaceRecord,
  WorkspaceBundleRestorer,
  WorkspaceGitStateReceiptReader,
  WorkspaceRepoCloner,
} from './AgentWorkspaceRestoreTypes';

/** Runs one command inside a named running container, optionally feeding stdin; rejects on non-zero exit. */
export interface RestoreContainerCommandPort {
  run(containerName: string, args: string[], input: string | undefined, timeoutMs: number): Promise<string>;
}

export type RestoreGitAuth = { mode: 'broker' | 'token'; secret: string } | { mode: 'none' };

/** Supplies GitHub credentials for one clone without ever writing them into the clone's remote. */
export interface RestoreGitCredentials {
  withAuth<T>(remoteUrl: string, run: (auth: RestoreGitAuth) => Promise<T>): Promise<T>;
}

/** Runs `docker exec -i <container> …` in the guest VM through a guest command runner. */
export class GuestDockerRestoreCommands implements RestoreContainerCommandPort {
  constructor(private readonly guestCommand: (args: string[], input?: string, timeoutMs?: number) => Promise<string>) {}

  run(containerName: string, args: string[], input: string | undefined, timeoutMs: number): Promise<string> {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(containerName)) {
      return Promise.reject(new Error(`Refusing docker exec for invalid container name ${ containerName }`));
    }
    return this.guestCommand(['docker', 'exec', '-i', containerName, ...args], input ?? '', timeoutMs);
  }
}

/**
 * Clones one saved repository inside the container: blobless, borrowing
 * objects from the VM's GitHub mirror when it is available, then checks out
 * the saved branch at the saved HEAD/WIP commit. Never runs an install.
 */
export class ContainerGitRepoCloner implements WorkspaceRepoCloner {
  /** Exit codes the script uses for precise errors. */
  private static readonly EXIT_REASONS: Record<number, string> = {
    64: 'invalid broker URL',
    65: 'the destination already exists and is not empty',
    66: 'the saved commit is not on the remote (was it pushed?)',
    67: 'HEAD did not land on the saved commit after checkout',
    68: 'the saved branch and the remote default branch could not be cloned',
  };

  static readonly SCRIPT = [
    'set -eu',
    'dest="$1"; remote="$2"; branch="$3"; target="$4"; reference="$5"; auth="$6"',
    // An empty target means "the remote branch tip" (receipt fallback).
    'export GIT_TERMINAL_PROMPT=0',
    'helper=""',
    'if [ "$auth" != none ]; then',
    '  old_umask=$(umask); umask 077',
    '  auth_dir="$(mktemp -d /tmp/sulla-restore-auth.XXXXXXXX)"',
    '  trap \'rm -rf -- "$auth_dir"\' EXIT',
    '  cat > "$auth_dir/secret"',
    '  umask "$old_umask"',
    '  if [ "$auth" = broker ]; then',
    '    proxy_url="$(cat "$auth_dir/secret")"',
    '    case "$proxy_url" in http://host.sulla.internal:[0-9]*/*) ;; *) exit 64;; esac',
    '    export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0="url.${proxy_url}.insteadOf" GIT_CONFIG_VALUE_0="$remote"',
    '  else',
    '    export SULLA_GIT_TOKEN_FILE="$auth_dir/secret"',
    '    helper=\'!f() { test "$1" = get && { printf "username=x-access-token\\npassword="; cat "$SULLA_GIT_TOKEN_FILE"; printf "\\n"; }; }; f\'',
    '  fi',
    'fi',
    'g() { if [ -n "$helper" ]; then git -c credential.helper= -c credential.helper="$helper" "$@"; else git "$@"; fi; }',
    'if [ -e "$dest" ] && [ -n "$(ls -A "$dest" 2>/dev/null)" ]; then exit 65; fi',
    'mkdir -p "$dest"',
    'clone_repo() { if [ -n "$reference" ] && [ -f "$reference/config" ]; then g clone --quiet --no-checkout --filter=blob:none "$@" --reference-if-able "$reference" "$remote" "$dest"; else g clone --quiet --no-checkout --filter=blob:none "$@" "$remote" "$dest"; fi; }',
    'branch_missing=0',
    'if ! clone_repo --branch "$branch"; then',
    '  rm -rf -- "$dest"',
    '  clone_repo || exit 68',
    '  branch_missing=1',
    'fi',
    'cd "$dest"',
    'if [ "$branch_missing" = 1 ]; then tip="$(git rev-parse refs/remotes/origin/HEAD 2>/dev/null || true)"',
    'else tip="$(git rev-parse "refs/remotes/origin/$branch")"; fi',
    'if [ -z "$target" ]; then target="$tip"; fi',
    'if ! git cat-file -e "$target^{commit}" 2>/dev/null; then g fetch --quiet --filter=blob:none origin "$target" 2>/dev/null || true; fi',
    'git cat-file -e "$target^{commit}" 2>/dev/null || exit 66',
    'if [ "$tip" = "$target" ]; then final="$target"; relation=exact',
    'elif [ "$branch_missing" = 1 ]; then final="$target"; relation=diverged',
    'elif git merge-base --is-ancestor "$target" "$tip"; then final="$tip"; relation=advanced',
    'else final="$target"; relation=diverged; fi',
    'g checkout --quiet -B "$branch" "$final"',
    'if git show-ref --verify --quiet "refs/remotes/origin/$branch"; then git branch --quiet --set-upstream-to="origin/$branch" "$branch"; fi',
    'head="$(git rev-parse HEAD)"',
    '[ "$head" = "$final" ] || exit 67',
    'printf "RESTORED %s %s\\n" "$head" "$relation"',
  ].join('\n');

  constructor(
    private readonly commands: RestoreContainerCommandPort,
    private readonly credentials: RestoreGitCredentials,
    private readonly mirror: { ensure(owner: string, repo: string): Promise<string> } | undefined,
    private readonly containerMirrorRoot: string,
    private readonly logger: AgentWorkspaceRestoreLogger,
  ) {}

  async clone(target: AgentWorkspaceRestoreTarget, repo: RestoreRepoRequest, absolutePath: string, timeoutMs: number): Promise<RestoredRepo> {
    const commit = repo.commit?.trim() ?? '';
    if (repo.commit !== undefined && !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(commit)) throw new Error(`saved commit ${ JSON.stringify(commit) } is not a full object id`);
    if (!repo.branch || repo.branch.startsWith('-') || /[\s~^:?*[\\]|\.\.|@\{/.test(repo.branch)) {
      throw new Error(`saved branch ${ JSON.stringify(repo.branch) } is not a valid branch name`);
    }
    const reference = await this.referenceFor(repo.remoteUrl);
    let secret: string | undefined;
    try {
      const output = await this.credentials.withAuth(repo.remoteUrl, auth => {
        secret = auth.mode === 'none' ? undefined : auth.secret;
        return this.commands.run(target.containerName, [
          'sh', '-c', ContainerGitRepoCloner.SCRIPT, 'sulla-workspace-restore',
          absolutePath, repo.remoteUrl, repo.branch, commit, reference, auth.mode,
        ], auth.mode === 'none' ? undefined : auth.secret, timeoutMs);
      });
      const match = /^RESTORED ([0-9a-f]{40,64}) (exact|advanced|diverged)$/m.exec(output);
      if (!match) throw new Error(`clone finished without a restore receipt: ${ output.trim().slice(-200) }`);
      return { relativePath: repo.relativePath, branch: repo.branch, head: match[1], remoteRelation: match[2] as RestoredRepo['remoteRelation'] };
    } catch (error) {
      throw new Error(this.explain(error, secret));
    }
  }

  private async referenceFor(remoteUrl: string): Promise<string> {
    const match = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(remoteUrl.trim());
    if (!match || !this.mirror) return '';
    try {
      await this.mirror.ensure(match[1], match[2]);
      return `${ this.containerMirrorRoot }/${ match[1] }/${ match[2] }.git`;
    } catch (error) {
      this.logger.warn(`[WorkspaceRestore] Git mirror unavailable for ${ match[1] }/${ match[2] }; cloning without it: ${
        GitTraceSummary.redactCredentials(String((error as Error)?.message ?? error)).slice(0, 300) }`);
      return '';
    }
  }

  private explain(error: unknown, secret: string | undefined): string {
    const raw = error instanceof Error ? error.message : String(error);
    // GuestCommandError carries `exitCode` (docker exec passes the script's code through).
    const typed = error as { exitCode?: unknown; code?: unknown } | undefined;
    const code = Number(typed?.exitCode ?? /exit(?:ed with)?(?: code)?\s*(\d+)/i.exec(raw)?.[1] ?? typed?.code);
    const reason = ContainerGitRepoCloner.EXIT_REASONS[code];
    const withoutSecret = secret ? raw.split(secret).join('[credential redacted]') : raw;
    const detail = GitTraceSummary.redactCredentials(withoutSecret).replace(/\s+/g, ' ').trim().slice(0, 400);
    return reason ? `${ reason } (${ detail })` : detail;
  }
}

/** Runs one command inside a named running container with a Mac file streamed to its stdin. */
export interface RestoreContainerFileStreamPort {
  run(containerName: string, args: string[], inputFile: string, timeoutMs: number): Promise<string>;
}

/** Streams a Mac file into `<runtime> exec -- docker exec -i <container> …` without buffering it. */
export class GuestDockerFileStreamCommands implements RestoreContainerFileStreamPort {
  constructor(
    private readonly runtimeBinary: () => string,
    private readonly spawn: typeof childProcess.spawn = childProcess.spawn,
  ) {}

  run(containerName: string, args: string[], inputFile: string, timeoutMs: number): Promise<string> {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(containerName)) {
      return Promise.reject(new Error(`Refusing docker exec for invalid container name ${ containerName }`));
    }
    return new Promise((resolve, reject) => {
      const child = this.spawn(this.runtimeBinary(), ['exec', '--', 'docker', 'exec', '-i', containerName, ...args], {
        env:   { ...process.env, TERM: 'dumb' },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let settled = false;
      let stdout = '';
      let stderr = '';
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        input.destroy();
        if (error) {
          if (child.exitCode === null) child.kill('SIGKILL');
          reject(error);
        } else {
          resolve(stdout);
        }
      };
      const timer = setTimeout(() => finish(new Error('bundle stream timed out')), timeoutMs);
      timer.unref?.();
      const input = createReadStream(inputFile);
      input.once('error', error => finish(error));
      child.stdin?.once('error', () => undefined);
      child.stdout?.on('data', chunk => { stdout = `${ stdout }${ String(chunk) }`.slice(-8_192) });
      child.stderr?.on('data', chunk => { stderr = `${ stderr }${ String(chunk) }`.slice(-4_096) });
      child.once('error', error => finish(error));
      child.once('close', code => {
        if (code === 0) finish();
        else finish(Object.assign(new Error(`bundle restore exited with code ${ code }: ${ stderr.trim().slice(-500) }`), { exitCode: code }));
      });
      if (child.stdin) input.pipe(child.stdin);
    });
  }
}

/**
 * Proves a saved bundle on the Mac is the one the save verified: it must sit
 * in `<records>/<hash>/`, have a plain bundle file name, and match the
 * recorded size and sha256. Anything else rejects before a byte is streamed.
 */
export class SavedBundleFileVerifier {
  private static readonly FILE_PATTERN = /^[A-Za-z0-9._-]{1,120}\.bundle$/;

  constructor(private readonly recordDirectory: string) {}

  async verify(persistenceHash: string, bundle: SavedWorkspaceBundleRef): Promise<string> {
    const directory = path.resolve(this.recordDirectory, persistenceHash);
    const file = path.resolve(bundle.path);
    if (path.dirname(file) !== directory || !SavedBundleFileVerifier.FILE_PATTERN.test(path.basename(file))) {
      throw new Error('saved bundle is not in this workspace\'s record directory');
    }
    const { size } = await stat(file);
    if (size !== bundle.bytes) throw new Error(`saved bundle is ${ size } bytes, expected ${ bundle.bytes }`);
    const digest = await new Promise<string>((resolve, reject) => {
      const hash = createHash('sha256');
      createReadStream(file).on('data', chunk => hash.update(chunk)).once('error', reject).once('end', () => resolve(hash.digest('hex')));
    });
    if (digest !== bundle.sha256) throw new Error('saved bundle sha256 does not match its record');
    return file;
  }
}

/**
 * Restores one bundled repo (work whose push was impossible) inside the
 * container: streams the verified bundle in, fetches its branches into a new
 * repo, checks out the saved branch at the saved HEAD/WIP commit and points
 * origin back at the original remote (never fetched). Never runs an install.
 */
export class ContainerGitBundleRestorer implements WorkspaceBundleRestorer {
  private static readonly EXIT_REASONS: Record<number, string> = {
    65: 'the destination already exists and is not empty',
    66: 'the saved commit is not in the bundle',
    67: 'HEAD did not land on the saved commit after checkout',
    68: 'the bundle failed git bundle verify inside the container',
  };

  static readonly SCRIPT = [
    'set -eu',
    'dest="$1"; branch="$2"; target="$3"; remote="$4"',
    'export GIT_TERMINAL_PROMPT=0',
    'old_umask=$(umask); umask 077',
    'tmp="$(mktemp /tmp/sulla-restore-bundle.XXXXXXXX)"',
    'trap \'rm -f -- "$tmp"\' EXIT',
    'cat > "$tmp"',
    'umask "$old_umask"',
    'if [ -e "$dest" ] && [ -n "$(ls -A "$dest" 2>/dev/null)" ]; then exit 65; fi',
    'mkdir -p "$dest"',
    'cd "$dest"',
    'git init --quiet',
    'git bundle verify "$tmp" >/dev/null 2>&1 || exit 68',
    'git fetch --quiet --update-head-ok "$tmp" "+refs/heads/*:refs/heads/*"',
    'git fetch --quiet "$tmp" HEAD 2>/dev/null || true',
    'git cat-file -e "$target^{commit}" 2>/dev/null || exit 66',
    'git checkout --quiet -f -B "$branch" "$target"',
    'head="$(git rev-parse HEAD)"',
    '[ "$head" = "$target" ] || exit 67',
    'if [ -n "$remote" ]; then git remote add origin "$remote"; fi',
    'printf "RESTORED %s exact\\n" "$head"',
  ].join('\n');

  constructor(
    private readonly verifier: Pick<SavedBundleFileVerifier, 'verify'>,
    private readonly stream: RestoreContainerFileStreamPort,
  ) {}

  async restore(target: AgentWorkspaceRestoreTarget, bundle: SavedWorkspaceBundleRef, absolutePath: string, timeoutMs: number): Promise<RestoredRepo> {
    const commit = (bundle.wipCommit ?? bundle.head ?? '').trim();
    if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(commit)) throw new Error(`saved commit ${ JSON.stringify(commit) } is not a full object id`);
    if (!bundle.branch || bundle.branch.startsWith('-') || /[\s~^:?*[\\]|\.\.|@\{/.test(bundle.branch)) {
      throw new Error(`saved branch ${ JSON.stringify(bundle.branch) } is not a valid branch name`);
    }
    const remote = bundle.remoteUrl && /^https:\/\/github\.com\//.test(bundle.remoteUrl) ? bundle.remoteUrl : '';
    const file = await this.verifier.verify(target.persistenceHash, bundle);
    let output: string;
    try {
      output = await this.stream.run(target.containerName, [
        'sh', '-c', ContainerGitBundleRestorer.SCRIPT, 'sulla-workspace-bundle-restore', absolutePath, bundle.branch, commit, remote,
      ], file, timeoutMs);
    } catch (error) {
      const code = Number((error as { exitCode?: unknown })?.exitCode);
      const reason = ContainerGitBundleRestorer.EXIT_REASONS[code];
      const detail = GitTraceSummary.redactCredentials(String((error as Error)?.message ?? error)).replace(/\s+/g, ' ').trim().slice(0, 400);
      throw new Error(reason ? `${ reason } (${ detail })` : detail);
    }
    const match = /^RESTORED ([0-9a-f]{40,64}) exact$/m.exec(output);
    if (!match) throw new Error(`bundle restore finished without a receipt: ${ output.trim().slice(-200) }`);
    return { relativePath: bundle.relativePath, branch: bundle.branch, head: match[1], remoteRelation: 'exact', source: 'bundle' };
  }
}

/** Default lookup until the saved-workspace store is wired: nothing was saved, so wakes use the receipt fallback. */
export class NoSavedWorkspaceLookup implements SavedWorkspaceLookup {
  async find(_persistenceHash: string): Promise<SavedWorkspaceRecord | null> {
    return null;
  }

  async markRestored(_persistenceHash: string): Promise<void> {}
}

/** Reads `<conversations root>/<hash>/.workspace-git-state.json` from the VM; a missing or unreadable receipt is null. */
export class GuestWorkspaceGitStateReceiptReader implements WorkspaceGitStateReceiptReader {
  constructor(
    private readonly guestCommand: (args: string[], input?: string, timeoutMs?: number) => Promise<string>,
    private readonly conversationsRoot: string,
    private readonly logger: AgentWorkspaceRestoreLogger,
  ) {}

  async read(persistenceHash: string): Promise<ReceiptRepo[] | null> {
    if (!/^[0-9a-f]{32}$/.test(persistenceHash)) return null;
    const file = path.posix.join(this.conversationsRoot, persistenceHash, WORKSPACE_GIT_STATE_FILE);
    let raw: string;
    try {
      raw = await this.guestCommand(['sh', '-c', '[ -f "$1" ] && [ ! -L "$1" ] && cat -- "$1" || true', 'sulla-git-state-read', file], undefined, 10_000);
    } catch (error) {
      this.logger.warn(`[WorkspaceRestore] git-state receipt ${ file } unreadable: ${ String((error as Error)?.message ?? error).slice(0, 200) }`);
      return null;
    }
    if (!raw.trim()) return null;
    try {
      const parsed = JSON.parse(raw) as { version?: unknown; repos?: unknown };
      if (parsed.version !== 1 || !Array.isArray(parsed.repos)) return null;
      return parsed.repos.filter((repo): repo is ReceiptRepo => Boolean(repo) && typeof (repo as ReceiptRepo).path === 'string');
    } catch {
      this.logger.warn(`[WorkspaceRestore] git-state receipt ${ file } is not valid JSON`);
      return null;
    }
  }
}

/** In-process per-hash gate used until the shared AgentWorkspaceRemovalGate is bound. Same semantics. */
export class InProcessWorkspaceRemovalGate implements AgentWorkspaceRemovalGatePort {
  private readonly tails = new Map<string, Promise<void>>();
  private readonly holders = new Map<string, number>();

  async runExclusive<T>(persistenceHash: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(persistenceHash) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>(resolve => { release = resolve; });
    const tail = previous.then(() => current);
    this.tails.set(persistenceHash, tail);
    this.holders.set(persistenceHash, (this.holders.get(persistenceHash) ?? 0) + 1);
    try {
      await previous;
      return await fn();
    } finally {
      release();
      const remaining = (this.holders.get(persistenceHash) ?? 1) - 1;
      if (remaining > 0) this.holders.set(persistenceHash, remaining);
      else this.holders.delete(persistenceHash);
      if (this.tails.get(persistenceHash) === tail) this.tails.delete(persistenceHash);
    }
  }

  isHeld(persistenceHash: string): boolean {
    return (this.holders.get(persistenceHash) ?? 0) > 0;
  }
}

/**
 * A launch's hold on the removal gate. `runExclusive` takes a callback; a
 * launch spans many awaited steps, so this turns it into acquire/release.
 * `contended` tells whether a removal (or another launch) held the gate when
 * this wake arrived.
 */
export class WorkspaceRemovalGateHold {
  private constructor(private readonly releaseGate: () => void, private readonly settled: Promise<unknown>, readonly contended: boolean) {}

  static async acquire(gate: AgentWorkspaceRemovalGatePort, persistenceHash: string): Promise<WorkspaceRemovalGateHold> {
    const contended = gate.isHeld(persistenceHash);
    let releaseGate!: () => void;
    const released = new Promise<void>(resolve => { releaseGate = resolve; });
    let entered!: () => void;
    const acquired = new Promise<void>(resolve => { entered = resolve; });
    const settled = gate.runExclusive(persistenceHash, () => { entered(); return released; });
    // A gate that rejects before entering must not leave the wake hanging.
    await Promise.race([acquired, settled]);
    return new WorkspaceRemovalGateHold(releaseGate, settled.catch(() => undefined), contended);
  }

  async release(): Promise<void> {
    this.releaseGate();
    await this.settled;
  }
}

/** Credentials from the in-container git broker (vault authority) or the GitHub integration token. */
export class DesktopRestoreGitCredentials implements RestoreGitCredentials {
  constructor(private readonly dependencies: {
    usesVaultAuthority: () => boolean;
    withBrokerRemote: <T>(remoteUrl: string, run: (proxyUrl: string) => Promise<T>) => Promise<T>;
    integrationToken: () => Promise<string | undefined>;
  }) {}

  async withAuth<T>(remoteUrl: string, run: (auth: RestoreGitAuth) => Promise<T>): Promise<T> {
    if (!/^https:\/\/github\.com\//.test(remoteUrl)) return run({ mode: 'none' });
    if (this.dependencies.usesVaultAuthority()) {
      return this.dependencies.withBrokerRemote(remoteUrl, proxyUrl => run({ mode: 'broker', secret: proxyUrl }));
    }
    const token = await this.dependencies.integrationToken();
    return run(token ? { mode: 'token', secret: token } : { mode: 'none' });
  }
}

/**
 * Wiring the launcher reads on every wake. The service registrations bind
 * the saved-workspace store, the shared removal gate and the before-stop
 * hook once at startup; state lives on this instance, not in module scope.
 */
export class AgentWorkspaceRestoreBindings {
  private boundLookup: SavedWorkspaceLookup = new NoSavedWorkspaceLookup();
  private boundGate: AgentWorkspaceRemovalGatePort = new InProcessWorkspaceRemovalGate();
  private boundBeforeStop?: ContainerBeforeStopHook;

  useLookup(lookup: SavedWorkspaceLookup): void { this.boundLookup = lookup }
  useRemovalGate(gate: AgentWorkspaceRemovalGatePort): void { this.boundGate = gate }
  useBeforeStopHook(hook: ContainerBeforeStopHook | undefined): void { this.boundBeforeStop = hook }

  get lookup(): SavedWorkspaceLookup { return this.boundLookup }
  get removalGate(): AgentWorkspaceRemovalGatePort { return this.boundGate }
  get beforeStopHook(): ContainerBeforeStopHook | undefined { return this.boundBeforeStop }
}

export const agentWorkspaceRestoreBindings = new AgentWorkspaceRestoreBindings();
