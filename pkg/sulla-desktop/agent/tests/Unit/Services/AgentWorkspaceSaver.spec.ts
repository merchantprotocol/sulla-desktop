// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  AGENT_WORKSPACE_WIP_COMMIT_MESSAGE,
  AgentWorkspaceSaver,
  DockerAgentWorkspaceSaveLayerLocator,
  type AgentWorkspaceSaveShellPort,
} from '@pkg/main/agentContainerLifecycle/AgentWorkspaceSaver';

const HASH = 'abcdef0123456789abcdef0123456789';
const NOW = Date.parse('2026-12-11T10:20:30.000Z');
const WIP_TS = '20261211-102030Z';

/** Runs the real save program with the local shell and real git, as the VM would. */
class LocalShell implements AgentWorkspaceSaveShellPort {
  readonly stdins: string[] = [];

  run(args: string[], stdin: string): Promise<string> {
    this.stdins.push(stdin);
    return new Promise((resolve, reject) => {
      const child = spawn(args[0], args.slice(1), { stdio: ['pipe', 'pipe', 'pipe'] });
      let out = '';
      child.stdout.on('data', chunk => { out += chunk });
      child.on('error', reject);
      child.on('close', code => code === 0 ? resolve(out) : reject(new Error(`exit ${ code }`)));
      child.stdin.end(stdin);
    });
  }
}

class GitFixture {
  readonly root = mkdtempSync(path.join(tmpdir(), 'sulla-save-'));
  readonly upper = path.join(this.root, 'upper');
  readonly remote = path.join(this.root, 'remote.git');
  readonly checkout = path.join(this.upper, 'workspace', 'app');

  constructor() {
    this.git(this.root, 'init', '-q', '--bare', '-b', 'main', this.remote);
    const seed = path.join(this.root, 'seed');
    this.git(this.root, 'clone', '-q', this.remote, seed);
    writeFileSync(path.join(seed, 'README.md'), 'hello\n');
    this.git(seed, 'add', '.');
    this.commit(seed, 'seed');
    this.git(seed, 'push', '-q', 'origin', 'HEAD:main');
    mkdirSync(path.dirname(this.checkout), { recursive: true });
    this.git(this.root, 'clone', '-q', this.remote, this.checkout);
  }

  git(cwd: string, ...args: string[]): string {
    return execFileSync('git', ['-c', 'safe.directory=*', ...args], { cwd, encoding: 'utf8' }).trim();
  }

