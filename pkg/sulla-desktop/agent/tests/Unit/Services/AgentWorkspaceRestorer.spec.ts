// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AgentWorkspaceRestorer } from '@pkg/agent/services/AgentWorkspaceRestorer';
import {
  ContainerGitBundleRestorer,
  ContainerGitRepoCloner,
  GuestDockerFileStreamCommands,
  GuestWorkspaceGitStateReceiptReader,
  SavedBundleFileVerifier,
  type RestoreContainerCommandPort,
  type RestoreGitCredentials,
} from '@pkg/agent/services/AgentWorkspaceRestorePorts';
import type {
  ReceiptRepo,
  SavedWorkspaceLookup,
  SavedWorkspaceRecord,
} from '@pkg/agent/services/AgentWorkspaceRestoreTypes';

const HASH = '0123456789abcdef0123456789abcdef';
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Spec', GIT_AUTHOR_EMAIL: 'spec@example.invalid',
  GIT_COMMITTER_NAME: 'Spec', GIT_COMMITTER_EMAIL: 'spec@example.invalid',
  GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
};

/** A bare "GitHub" remote with an agent branch, a pushed WIP branch and an unpushed commit. */
class GitRemoteFixture {
  readonly root = mkdtempSync(path.join(os.tmpdir(), 'sulla-restore-'));
  readonly remote = path.join(this.root, 'remote.git');
  readonly author = path.join(this.root, 'author');
  readonly workspace = path.join(this.root, 'container', 'workspace');
  agentHead = '';
  wipCommit = '';
  unpushedCommit = '';

  constructor() {
    this.git(this.root, 'init', '--quiet', '--bare', '--initial-branch=main', this.remote);
    // Blobless clones need the server to allow filters, as GitHub does.
    this.git(this.remote, 'config', 'uploadpack.allowFilter', 'true');
    this.git(this.remote, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
    this.git(this.root, 'clone', '--quiet', this.remote, this.author);
    this.commit('README.md', 'base\n', 'base');
    this.git(this.author, 'push', '--quiet', 'origin', 'HEAD:main');
    this.git(this.author, 'checkout', '--quiet', '-b', 'agent/feature');
    this.commit('package.json', '{"name":"demo","scripts":{"postinstall":"touch INSTALLED"}}\n', 'agent work');
    this.agentHead = this.head();
    this.git(this.author, 'push', '--quiet', 'origin', 'agent/feature');
    this.git(this.author, 'checkout', '--quiet', '-b', 'sulla/wip/feature');
    this.commit('notes.txt', 'half-finished thought\n', 'WIP: uncommitted changes saved by Sulla');
    this.wipCommit = this.head();
    this.git(this.author, 'push', '--quiet', 'origin', 'sulla/wip/feature');
    this.git(this.author, 'checkout', '--quiet', 'agent/feature');
    this.commit('local.txt', 'never pushed\n', 'local only');
    this.unpushedCommit = this.head();
    this.git(this.author, 'reset', '--quiet', '--hard', this.agentHead);
    mkdirSync(this.workspace, { recursive: true });
  }

  get remoteUrl(): string {
    return `file://${ this.remote }`;
  }

  advanceRemote(branch: string): string {
    this.git(this.author, 'fetch', '--quiet', 'origin');
    this.git(this.author, 'checkout', '--quiet', '-B', branch, `origin/${ branch }`);
    this.commit('later.txt', 'pushed by someone later\n', 'later');
    this.git(this.author, 'push', '--quiet', 'origin', branch);
    return this.head();
  }

  git(cwd: string, ...args: string[]): string {
    const result = spawnSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' });
    if (result.status !== 0) throw new Error(`git ${ args.join(' ') } failed: ${ result.stderr }`);
    return result.stdout.trim();
  }

  inWorkspace(relative: string, ...args: string[]): string {
    return this.git(path.join(this.workspace, relative), ...args);
  }

  dispose(): void {
    rmSync(this.root, { recursive: true, force: true });
  }

  private commit(file: string, content: string, message: string): void {
    writeFileSync(path.join(this.author, file), content);
    this.git(this.author, 'add', file);
    this.git(this.author, 'commit', '--quiet', '-m', message);
  }

  private head(): string {
    return this.git(this.author, 'rev-parse', 'HEAD');
  }
}

/** Runs the cloner's in-container commands as local processes and keeps every command it ran. */
class LocalContainerCommands implements RestoreContainerCommandPort {
  readonly commands: string[][] = [];

