// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { createHash } from 'node:crypto';
import path from 'node:path';

import { AgentWorkspaceSaveGitScript } from './AgentWorkspaceSaveGitScript';
import {
  AgentWorkspaceSaveSandbox,
  GitHubRemoteUrl,
  type AgentWorkspaceSandboxRepo,
  type AgentWorkspaceSaveShellPort,
} from './AgentWorkspaceSaveSandbox';
import {
  AGENT_WORKSPACE_BUNDLE_MAX_BYTES,
  type AgentWorkspaceBundleArchivePort,
  type AgentWorkspaceExcludedFile,
  type AgentWorkspaceSaveOptions,
  type AgentWorkspaceSaveOutcome,
  type AgentWorkspaceSaveRepoState,
  type AgentWorkspaceSaverPort,
  type AgentWorkspaceSaveTarget,
  type AgentWorkspaceStagedBundle,
  type SavedWorkspaceBundle,
  type SavedWorkspaceRepo,
} from './AgentWorkspaceSaveTypes';

export type { AgentWorkspaceSaveShellPort } from './AgentWorkspaceSaveSandbox';

export const AGENT_WORKSPACE_WIP_COMMIT_MESSAGE = 'WIP: auto-save before Sulla removed this idle container';

/** VM directory (on the data disk, outside the conversations tree) where bundles are staged, one mktemp dir per run. */
export const AGENT_WORKSPACE_BUNDLE_STAGING_ROOT = '/mnt/data/sulla/runtime/agent-workspace-save-bundles';

/** Where bundles are staged in the VM and archived on the Mac; absent = never bundle. */
export interface AgentWorkspaceSaveBundling {
  stagingRoot: string;
  archive: AgentWorkspaceBundleArchivePort;
  maxBytes?: number;
}

/** Where a STOPPED container's writable layer, working directory and image live in the VM. */
export interface AgentWorkspaceSaveLayer {
  upperDir: string;
  workingDir: string;
  /** Image id the container was created from; the save sandboxes run it. */
  image: string;
}

export interface AgentWorkspaceSaveLayerLocatorPort {
  /** Rejects when the container is running, gone, or not on an overlay driver. */
  locate(containerId: string): Promise<AgentWorkspaceSaveLayer>;
}

/** The GitHub token the platform already uses for agent pushes; undefined when none is connected. */
export interface AgentWorkspaceSaveCredentialPort {
  githubToken(): Promise<string | undefined>;
}

/** Size limits that decide what is "data" the save must account for. */
export interface AgentWorkspaceSaveLimits {
  /** Zero repos but more than this outside dependency/cache dirs: keep the container. */
  noRepoDataBytes: number;
  /** Untracked files bigger than this are left out of the WIP commit. */
  untrackedFileBytes: number;
}

/** Reads the overlay UpperDir, WorkingDir and image of a stopped container with one docker inspect. */
export class DockerAgentWorkspaceSaveLayerLocator implements AgentWorkspaceSaveLayerLocatorPort {
  private static readonly SAFE_PATH = /^\/[A-Za-z0-9._/@+-]*$/;
  private static readonly IMAGE_ID = /^sha256:[a-f0-9]{64}$/;

  constructor(private readonly docker: { run(args: string[]): Promise<string> }) {}

  async locate(containerId: string): Promise<AgentWorkspaceSaveLayer> {
    const output = await this.docker.run(['inspect', '--format', '{{json .State.Running}}\t{{json .GraphDriver}}\t{{json .Config.WorkingDir}}\t{{json .Image}}', containerId]);
    const [runningText, driverText, workingDirText, imageText] = output.trim().split('\t');
    if (runningText !== 'false') throw new Error('container is running or its state is unknown');
    const driver = JSON.parse(driverText ?? 'null') as { Name?: string; Data?: Record<string, string> } | null;
    const upperDir = driver?.Data?.UpperDir;
    const workingDir = JSON.parse(workingDirText ?? '""') as string || '/';
    const image = JSON.parse(imageText || '""') as string;
    if (driver?.Name !== 'overlay2' || typeof upperDir !== 'string' || !DockerAgentWorkspaceSaveLayerLocator.SAFE_PATH.test(upperDir) || upperDir.includes('..')) {
      throw new Error(`container writable layer is not a readable overlay2 UpperDir (driver ${ driver?.Name ?? 'unknown' })`);
    }
    if (!DockerAgentWorkspaceSaveLayerLocator.SAFE_PATH.test(workingDir) || workingDir.includes('..')) {
      throw new Error('container working directory is not a safe absolute path');
    }
    if (typeof image !== 'string' || !DockerAgentWorkspaceSaveLayerLocator.IMAGE_ID.test(image)) {
      throw new Error('container has no image id to run the save sandbox from');
    }

    return { upperDir: upperDir.replace(/\/+$/, ''), workingDir: workingDir === '/' ? '' : workingDir.replace(/\/+$/, ''), image };
  }
}