  commit(cwd: string, message: string): void {
    this.git(cwd, '-c', 'user.name=Test', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', message);
  }

  remoteHead(branch: string): string {
    try {
      return this.git(this.root, '--git-dir', this.remote, 'rev-parse', `refs/heads/${ branch }`);
    } catch {
      return '';
    }
  }

  saver(token?: string): { saver: AgentWorkspaceSaver; shell: LocalShell } {
    const shell = new LocalShell();
    const saver = new AgentWorkspaceSaver(
      { locate: async() => ({ upperDir: this.upper, workingDir: '/workspace' }) },
      shell,
      { githubToken: async() => token },
      () => NOW,
      60_000,
    );
    return { saver, shell };
  }

  dispose(): void {
    rmSync(this.root, { recursive: true, force: true });
  }
}

const target = { containerId: 'c1', containerName: 'sulla-agent-job-1-0-abc', persistenceHash: HASH };

describe('C2 workspace save before removal (real git, VM-side overlay checkout)', () => {
  let fixture: GitFixture;
  beforeEach(() => { fixture = new GitFixture() });
  afterEach(() => fixture.dispose());

  // risk: data loss — uncommitted work on the agent branch is WIP-committed, pushed and verified on that branch.
  it('commits dirty work as WIP on the agent branch, pushes it and verifies the remote head', async() => {
    fixture.git(fixture.checkout, 'switch', '-q', '-c', 'agent/feature');
    writeFileSync(path.join(fixture.checkout, 'work.txt'), 'unsaved\n');
    writeFileSync(path.join(fixture.checkout, '.gitignore'), 'ignored.log\n');
    writeFileSync(path.join(fixture.checkout, 'ignored.log'), 'noise\n');

    const outcome = await fixture.saver().saver.save(target);

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const [repo] = outcome.repos;
    expect(repo).toMatchObject({ relativePath: 'app', remoteUrl: fixture.remote, branch: 'agent/feature' });
    expect(repo.originalBranch).toBeUndefined();
    expect(repo.wipCommit).toBe(repo.head);
    expect(fixture.remoteHead('agent/feature')).toBe(repo.head);
    expect(fixture.git(fixture.checkout, 'log', '-1', '--format=%s')).toBe(AGENT_WORKSPACE_WIP_COMMIT_MESSAGE);
    expect(fixture.git(fixture.checkout, 'ls-tree', '--name-only', 'HEAD')).not.toContain('ignored.log');
    expect(outcome.states[0]).toMatchObject({ relativePath: 'app', branch: 'agent/feature', dirtyFiles: 2 });
  });

  // risk: data loss / main corruption — work on the default branch never lands on main; it goes to sulla/wip/<hash>-<ts>.
  it('never pushes to the default branch: work on main goes to sulla/wip/<hash>-<ts>', async() => {
    const mainBefore = fixture.remoteHead('main');
    writeFileSync(path.join(fixture.checkout, 'work.txt'), 'unsaved\n');

    const outcome = await fixture.saver().saver.save(target);

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const wipBranch = `sulla/wip/abcdef01-${ WIP_TS }`;
    expect(outcome.repos[0]).toMatchObject({ branch: wipBranch, originalBranch: 'main' });
    expect(fixture.remoteHead(wipBranch)).toBe(outcome.repos[0].head);
    expect(fixture.remoteHead('main')).toBe(mainBefore);
  });

  // risk: data loss — committed-but-unpushed commits on a clean tree are pushed too, with no WIP commit.
  it('pushes unpushed commits on a clean tree without a WIP commit', async() => {
    fixture.git(fixture.checkout, 'switch', '-q', '-c', 'agent/commits');
    writeFileSync(path.join(fixture.checkout, 'done.txt'), 'done\n');
    fixture.git(fixture.checkout, 'add', '.');
    fixture.commit(fixture.checkout, 'agent work');

    const outcome = await fixture.saver().saver.save(target);

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.repos[0].wipCommit).toBeUndefined();
    expect(fixture.remoteHead('agent/commits')).toBe(fixture.git(fixture.checkout, 'rev-parse', 'HEAD'));
  });

  // risk: overwriting someone else's work — a push conflict is never forced; the WIP goes to sulla/wip/<branch>-<ts>.
  it('on a push conflict, does not force: pushes to sulla/wip/<branch>-<ts> and verifies it', async() => {
    fixture.git(fixture.checkout, 'switch', '-q', '-c', 'agent/shared');
    fixture.git(fixture.checkout, 'push', '-q', 'origin', 'agent/shared');
    const other = path.join(fixture.root, 'other');
    fixture.git(fixture.root, 'clone', '-q', '-b', 'agent/shared', fixture.remote, other);
    writeFileSync(path.join(other, 'theirs.txt'), 'theirs\n');
    fixture.git(other, 'add', '.');
    fixture.commit(other, 'someone else');
    fixture.git(other, 'push', '-q', 'origin', 'agent/shared');
    const theirs = fixture.remoteHead('agent/shared');
    writeFileSync(path.join(fixture.checkout, 'mine.txt'), 'mine\n');

    const outcome = await fixture.saver().saver.save(target);

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const wipBranch = `sulla/wip/agent-shared-${ WIP_TS }`;
    expect(outcome.repos[0]).toMatchObject({ branch: wipBranch, originalBranch: 'agent/shared' });
    expect(fixture.remoteHead(wipBranch)).toBe(outcome.repos[0].head);
    expect(fixture.remoteHead('agent/shared')).toBe(theirs);
  });

  // risk: data loss — an unreachable remote (network off) fails the save with a reason and the state that is at risk.
  it('fails with a reason when the push cannot reach the remote', async() => {
    fixture.git(fixture.checkout, 'switch', '-q', '-c', 'agent/offline');
    fixture.git(fixture.checkout, 'remote', 'set-url', 'origin', path.join(fixture.root, 'gone.git'));
    writeFileSync(path.join(fixture.checkout, 'work.txt'), 'unsaved\n');

    const outcome = await fixture.saver().saver.save(target);

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reason).toMatch(/^app: push failed/);
    expect(outcome.states[0]).toMatchObject({ relativePath: 'app', branch: 'agent/offline', dirtyFiles: 1 });
  });

  // risk: data loss — a checkout with no GitHub remote cannot be saved, so it must not count as saved.
  it('fails when the repo has no origin remote', async() => {
    fixture.git(fixture.checkout, 'remote', 'remove', 'origin');

    const outcome = await fixture.saver().saver.save(target);

    expect(outcome).toMatchObject({ ok: false, reason: 'app: no origin remote' });
  });

  // risk: secret leak — the token travels on stdin only and is redacted from anything returned.
  it('passes the GitHub token on stdin, never argv, and redacts it from failures', async() => {
    fixture.git(fixture.checkout, 'remote', 'set-url', 'origin', path.join(fixture.root, 'gone-tok_secret123.git'));
    writeFileSync(path.join(fixture.checkout, 'work.txt'), 'unsaved\n');
    const { saver, shell } = fixture.saver('tok_secret123');

    const outcome = await saver.save(target);

    expect(shell.stdins).toEqual(['tok_secret123\n']);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reason).not.toContain('tok_secret123');
  });
});

describe('C2 overlay layer locator', () => {
  // risk: data loss — a running container is never saved from its layer (the agent may be writing to it).
  it('refuses a running container and a non-overlay driver', async() => {
    const running = new DockerAgentWorkspaceSaveLayerLocator({ run: async() => 'true\t{"Name":"overlay2","Data":{"UpperDir":"/var/lib/docker/overlay2/x/diff"}}\t"/workspace"\n' });
    await expect(running.locate('c1')).rejects.toThrow(/running/);
    const snapshotter = new DockerAgentWorkspaceSaveLayerLocator({ run: async() => 'false\t{"Name":"overlayfs","Data":null}\t"/workspace"\n' });
    await expect(snapshotter.locate('c1')).rejects.toThrow(/overlay2/);
  });

  it('reads UpperDir and WorkingDir of a stopped container', async() => {
    const locator = new DockerAgentWorkspaceSaveLayerLocator({ run: async() => 'false\t{"Name":"overlay2","Data":{"UpperDir":"/var/lib/docker/overlay2/abc/diff"}}\t"/home/agent/work"\n' });
    await expect(locator.locate('c1')).resolves.toEqual({ upperDir: '/var/lib/docker/overlay2/abc/diff', workingDir: '/home/agent/work' });
  });
});