  async run(_containerName: string, args: string[], input: string | undefined, timeoutMs: number): Promise<string> {
    this.commands.push(args);
    const result = spawnSync(args[0], args.slice(1), { input: input ?? '', env: GIT_ENV, encoding: 'utf8', timeout: timeoutMs });
    if (result.status !== 0) throw new Error(`command exited with code ${ result.status }: ${ result.stderr }`);
    return result.stdout;
  }
}

class NoCredentials implements RestoreGitCredentials {
  withAuth<T>(_remoteUrl: string, run: (auth: { mode: 'none' }) => Promise<T>): Promise<T> {
    return run({ mode: 'none' });
  }
}

class MemoryLookup implements SavedWorkspaceLookup {
  readonly restored: string[] = [];
  constructor(private readonly records: SavedWorkspaceRecord[] = []) {}

  async find(persistenceHash: string): Promise<SavedWorkspaceRecord | null> {
    return this.records.find(record => record.persistenceHash === persistenceHash) ?? null;
  }

  async markRestored(persistenceHash: string): Promise<void> {
    this.restored.push(persistenceHash);
  }
}

function setup(fixture: GitRemoteFixture, options: { records?: SavedWorkspaceRecord[]; receipt?: ReceiptRepo[] | null; now?: () => number; budgetMs?: number } = {}) {
  const commands = new LocalContainerCommands();
  const lookup = new MemoryLookup(options.records);
  const logger = { info: vi.fn(), warn: vi.fn() };
  const restorer = new AgentWorkspaceRestorer({
    lookup,
    receipts: { read: async() => options.receipt ?? null },
    cloner:   new ContainerGitRepoCloner(commands, new NoCredentials(), undefined, '/opt/sulla/git-cache', logger),
    logger,
    now:      options.now,
    restoreBudgetMs: options.budgetMs,
  });
  const target = { persistenceHash: HASH, containerName: 'sulla-agent-job-1-0-abcdef123456', workspaceRoot: fixture.workspace };
  return { commands, lookup, logger, restorer, target };
}

function record(fixture: GitRemoteFixture, overrides: Partial<SavedWorkspaceRecord> = {}): SavedWorkspaceRecord {
  return {
    persistenceHash: HASH,
    kind:            'delegated',
    jobId:           'job-1',
    taskIndex:       0,
    repos:           [{
      relativePath: 'repo', remoteUrl: fixture.remoteUrl, branch: 'sulla/wip/feature',
      head: fixture.agentHead, wipCommit: fixture.wipCommit, originalBranch: 'agent/feature',
    }],
    savedAt: '2026-12-11T10:00:00.000Z',
    reason:  'parked',
    ...overrides,
  };
}

describe('C3 wake after removal: re-clone the saved branch before the next turn', () => {
  let fixture: GitRemoteFixture;
  beforeEach(() => { fixture = new GitRemoteFixture() });
  afterEach(() => fixture.dispose());

  it('re-clones the pushed WIP branch blobless and lands exactly on the WIP commit, kept as a commit', async() => {
    // risk: data accuracy — the agent must continue exactly where it parked, including uncommitted work.
    const saved = record(fixture);
    saved.repos[0].additionalBranches = ['agent/extra', 'agent/stash'];
    Object.assign(saved, { pushedBranches: [
      { branch: 'agent/extra', head: 'abcdef0123456789abcdef0123456789abcdef01' },
      { branch: 'agent/stash', head: 'abcdef0123456789abcdef0123456789abcdef02' },
      { branch: 'agent/stash/0', head: 'abcdef0123456789abcdef0123456789abcdef03' },
      { branch: 'agent/stash/17', head: 'abcdef0123456789abcdef0123456789abcdef04' },
    ] });
    const { restorer, target, lookup } = setup(fixture, { records: [saved] });

    const outcome = await restorer.restore(target);

    expect(outcome).toMatchObject({ status: 'restored', source: 'record', repos: [{ relativePath: 'repo', branch: 'sulla/wip/feature', head: fixture.wipCommit, remoteRelation: 'exact' }] });
    expect(fixture.inWorkspace('repo', 'rev-parse', 'HEAD')).toBe(fixture.wipCommit);
    expect(fixture.inWorkspace('repo', 'symbolic-ref', '--short', 'HEAD')).toBe('sulla/wip/feature');
    expect(fixture.inWorkspace('repo', 'log', '-1', '--format=%s')).toBe('WIP: uncommitted changes saved by Sulla');
    expect(fixture.inWorkspace('repo', 'status', '--porcelain')).toBe('');
    expect(readFileSync(path.join(fixture.workspace, 'repo', 'notes.txt'), 'utf8')).toBe('half-finished thought\n');
    expect(fixture.inWorkspace('repo', 'config', 'remote.origin.partialclonefilter')).toBe('blob:none');
    expect(fixture.inWorkspace('repo', 'rev-parse', '--abbrev-ref', '@{u}')).toBe('origin/sulla/wip/feature');
    expect(lookup.restored).toEqual([HASH]);
    const notice = restorer.noticeFor(outcome)!;
    expect(notice).toContain('sulla/wip/feature');
    expect(notice).toContain(`repo -> sulla/wip/feature @ ${ fixture.wipCommit.slice(0, 12) }`);
    expect(notice).toContain('repo: agent/extra');
    expect(notice).toContain('agent/extra @ abcdef012345');
    expect(notice).toContain('Saved stash entries: agent/stash (apply with: git fetch origin agent/stash && git stash apply FETCH_HEAD); agent/stash/0 (apply with: git fetch origin agent/stash/0 && git stash apply FETCH_HEAD); agent/stash/17 (apply with: git fetch origin agent/stash/17 && git stash apply FETCH_HEAD).');
    expect(notice).not.toMatch(/Extra pushed branches:[^.]*agent\/stash/);
    expect(notice).toContain('from agent/feature');
    expect(notice).not.toContain('Automatic workspace restore failed');
  });

  it('does no dependency install: only git runs, and the repo postinstall never fires', async() => {
    // risk: C3 timing — a restore must finish in minutes, never wait on an install.
    const { restorer, target, commands } = setup(fixture, { records: [record(fixture)] });

    const outcome = await restorer.restore(target);

    expect(outcome.status).toBe('restored');
    const ran = commands.commands.map(args => args.join(' ')).join('\n');
    expect(ran).not.toMatch(/\b(npm|yarn|pnpm|bun)\b[^\n]*\b(install|ci|add)\b/);
    expect(existsSync(path.join(fixture.workspace, 'repo', 'node_modules'))).toBe(false);
    expect(existsSync(path.join(fixture.workspace, 'repo', 'INSTALLED'))).toBe(false);
    expect(outcome.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('checks out the remote tip when the branch moved past the saved commit and says so', async() => {
    // risk: data accuracy — never silently roll back commits pushed after the save.
    const saved = record(fixture, { repos: [{ relativePath: 'repo', remoteUrl: fixture.remoteUrl, branch: 'agent/feature', head: fixture.agentHead }] });
    const newer = fixture.advanceRemote('agent/feature');
    const { restorer, target } = setup(fixture, { records: [saved] });

    const outcome = await restorer.restore(target);

    expect(outcome).toMatchObject({ status: 'restored', repos: [{ head: newer, remoteRelation: 'advanced' }] });
    expect(fixture.inWorkspace('repo', 'merge-base', '--is-ancestor', fixture.agentHead, 'HEAD')).toBe('');
    expect(restorer.noticeFor(outcome)).toContain('remote branch had newer commits');
  });

  it('fails with the exact reason when the saved commit never reached the remote, keeping the fallback notice', async() => {
    // risk: data accuracy — claiming a restore that is missing work would mislead the agent.
    const saved = record(fixture, { repos: [{ relativePath: 'repo', remoteUrl: fixture.remoteUrl, branch: 'agent/feature', head: fixture.unpushedCommit }] });
    const { restorer, target, lookup } = setup(fixture, { records: [saved] });

    const outcome = await restorer.restore(target);

    expect(outcome.status).toBe('failed');
    expect(outcome.status === 'failed' && outcome.reason).toContain('the saved commit is not on the remote');
    expect(outcome.status === 'failed' && outcome.reason).toContain('repo (agent/feature @');
    expect(lookup.restored).toEqual([]);
    const notice = restorer.noticeFor(outcome)!;
    expect(notice).toMatch(/^Automatic workspace restore failed: .*saved commit is not on the remote/);
    expect(notice).toContain(`repo -> agent/feature @ ${ fixture.unpushedCommit.slice(0, 12) }`);
    expect(notice).toContain(AgentWorkspaceRestorer.UNAVAILABLE_NOTICE);
  });

  it('recovers a deleted branch by fetching the saved SHA and recreating its local branch', async() => {
    fixture.git(fixture.author, 'push', '--quiet', 'origin', 'agent/feature:refs/heads/deleted/branch');
    fixture.git(fixture.author, 'push', '--quiet', 'origin', '--delete', 'deleted/branch');
    const saved = record(fixture, { repos: [{ relativePath: 'repo', remoteUrl: fixture.remoteUrl, branch: 'deleted/branch', head: fixture.agentHead }] });
    const { restorer, target } = setup(fixture, { records: [saved] });

    const outcome = await restorer.restore(target);

    expect(outcome).toMatchObject({ status: 'restored', repos: [{ relativePath: 'repo', branch: 'deleted/branch', head: fixture.agentHead }] });
    expect(fixture.inWorkspace('repo', 'rev-parse', 'HEAD')).toBe(fixture.agentHead);
    expect(fixture.inWorkspace('repo', 'symbolic-ref', '--short', 'HEAD')).toBe('deleted/branch');
    expect(restorer.noticeFor(outcome)).toContain(`repo -> deleted/branch @ ${ fixture.agentHead.slice(0, 12) }`);
  });

  it('restores good repos and records a later repo failure without aborting the workspace restore', async() => {
    const saved = record(fixture, { repos: [
      { relativePath: 'a', remoteUrl: fixture.remoteUrl, branch: 'sulla/wip/feature', head: fixture.agentHead, wipCommit: fixture.wipCommit },
      { relativePath: 'b', remoteUrl: fixture.remoteUrl, branch: 'deleted/branch', head: fixture.unpushedCommit },
    ] });
    const { restorer, target, lookup } = setup(fixture, { records: [saved] });

    const outcome = await restorer.restore(target);

    expect(outcome).toMatchObject({
      status: 'restored',
      repos: [{ relativePath: 'a', head: fixture.wipCommit }],
      repoResults: [
        { relativePath: 'a', status: 'restored', sha: fixture.wipCommit },
        { relativePath: 'b', status: 'failed', sha: fixture.unpushedCommit },
      ],
    });
    expect(fixture.inWorkspace('a', 'rev-parse', 'HEAD')).toBe(fixture.wipCommit);
    expect(lookup.restored).toEqual([]);
    expect(restorer.noticeFor(outcome)).toContain(`b -> deleted/branch @ ${ fixture.unpushedCommit.slice(0, 12) }`);
  });

  it('refuses a saved path that escapes the workspace', async() => {
    // risk: irreversible side effects — a hostile record must not write outside the workspace.
    const saved = record(fixture, { repos: [{ relativePath: '../../etc', remoteUrl: fixture.remoteUrl, branch: 'agent/feature', head: fixture.agentHead }] });
    const { restorer, target, commands } = setup(fixture, { records: [saved] });

    const outcome = await restorer.restore(target);
    expect(outcome).toMatchObject({
      status: 'failed',
      repoResults: [{ relativePath: '../../etc', branch: 'agent/feature', sha: fixture.agentHead, status: 'failed' }],
    });
    expect(outcome.status === 'failed' && outcome.reason).toContain('escapes the workspace');
    expect(commands.commands).toEqual([]);
  });

  it('uses a recorded original path outside WorkingDir only when it is under /tmp', async() => {
    const saved = record(fixture, { repos: [{ relativePath: '../../outside', remoteUrl: fixture.remoteUrl, branch: 'agent/feature', head: fixture.agentHead }] });
    Object.assign(saved.repos[0], { absolutePath: path.join(fixture.root, 'outside-repo') });
    const { restorer, target } = setup(fixture, { records: [saved] });

    const outcome = await restorer.restore(target);

    expect(outcome).toMatchObject({ status: 'restored', repos: [{ relativePath: '../../outside', head: fixture.agentHead }] });
    expect(fixture.git(path.join(fixture.root, 'outside-repo'), 'rev-parse', 'HEAD')).toBe(fixture.agentHead);
  });

  it('stops at the time budget instead of running past the 3 minute target', async() => {
    const clock = { t: 0 };
    const saved = record(fixture, { repos: [
      { relativePath: 'a', remoteUrl: fixture.remoteUrl, branch: 'agent/feature', head: fixture.agentHead },
      { relativePath: 'b', remoteUrl: fixture.remoteUrl, branch: 'agent/feature', head: fixture.agentHead },
    ] });
    const { restorer, target } = setup(fixture, { records: [saved], now: () => (clock.t += 60_000), budgetMs: 170_000 });

    const outcome = await restorer.restore(target);

    expect(outcome).toMatchObject({ status: 'restored', repoResults: [
      { relativePath: 'a', status: 'restored' },
      { relativePath: 'b', status: 'failed', reason: expect.stringContaining('budget') },
    ] });
  });

  it('keeps today\'s fallback notice when nothing was recorded', async() => {
    const { restorer, target, commands } = setup(fixture);

    const outcome = await restorer.restore(target);

    expect(outcome.status).toBe('no-record');
    expect(restorer.noticeFor(outcome)).toBe(AgentWorkspaceRestorer.UNAVAILABLE_NOTICE);
    expect(commands.commands).toEqual([]);
  });
});

describe('C3 manual docker rm: no record, git-state receipt fallback', () => {
  let fixture: GitRemoteFixture;
  beforeEach(() => { fixture = new GitRemoteFixture() });
  afterEach(() => fixture.dispose());

  it('re-clones the upstream branch at its remote tip and tells the agent what unpushed work was lost', async() => {
    // risk: data accuracy — the agent must know which work did not survive a manual removal.
    const receipt: ReceiptRepo[] = [{
      path: path.join(fixture.workspace, 'repo'), branch: 'agent/feature', head: fixture.unpushedCommit,
      upstream: 'origin/agent/feature', remoteUrl: fixture.remoteUrl, dirtyFiles: 3, unpushedCommits: 1,
    }];
    const { restorer, target, lookup } = setup(fixture, { receipt });

    const outcome = await restorer.restore(target);

    expect(outcome).toMatchObject({ status: 'restored', source: 'receipt', repos: [{ relativePath: 'repo', branch: 'agent/feature', head: fixture.agentHead }] });
    expect(fixture.inWorkspace('repo', 'rev-parse', 'HEAD')).toBe(fixture.agentHead);
    expect(lookup.restored).toEqual([]);
    const notice = restorer.noticeFor(outcome)!;
    expect(notice).toContain('1 unpushed commit(s) and 3 uncommitted file(s)');
    expect(notice).not.toContain('WIP commit');
  });

  it('fails with the never-pushed branch named when nothing in the receipt can be restored', async() => {
    const receipt: ReceiptRepo[] = [{
      path: path.join(fixture.workspace, 'scratch'), branch: 'local-only', head: fixture.unpushedCommit,
      upstream: null, remoteUrl: null, dirtyFiles: 0, unpushedCommits: 4,
    }];
    const { restorer, target } = setup(fixture, { receipt });

    const outcome = await restorer.restore(target);

    expect(outcome.status).toBe('failed');
    expect(restorer.noticeFor(outcome)).toContain('branch local-only was never pushed');
  });

  it('reads the receipt the launcher wrote beside the provider homes', async() => {
    const conversations = path.join(fixture.root, 'conversations');
    mkdirSync(path.join(conversations, HASH), { recursive: true });
    writeFileSync(path.join(conversations, HASH, '.workspace-git-state.json'), JSON.stringify({
      version: 1, checkedAt: 1, containerName: 'c', jobId: 'job-1', taskIndex: 0, persistenceKind: 'delegated', error: null,
      repos: [{ path: '/workspace/repo', branch: 'agent/feature', head: fixture.agentHead, dirtyFiles: 0, unpushedCommits: 0, upstream: 'origin/agent/feature', remoteUrl: fixture.remoteUrl }],
    }));
    const commands = new LocalContainerCommands();
    const reader = new GuestWorkspaceGitStateReceiptReader((args, input, timeoutMs) => commands.run('vm', args, input, timeoutMs ?? 10_000), conversations, { info: vi.fn(), warn: vi.fn() });

    await expect(reader.read(HASH)).resolves.toEqual([expect.objectContaining({ path: '/workspace/repo', remoteUrl: fixture.remoteUrl })]);
    await expect(reader.read('ffffffffffffffffffffffffffffffff')).resolves.toBeNull();
    await expect(reader.read('../escape')).resolves.toBeNull();
  });
});

describe('C4 reopen after 2h: finished task whose container was removed is re-cloned like C3', () => {
  let fixture: GitRemoteFixture;
  beforeEach(() => { fixture = new GitRemoteFixture() });
  afterEach(() => fixture.dispose());

  it('restores a finished-then-removed workspace on its agent branch', async() => {
    const saved = record(fixture, { reason: 'finished', repos: [{ relativePath: '.', remoteUrl: fixture.remoteUrl, branch: 'agent/feature', head: fixture.agentHead }] });
    const { restorer, target } = setup(fixture, { records: [saved] });

    const outcome = await restorer.restore(target);

    expect(outcome).toMatchObject({ status: 'restored', repos: [{ relativePath: '.', head: fixture.agentHead, remoteRelation: 'exact' }] });
    expect(fixture.git(fixture.workspace, 'rev-parse', 'HEAD')).toBe(fixture.agentHead);
    expect(fixture.git(fixture.workspace, 'symbolic-ref', '--short', 'HEAD')).toBe('agent/feature');
  });
});

/**
 * Runs GuestDockerFileStreamCommands for real, except that the
 * `<runtime> exec -- docker exec -i <container>` prefix is dropped so the
 * script runs locally with the bundle file streamed to its stdin.
 */
class LocalStreamSpawn {
  readonly containers: string[] = [];

  readonly spawn = ((_binary: string, args: readonly string[], options: object) => {
    this.containers.push(args[5]);
    return spawn(args[6], args.slice(7), { ...options, env: GIT_ENV });
  }) as unknown as typeof import('node:child_process').spawn;
}

describe('C3 stopped/failed work kept as a bundle comes back on wake', () => {
  let fixture: GitRemoteFixture;
  let records: string;
  beforeEach(() => {
    fixture = new GitRemoteFixture();
    records = path.join(fixture.root, 'userData', 'agent-workspace-save-records');
  });
  afterEach(() => fixture.dispose());

  /** Writes the bundle B's archive would have kept: every local branch plus HEAD, never pushed. */
  function archiveBundle(name = 'repo-local.bundle') {
    fixture.git(fixture.author, 'branch', '-f', 'agent/unpushed', fixture.unpushedCommit);
    mkdirSync(path.join(records, HASH), { recursive: true });
    const file = path.join(records, HASH, name);
    fixture.git(fixture.author, 'bundle', 'create', file, '--branches', 'HEAD');
    const bytes = readFileSync(file);
    return {
      relativePath: 'local', remoteUrl: 'https://github.com/owner/repo.git', branch: 'agent/unpushed',
      head: fixture.unpushedCommit, path: file, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
    };
  }

  function bundleSetup(recordsList: SavedWorkspaceRecord[]) {
    const streams = new LocalStreamSpawn();
    const lookup = new MemoryLookup(recordsList);
    const logger = { info: vi.fn(), warn: vi.fn() };
    const restorer = new AgentWorkspaceRestorer({
      lookup,
      receipts: { read: async() => null },
      cloner:   new ContainerGitRepoCloner(new LocalContainerCommands(), new NoCredentials(), undefined, '/opt/sulla/git-cache', logger),
      bundles:  new ContainerGitBundleRestorer(new SavedBundleFileVerifier(records), new GuestDockerFileStreamCommands(() => 'sulla-runtime', streams.spawn)),
      logger,
    });
    const target = { persistenceHash: HASH, containerName: 'sulla-agent-job-1-0-abcdef123456', workspaceRoot: fixture.workspace };
    return { restorer, target, lookup, streams };
  }

  it('streams the bundle into the container and lands on the never-pushed commit, beside a pushed repo', async() => {
    // risk: data accuracy — unpushed work saved only as a bundle must not be lost when the container is gone.
    const bundle = archiveBundle();
    const { restorer, target, lookup, streams } = bundleSetup([record(fixture, { reason: 'stopped', bundles: [bundle] })]);

    const outcome = await restorer.restore(target);

    expect(outcome).toMatchObject({ status: 'restored', source: 'record' });
    expect(outcome.status === 'restored' && outcome.repos.map(repo => [repo.relativePath, repo.source])).toEqual([['repo', 'remote'], ['local', 'bundle']]);
    expect(fixture.inWorkspace('local', 'rev-parse', 'HEAD')).toBe(fixture.unpushedCommit);
    expect(fixture.inWorkspace('local', 'symbolic-ref', '--short', 'HEAD')).toBe('agent/unpushed');
    expect(readFileSync(path.join(fixture.workspace, 'local', 'local.txt'), 'utf8')).toBe('never pushed\n');
    expect(fixture.inWorkspace('local', 'status', '--porcelain')).toBe('');
    // origin points back at GitHub so the agent can push, but nothing was fetched from it.
    expect(fixture.inWorkspace('local', 'remote', 'get-url', 'origin')).toBe('https://github.com/owner/repo.git');
    expect(fixture.inWorkspace('local', 'for-each-ref', '--format=%(refname)', 'refs/remotes')).toBe('');
    expect(fixture.inWorkspace('repo', 'rev-parse', 'HEAD')).toBe(fixture.wipCommit);
    expect(streams.containers).toEqual([target.containerName]);
    expect(lookup.restored).toEqual([HASH]);
    expect(restorer.noticeFor(outcome)).toContain(`local -> agent/unpushed @ ${ fixture.unpushedCommit.slice(0, 12) }`);
    expect(restorer.noticeFor(outcome)).toContain('never pushed, so push it when you can');
  });

  it('restores a record that holds only bundles', async() => {
    // risk: data accuracy — a repo with no reachable remote is saved only as a bundle.
    const bundle = archiveBundle();
    const { restorer, target } = bundleSetup([record(fixture, { reason: 'failed', repos: [], bundles: [bundle] })]);

    const outcome = await restorer.restore(target);

    expect(outcome).toMatchObject({ status: 'restored', repos: [{ relativePath: 'local', head: fixture.unpushedCommit, source: 'bundle' }] });
  });

  it('refuses a bundle whose bytes no longer match the record, before streaming it', async() => {
    // risk: data accuracy — a truncated or swapped bundle must never be restored as the agent's work.
    const bundle = archiveBundle();
    writeFileSync(bundle.path, Buffer.concat([readFileSync(bundle.path), Buffer.from('x')]));
    const { restorer, target, streams } = bundleSetup([record(fixture, { repos: [], bundles: [bundle] })]);

    const outcome = await restorer.restore(target);

    expect(outcome).toMatchObject({ status: 'failed' });
    expect(outcome.status === 'failed' && outcome.reason).toMatch(/expected \d+/);
    expect(streams.containers).toEqual([]);
    expect(existsSync(path.join(fixture.workspace, 'local'))).toBe(false);
  });

  it('refuses a bundle path outside this workspace\'s record directory', async() => {
    // risk: permissions — a record must not stream an arbitrary Mac file into a container.
    const bundle = archiveBundle();
    const elsewhere = path.join(fixture.root, 'secret.bundle');
    writeFileSync(elsewhere, readFileSync(bundle.path));
    const { restorer, target, streams } = bundleSetup([record(fixture, { repos: [], bundles: [{ ...bundle, path: elsewhere }] })]);

    const outcome = await restorer.restore(target);

    expect(outcome.status === 'failed' && outcome.reason).toContain('not in this workspace');
    expect(streams.containers).toEqual([]);
  });

  it('fails the restore with a clear reason when no bundle restorer is wired', async() => {
    // risk: data accuracy — silently skipping a bundle would tell the agent its work is back when it is not.
    const bundle = archiveBundle();
    const { target } = bundleSetup([]);
    const restorer = new AgentWorkspaceRestorer({
      lookup:   new MemoryLookup([record(fixture, { repos: [], bundles: [bundle] })]),
      receipts: { read: async() => null },
      cloner:   new ContainerGitRepoCloner(new LocalContainerCommands(), new NoCredentials(), undefined, '/opt/sulla/git-cache', { info: vi.fn(), warn: vi.fn() }),
      logger:   { info: vi.fn(), warn: vi.fn() },
    });

    const outcome = await restorer.restore(target);

    expect(outcome.status === 'failed' && outcome.reason).toContain('no bundle restorer');
  });
});