/** One repo discovered in the layer. */
interface DiscoveredRepo {
  containerPath: string;
  owner: string;
}

/** A staged bundle plus the record entry it becomes once archived. */
interface StagedRepoBundle {
  staged: AgentWorkspaceStagedBundle;
  bundle: SavedWorkspaceBundle;
}

/** Result of one repo's attempt. */
type RepoAttempt =
  | { kind: 'saved'; repo: SavedWorkspaceRepo }
  | { kind: 'bundled'; staged: StagedRepoBundle }
  | { kind: 'nothing' }
  | { kind: 'failed'; reason: string };

/**
 * Saves a stopped agent container's checkout without the VM ever running git
 * on it (see AgentWorkspaceSaveGitScript for the trust split). For every repo
 * found anywhere in the writable layer:
 *   A. a no-network, no-token sandbox builds the WIP commit with a temp index
 *      (HEAD, index and the agent's branch untouched) under refs/sulla/wip/<tag>-<ts>;
 *   B. a push sandbox copies that ref into a fresh bare repo and pushes it to
 *      `sulla/wip/<tag>-<ts>-head` on github.com only, then verifies it with ls-remote
 *      (a clean HEAD that is already a remote branch tip is recorded as-is);
 *   C. when the push is impossible and the caller allows it (stopped/failed
 *      work), a no-network sandbox writes a verified bundle that is archived on the Mac.
 * Any repo that cannot be pushed or bundled, a sandbox that cannot run, or a
 * layer that holds data but no repo makes the whole save fail, so the caller
 * removes nothing.
 */
export class AgentWorkspaceSaver implements AgentWorkspaceSaverPort {
  static readonly DEFAULT_TIMEOUT_MS = 3 * 60_000;
  static readonly DEFAULT_LIMITS: AgentWorkspaceSaveLimits = { noRepoDataBytes: 50 * 1024 * 1024, untrackedFileBytes: 50 * 1024 * 1024 };

  constructor(
    private readonly layers: AgentWorkspaceSaveLayerLocatorPort,
    private readonly shell: AgentWorkspaceSaveShellPort,
    private readonly credentials: AgentWorkspaceSaveCredentialPort,
    private readonly now: () => number = Date.now,
    private readonly timeoutMs = AgentWorkspaceSaver.DEFAULT_TIMEOUT_MS,
    private readonly bundling?: AgentWorkspaceSaveBundling,
    private readonly limits: AgentWorkspaceSaveLimits = AgentWorkspaceSaver.DEFAULT_LIMITS,
    private readonly remotes: GitHubRemoteUrl = new GitHubRemoteUrl(),
  ) {}

  async save(target: AgentWorkspaceSaveTarget, options: AgentWorkspaceSaveOptions = {}): Promise<AgentWorkspaceSaveOutcome> {
    let layer: AgentWorkspaceSaveLayer;
    try {
      layer = await this.layers.locate(target.containerId);
    } catch (error) {
      return { ok: false, reason: `could not locate the checkout: ${ this.message(error) }`, states: [] };
    }
    let token: string | undefined;
    try {
      token = (await this.credentials.githubToken())?.trim() || undefined;
    } catch {
      token = undefined;
    }
    const attempt = new AgentWorkspaceSaveAttempt(this.shell, this.remotes, {
      target, layer, token, options, timeoutMs: this.timeoutMs, limits: this.limits, timestamp: this.shortTimestamp(),
      bundling: options.bundleOnPushFailure ? this.bundling : undefined,
    });
    try {
      const outcome = await attempt.run();
      return outcome.ok ? outcome : { ...outcome, reason: this.redact(outcome.reason, token) };
    } catch (error) {
      return { ok: false, reason: this.redact(`save failed: ${ this.message(error) }`, token), states: attempt.states };
    } finally {
      await attempt.discardStaging();
    }
  }

  private shortTimestamp(): string {
    return new Date(this.now()).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z').replace('T', '-');
  }

  private redact(text: string, token?: string): string {
    return token ? text.split(token).join('***') : text;
  }

  private message(error: unknown): string {
    return ((error as Error)?.message ?? String(error)).slice(0, 500);
  }
}

interface AgentWorkspaceSaveAttemptContext {
  target: AgentWorkspaceSaveTarget;
  layer: AgentWorkspaceSaveLayer;
  token: string | undefined;
  options: AgentWorkspaceSaveOptions;
  timeoutMs: number;
  limits: AgentWorkspaceSaveLimits;
  timestamp: string;
  /** Present only when this save may bundle. */
  bundling: AgentWorkspaceSaveBundling | undefined;
}

/** One save of one container: holds the per-run state (states, staging dir, sandbox names). */
class AgentWorkspaceSaveAttempt {
  private static readonly SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
  readonly states: AgentWorkspaceSaveRepoState[] = [];
  private readonly excluded: AgentWorkspaceExcludedFile[] = [];
  private readonly sandbox: AgentWorkspaceSaveSandbox;
  private readonly tag: string;
  private stagingRun: string | undefined;

  constructor(
    private readonly shell: AgentWorkspaceSaveShellPort,
    private readonly remotes: GitHubRemoteUrl,
    private readonly context: AgentWorkspaceSaveAttemptContext,
  ) {
    this.tag = context.target.persistenceHash.slice(0, 8);
    const safeKey = context.target.persistenceHash.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 12) || 'container';
    this.sandbox = new AgentWorkspaceSaveSandbox(shell, context.timeoutMs, `sulla-save-${ safeKey }-${ context.timestamp.toLowerCase() }`);
  }

  async run(): Promise<AgentWorkspaceSaveOutcome> {
    const discovered = await this.discover();
    if ('reason' in discovered) return { ok: false, reason: discovered.reason, states: this.states };

    const repos: SavedWorkspaceRepo[] = [];
    const staged: StagedRepoBundle[] = [];
    for (const [index, repo] of discovered.repos.entries()) {
      const result = await this.saveRepo(repo, index);
      if (result.kind === 'failed') return { ok: false, reason: `${ this.relative(repo.containerPath) }: ${ result.reason }`, states: this.states };
      if (result.kind === 'saved') repos.push(result.repo);
      if (result.kind === 'bundled') staged.push(result.staged);
    }
    const excluded = this.excluded.length ? { excluded: [...this.excluded] } : {};
    if (!staged.length || !this.context.bundling) return { ok: true, repos, states: this.states, ...excluded };

    const bundles: SavedWorkspaceBundle[] = [];
    for (const { staged: file, bundle } of staged) {
      try {
        const archived = await this.context.bundling.archive.archive(this.context.target.persistenceHash, file);
        bundles.push({ ...bundle, path: archived });
      } catch (error) {
        return { ok: false, reason: `${ bundle.relativePath }: ${ bundle.pushFailure }; bundle could not be archived: ${ this.message(error) }`, states: this.states };
      }
    }

    return { ok: true, repos, states: this.states, bundles, ...excluded };
  }

  async discardStaging(): Promise<void> {
    if (!this.stagingRun) return;
    await this.shell.run(['sh', '-c', AgentWorkspaceSaveGitScript.DISCARD_RUN, 'sulla-workspace-bundle-cleanup', this.stagingRun], '', 30_000).catch(() => undefined);
    this.stagingRun = undefined;
  }

  /** VM side, no git: every .git in the whole layer, or a reason to keep the container. */
  private async discover(): Promise<{ repos: DiscoveredRepo[] } | { reason: string }> {
    let output: string;
    try {
      output = await this.shell.run(
        ['sh', '-c', AgentWorkspaceSaveGitScript.DISCOVER, 'sulla-workspace-discover', this.context.layer.upperDir, this.context.layer.workingDir],
        '',
        this.context.timeoutMs,
      );
    } catch (error) {
      return { reason: `could not search the writable layer for repos: ${ this.message(error) }` };
    }
    const repos: DiscoveredRepo[] = [];
    const failures: string[] = [];
    let dataBytes = 0;
    for (const line of output.split('\n')) {
      const fields = line.split('\t');
      if (fields[0] === 'R' && fields.length === 3) repos.push({ containerPath: fields[1], owner: fields[2] });
      else if (fields[0] === 'F' && fields.length >= 3) failures.push(`${ this.relative(fields[1]) }: ${ fields.slice(2).join(' ') }`);
      else if (fields[0] === 'L' && fields.length >= 2) failures.push(fields.slice(1).join(' '));
      else if (fields[0] === 'D' && fields.length === 2) dataBytes = Number.parseInt(fields[1], 10) || 0;
    }
    if (failures.length) return { reason: failures.join('; ') };
    if (!repos.length && dataBytes > this.context.limits.noRepoDataBytes) {
      return { reason: `no repo found but the layer holds data (${ dataBytes } bytes outside dependency/cache dirs)` };
    }

    return { repos };
  }

  private async saveRepo(found: DiscoveredRepo, index: number): Promise<RepoAttempt> {
    const relativePath = this.relative(found.containerPath);
    let absolutePath: string | undefined;
    try {
      absolutePath = this.absolutePathForRestore(found.containerPath);
    } catch (error) {
      return { kind: 'failed', reason: this.message(error) };
    }
    const repo: AgentWorkspaceSandboxRepo = { upperDir: this.context.layer.upperDir, image: this.context.layer.image, containerPath: found.containerPath, owner: found.owner };
    const wipRef = `refs/sulla/wip/${ this.tag }-${ this.context.timestamp }`;
    const remoteWipBase = `sulla/wip/${ this.tag }-${ this.context.timestamp }${ index ? `-${ index }` : '' }`;
    // Keep the HEAD ref beside the per-branch namespace: Git cannot store a branch
    // and child refs such as <tag>/<branch> at the same time.
    const wipBranch = `${ remoteWipBase }-head`;

    let commitOutput: string;
    try {
      const staleMinutes = Math.ceil(this.context.timeoutMs / 60_000) + 1;
      commitOutput = await this.sandbox.commit(repo, wipRef, AGENT_WORKSPACE_WIP_COMMIT_MESSAGE, staleMinutes, this.context.limits.untrackedFileBytes);
    } catch (error) {
      return { kind: 'failed', reason: `the commit sandbox could not run: ${ this.message(error) }` };
    }
    let committed: { url: string; branch: string; head: string; wip: string } | undefined;
    let commitFailure: string | undefined;
    const additionalBranches: Array<{ wipRef: string; originalBranch: string; head: string; kind: 'branch' | 'stash' }> = [];
    const excludedHere: AgentWorkspaceExcludedFile[] = [];
    for (const line of commitOutput.split('\n')) {
      const fields = line.split('\t');
      if (fields[0] === 'N' && fields.length === 5) {
        this.states.push({ relativePath, branch: fields[1] || null, head: fields[2] || null, dirtyFiles: this.count(fields[3]), unpushedCommits: this.count(fields[4]) });
      } else if (fields[0] === 'X' && fields.length === 3) {
        excludedHere.push({ relativePath, file: fields[1], reason: fields[2] });
      } else if (fields[0] === 'C' && fields.length === 5) {
        committed = { url: fields[1], branch: fields[2], head: fields[3], wip: fields[4] };
      } else if (fields[0] === 'B' && fields.length === 4) {
        additionalBranches.push({ wipRef: fields[1], originalBranch: fields[2], head: fields[3], kind: 'branch' });
      } else if (fields[0] === 'T' && fields.length === 4) {
        additionalBranches.push({ wipRef: fields[1], originalBranch: fields[2], head: fields[3], kind: 'stash' });
      } else if (fields[0] === 'F' && fields.length >= 2) {
        commitFailure = fields.slice(1).join(' ');
      }
    }
    const secretLike = excludedHere.filter(file => file.reason === 'secret-like');
    if (secretLike.length) {
      return { kind: 'failed', reason: `secret-like: ${ secretLike.map(file => file.file).join(', ').slice(0, 1_000) }` };
    }
    if (excludedHere.length && this.context.options.failOnExcludedFiles) {
      return { kind: 'failed', reason: `excluded files would not be saved: ${ excludedHere.map(file => `${ file.file } (${ file.reason })`).join(', ').slice(0, 1_000) }` };
    }
    if (commitFailure) return { kind: 'failed', reason: commitFailure };
    this.excluded.push(...excludedHere);
    if (!committed) {
      return commitOutput.split('\n').some(line => line.startsWith('K\t')) ? { kind: 'nothing' } : { kind: 'failed', reason: 'the commit sandbox reported no result' };
    }
    if (!AgentWorkspaceSaveAttempt.SHA.test(committed.wip) || (committed.head && !AgentWorkspaceSaveAttempt.SHA.test(committed.head))) {
      return { kind: 'failed', reason: 'the commit sandbox reported an invalid commit id' };
    }

    const url = committed.url ? this.remotes.normalize(committed.url) : undefined;
    let impossible: string;
    if (!committed.url) {
      impossible = 'no origin remote';
    } else if (!url) {
      impossible = `origin is not a github.com repository (${ this.host(committed.url) }); the token is never offered to it`;
    } else {
      const pushed = await this.push(repo, { wipRef, sha: committed.wip, url, branch: wipBranch, originalBranch: `${ committed.branch ?? '' }:${ this.context.limits.untrackedFileBytes }`, clean: committed.wip === committed.head });
      if ('branch' in pushed) {
        const pushedBranches: string[] = [];
        for (const extra of additionalBranches) {
          const target = `${ remoteWipBase }/${ extra.originalBranch }`;
          const branchPush = await this.push(repo, {
            wipRef: extra.wipRef,
            sha: extra.head,
            url,
            branch: target,
            // Only local branch tips may be satisfied by an exact live GitHub ref.
            originalBranch: `${ extra.kind === 'branch' ? '__local_branch_extra__' : '__stash_entry__' }:${ this.context.limits.untrackedFileBytes }`,
            clean: false,
          });
          if (!('branch' in branchPush)) {
            return { kind: 'failed', reason: `local ${ extra.kind } ${ extra.originalBranch } could not be saved: ${ branchPush.reason }` };
          }
          pushedBranches.push(branchPush.branch);
        }

        return {
          kind: 'saved',
          repo: {
            relativePath,
            remoteUrl: url,
            branch: pushed.branch,
            head: committed.wip,
            ...(committed.wip !== committed.head ? { wipCommit: committed.wip } : {}),
            ...(committed.branch && committed.branch !== pushed.branch ? { originalBranch: committed.branch } : {}),
            ...(pushedBranches.length ? { additionalBranches: pushedBranches } : {}),
            ...(absolutePath ? { absolutePath } : {}),
          },
        };
      }
      if ('reason' in pushed && /^(?:secret-like|fail-closed):/.test(pushed.reason)) {
        return { kind: 'failed', reason: pushed.reason };
      }
      impossible = pushed.reason;
    }
    if (!this.context.bundling) return { kind: 'failed', reason: impossible };

    return this.bundle(repo, relativePath, absolutePath, wipRef, wipBranch, impossible, { ...committed, url: url ?? this.stripCredentials(committed.url) });
  }

  private async push(repo: AgentWorkspaceSandboxRepo, args: Parameters<AgentWorkspaceSaveSandbox['push']>[1]): Promise<{ branch: string } | { reason: string }> {
    let output: string;
    try {
      output = await this.sandbox.push(repo, args, this.context.token ?? '');
    } catch (error) {
      return { reason: `the push sandbox could not run: ${ this.message(error) }` };
    }
    for (const line of output.split('\n')) {
      const fields = line.split('\t');
      if (fields[0] === 'S' && fields.length === 2 && fields[1]) return { branch: fields[1] };
      if ((fields[0] === 'P' || fields[0] === 'F') && fields.length >= 2) return { reason: fields.slice(1).join(' ') };
    }

    return { reason: 'the push sandbox reported no result' };
  }

  private async bundle(
    repo: AgentWorkspaceSandboxRepo,
    relativePath: string,
    absolutePath: string | undefined,
    wipRef: string,
    wipBranch: string,
    pushFailure: string,
    committed: { url: string; branch: string; head: string; wip: string },
  ): Promise<RepoAttempt> {
    const bundling = this.context.bundling as AgentWorkspaceSaveBundling;
    const maxBytes = bundling.maxBytes ?? AGENT_WORKSPACE_BUNDLE_MAX_BYTES;
    const clean = relativePath.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 80);
    const slug = `${ clean === '.' ? 'root' : clean }-${ createHash('sha256').update(repo.containerPath).digest('hex').slice(0, 8) }`;
    try {
      const runDir = await this.stagingDirectory(bundling.stagingRoot);
      await this.shell.run(['sh', '-c', AgentWorkspaceSaveGitScript.STAGE_REPO, 'sulla-workspace-stage-repo', runDir, slug, repo.owner], '', 30_000);
      const output = await this.sandbox.bundle(repo, `${ runDir }/${ slug }`, slug, wipRef, maxBytes, wipBranch);
      const failure = output.split('\n').find(line => line.startsWith('F\t'));
      if (failure || !output.split('\n').includes('B\tok')) return { kind: 'failed', reason: `${ pushFailure }; ${ failure?.slice(2) ?? 'bundle sandbox reported no result' }` };
      const measured = (await this.shell.run(['sh', '-c', AgentWorkspaceSaveGitScript.MEASURE, 'sulla-workspace-measure', runDir, slug], '', 60_000)).trim().split('\t');
      const bytes = Number.parseInt(measured[2] ?? '', 10);
      if (measured[0] !== 'M' || measured[1] !== `${ runDir }/${ slug }.bundle` || !Number.isSafeInteger(bytes) || bytes <= 0 || bytes > maxBytes || !/^[a-f0-9]{64}$/.test(measured[3] ?? '')) {
        return { kind: 'failed', reason: `${ pushFailure }; bundle report was invalid` };
      }

      return {
        kind: 'bundled',
        staged: {
          staged: { guestPath: measured[1], bytes, sha256: measured[3] },
          bundle: {
            relativePath,
            ...(absolutePath ? { absolutePath } : {}),
            ...(committed.url ? { remoteUrl: committed.url } : {}),
            branch: wipBranch,
            head: committed.wip,
            ...(committed.wip !== committed.head ? { wipCommit: committed.wip } : {}),
            ...(committed.branch ? { originalBranch: committed.branch } : {}),
            path: '',
            bytes,
            sha256: measured[3],
            pushFailure,
          },
        },
      };
    } catch (error) {
      return { kind: 'failed', reason: `${ pushFailure }; bundle could not be written: ${ this.message(error) }` };
    }
  }

  /** One unique mktemp dir per save run under the staging root (never a shared per-hash dir). */
  private async stagingDirectory(root: string): Promise<string> {
    if (this.stagingRun) return this.stagingRun;
    const cleanRoot = root.replace(/\/+$/, '');
    const key = this.context.target.persistenceHash.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64) || 'container';
    const dir = (await this.shell.run(['sh', '-c', AgentWorkspaceSaveGitScript.STAGE_RUN, 'sulla-workspace-stage', cleanRoot, key], '', 30_000)).trim();
    if (!dir.startsWith(`${ cleanRoot }/`) || dir.includes('..') || dir.includes('\n')) throw new Error('staging dir is outside the staging root');
    this.stagingRun = dir;

    return dir;
  }

  private relative(containerPath: string): string {
    return path.posix.relative(this.context.layer.workingDir || '/', containerPath) || '.';
  }

  /** The restorer can safely recreate escaping paths only under these container roots. */
  private absolutePathForRestore(containerPath: string): string | undefined {
    const absolute = path.posix.resolve(containerPath);
    const workingDir = path.posix.resolve(this.context.layer.workingDir || '/');
    const relative = path.posix.relative(workingDir, absolute);
    const outsideWorkingDir = relative === '..' || relative.startsWith('../') || path.posix.isAbsolute(relative);
    if (!outsideWorkingDir) return undefined;

    if (!['/home/sulla', '/tmp'].some(root => absolute.startsWith(root + '/'))) {
      throw new Error('repository at ' + absolute + ' is outside WorkingDir and cannot be restored under /home/sulla or /tmp');
    }

    return absolute;
  }

  private host(remoteUrl: string): string {
    try {
      return new URL(remoteUrl).host || 'local path';
    } catch {
      return /^[^@\s]+@([^:\s]+):/.exec(remoteUrl)?.[1] ?? 'local path';
    }
  }

  private stripCredentials(remoteUrl: string): string {
    try {
      const url = new URL(remoteUrl);
      if (url.username || url.password) {
        url.username = '';
        url.password = '';
      }
      return url.toString();
    } catch {
      return remoteUrl;
    }
  }

  private count(value: string): number {
    const parsed = Number.parseInt(value, 10);
    return Number.isSafeInteger(parsed) ? parsed : -1;
  }

  private message(error: unknown): string {
    return ((error as Error)?.message ?? String(error)).slice(0, 500);
  }
}
