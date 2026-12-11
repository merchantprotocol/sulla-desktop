// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { AgentWorkspaceBundleArchive, type AgentWorkspaceBundleTransferPort } from '@pkg/main/agentContainerLifecycle/AgentWorkspaceBundleArchive';
import {
  AGENT_WORKSPACE_WIP_COMMIT_MESSAGE,
  AgentWorkspaceSaver,
  DockerAgentWorkspaceSaveLayerLocator,
  type AgentWorkspaceSaveBundling,
  type AgentWorkspaceSaveShellPort,
} from '@pkg/main/agentContainerLifecycle/AgentWorkspaceSaver';

const HASH = 'abcdef0123456789abcdef0123456789';
const NOW = Date.parse('2026-12-11T10:20:30.000Z');
const WIP_TS = '20261211-102030Z';

/** Runs the real save program with the local shell and real git, as the VM would. */
class LocalShell implements AgentWorkspaceSaveShellPort {
  readonly stdins: string[] = [];

  constructor(private readonly env: NodeJS.ProcessEnv = process.env) {}

  run(args: string[], stdin: string): Promise<string> {
    if (args[3] === 'sulla-workspace-save') this.stdins.push(stdin);
    return new Promise((resolve, reject) => {
      const child = spawn(args[0], args.slice(1), { stdio: ['pipe', 'pipe', 'pipe'], env: this.env });
      let out = '';
      child.stdout.on('data', chunk => { out += chunk });
      child.on('error', reject);
      child.on('close', code => code === 0 ? resolve(out) : reject(new Error(`exit ${ code }`)));
      child.stdin.on('error', () => { /* the script exited before reading stdin, as GuestCommandRunner tolerates */ });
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

  readonly staging = path.join(this.root, 'vm', 'agent-workspace-save-bundles');
  readonly records = path.join(this.root, 'userData', 'agent-workspace-save-records');

  saver(token?: string, options: { env?: NodeJS.ProcessEnv; bundling?: AgentWorkspaceSaveBundling } = {}): { saver: AgentWorkspaceSaver; shell: LocalShell } {
    const shell = new LocalShell(options.env);
    const saver = new AgentWorkspaceSaver(
      { locate: async() => ({ upperDir: this.upper, workingDir: '/workspace' }) },
      shell,
      { githubToken: async() => token },
      () => NOW,
      60_000,
      options.bundling,
    );
    return { saver, shell };
  }

  /** Bundling with a VM staging dir and a Mac record dir, both under this fixture; the "VM -> Mac" copy is a local copy. */
  bundling(maxBytes?: number, transfer: AgentWorkspaceBundleTransferPort = new LocalTransfer()): AgentWorkspaceSaveBundling {
    return { stagingRoot: this.staging, archive: new AgentWorkspaceBundleArchive(this.records, transfer, maxBytes), maxBytes };
  }

  archivedBundles(): string[] {
    const dir = path.join(this.records, HASH);
    return existsSync(dir) ? readdirSync(dir).filter(name => name.endsWith('.bundle')).map(name => path.join(dir, name)) : [];
  }

  /**
   * PATH shims for the ownership spec: `stat -c %u:%g` reports the agent's
   * uid:gid (4242:4243), and `chown` logs its arguments (and exits with
   * CHOWN_EXIT) instead of needing root.
   */
  ownershipEnv(chownExit = 0): { env: NodeJS.ProcessEnv; log: string } {
    const bin = path.join(this.root, 'shim-bin');
    const log = path.join(this.root, 'chown.log');
    mkdirSync(bin, { recursive: true });
    writeFileSync(path.join(bin, 'stat'), `#!/bin/sh\nif [ "$1" = -c ] && [ "$2" = "%u:%g" ]; then echo 4242:4243; exit 0; fi\nexec ${ execFileSync('sh', ['-c', 'command -v stat'], { encoding: 'utf8' }).trim() } "$@"\n`);
    writeFileSync(path.join(bin, 'chown'), `#!/bin/sh\necho "$*" >> "${ log }"\nexit ${ chownExit }\n`);
    chmodSync(path.join(bin, 'stat'), 0o755);
    chmodSync(path.join(bin, 'chown'), 0o755);
    return { env: { ...process.env, PATH: `${ bin }:${ process.env.PATH ?? '' }` }, log };
  }

  dispose(): void {
    rmSync(this.root, { recursive: true, force: true });
  }
}

const target = { containerId: 'c1', containerName: 'sulla-agent-job-1-0-abc', persistenceHash: HASH };

/** Stands in for `<runtime> exec -- cat` streaming the staged bundle out of the VM. */
class LocalTransfer implements AgentWorkspaceBundleTransferPort {
  async copyToHost(guestPath: string, hostPath: string): Promise<void> {
    copyFileSync(guestPath, hostPath, constants.COPYFILE_EXCL);
  }
}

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

describe('D1 ownership: git runs as root from the VM, the checkout stays the agent\'s', () => {
  let fixture: GitFixture;
  beforeEach(() => { fixture = new GitFixture() });
  afterEach(() => fixture.dispose());

  // risk: broken agent git — a kept container must not be left with root-owned .git objects/index/refs.
  it('success path: chowns .git and the files it wrote back to the original owner', async() => {
    fixture.git(fixture.checkout, 'switch', '-q', '-c', 'agent/own');
    writeFileSync(path.join(fixture.checkout, 'work.txt'), 'unsaved\n');
    const { env, log } = fixture.ownershipEnv();

    const outcome = await fixture.saver(undefined, { env }).saver.save(target);

    expect(outcome.ok).toBe(true);
    const calls = readFileSync(log, 'utf8').trim().split('\n');
    expect(calls).toContain(`-R 4242:4243 ${ fixture.checkout }/.git`);
    // The WIP commit rewrote the index and refs: every file it wrote is handed back too.
    expect(calls.some(call => call.startsWith('-h 4242:4243 ') && call.includes(`${ fixture.checkout }/.git/index`))).toBe(true);
  });

  // risk: broken agent git — the push failing (container kept) is exactly when ownership matters most.
  it('failure path: push fails and the container is kept, ownership is still given back', async() => {
    fixture.git(fixture.checkout, 'switch', '-q', '-c', 'agent/own-fail');
    fixture.git(fixture.checkout, 'remote', 'set-url', 'origin', path.join(fixture.root, 'gone.git'));
    writeFileSync(path.join(fixture.checkout, 'work.txt'), 'unsaved\n');
    const { env, log } = fixture.ownershipEnv();

    const outcome = await fixture.saver(undefined, { env }).saver.save(target);

    expect(outcome).toMatchObject({ ok: false });
    expect(readFileSync(log, 'utf8')).toContain(`-R 4242:4243 ${ fixture.checkout }/.git`);
  });

  // risk: broken agent git — if ownership cannot be restored, the save fails, so the caller removes nothing.
  it('a failed chown fails the save for that repo even after a verified push', async() => {
    fixture.git(fixture.checkout, 'switch', '-q', '-c', 'agent/own-chown');
    writeFileSync(path.join(fixture.checkout, 'work.txt'), 'unsaved\n');
    const { env } = fixture.ownershipEnv(1);

    const outcome = await fixture.saver(undefined, { env }).saver.save(target);

    expect(outcome).toMatchObject({ ok: false, reason: 'app: could not give the checkout back to its owner 4242:4243' });
  });
});

describe('D2 push impossible: the work is kept as a verified git bundle, never just a summary', () => {
  let fixture: GitFixture;
  beforeEach(() => { fixture = new GitFixture() });
  afterEach(() => fixture.dispose());

  function breakRemote(): void {
    fixture.git(fixture.checkout, 'switch', '-q', '-c', 'agent/stuck');
    fixture.git(fixture.checkout, 'remote', 'set-url', 'origin', path.join(fixture.root, 'gone.git'));
    writeFileSync(path.join(fixture.checkout, 'dirty.txt'), 'uncommitted work\n');
  }

  // risk: data loss — ABSOLUTE RULE: unpushable work is written to durable storage as a bundle holding every branch and the WIP commit.
  it('writes, verifies and archives a bundle next to the record; the bundle restores the uncommitted work', async() => {
    fixture.git(fixture.checkout, 'switch', '-q', '-c', 'agent/side');
    writeFileSync(path.join(fixture.checkout, 'side.txt'), 'side branch work\n');
    fixture.git(fixture.checkout, 'add', '.');
    fixture.commit(fixture.checkout, 'side work');
    breakRemote();

    const outcome = await fixture.saver(undefined, { bundling: fixture.bundling() }).saver.save(target, { bundleOnPushFailure: true });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.repos).toEqual([]);
    const [bundle] = outcome.bundles ?? [];
    expect(bundle).toMatchObject({ relativePath: 'app', branch: 'agent/stuck', remoteUrl: path.join(fixture.root, 'gone.git') });
    expect(bundle.pushFailure).toMatch(/^push failed/);
    expect(bundle.wipCommit).toBe(bundle.head);
    expect(fixture.archivedBundles()).toEqual([bundle.path]);
    expect(path.dirname(bundle.path)).toBe(path.join(fixture.records, HASH));
    expect(readFileSync(bundle.path).length).toBe(bundle.bytes);
    fixture.git(fixture.checkout, 'bundle', 'verify', '-q', bundle.path);
    // The bundle alone brings back the WIP commit (with the dirty file) and the other local branch.
    const restored = path.join(fixture.root, 'restored');
    fixture.git(fixture.root, 'clone', '-q', '-b', 'agent/stuck', bundle.path, restored);
    expect(readFileSync(path.join(restored, 'dirty.txt'), 'utf8')).toBe('uncommitted work\n');
    expect(fixture.git(restored, 'rev-parse', 'HEAD')).toBe(bundle.head);
    expect(fixture.git(restored, 'show', 'origin/agent/side:side.txt')).toBe('side branch work');
    // VM staging is cleaned up after the archive.
    expect(existsSync(path.join(fixture.staging, HASH))).toBe(false);
  });

  // risk: data loss — a repo with no origin at all is bundled too (stopped/failed only).
  it('bundles a repo that has no origin remote', async() => {
    fixture.git(fixture.checkout, 'remote', 'remove', 'origin');
    writeFileSync(path.join(fixture.checkout, 'dirty.txt'), 'x\n');

    const outcome = await fixture.saver(undefined, { bundling: fixture.bundling() }).saver.save(target, { bundleOnPushFailure: true });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.bundles?.[0]).toMatchObject({ relativePath: 'app', pushFailure: 'no origin remote' });
    expect(outcome.bundles?.[0].remoteUrl).toBeUndefined();
  });

  // risk: disk blow-up / data loss — a bundle over the cap is refused, so the caller keeps the container.
  it('over the size cap: no bundle is kept and the save fails', async() => {
    breakRemote();

    const outcome = await fixture.saver(undefined, { bundling: fixture.bundling(64) }).saver.save(target, { bundleOnPushFailure: true });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reason).toMatch(/bundle is over the 64-byte cap/);
    expect(fixture.archivedBundles()).toEqual([]);
  });

  // risk: data loss — a bundle that does not arrive intact on the Mac does not count as saved.
  it('a failed or corrupted copy to the Mac fails the save and leaves no bundle file', async() => {
    breakRemote();
    const corrupting: AgentWorkspaceBundleTransferPort = {
      copyToHost: async(guestPath, hostPath) => {
        copyFileSync(guestPath, hostPath);
        writeFileSync(hostPath, Buffer.concat([readFileSync(hostPath).subarray(0, 20), Buffer.alloc(readFileSync(hostPath).length - 20)]));
      },
    };

    const outcome = await fixture.saver(undefined, { bundling: fixture.bundling(undefined, corrupting) }).saver.save(target, { bundleOnPushFailure: true });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reason).toMatch(/bundle could not be archived: bundle copy sha256 does not match/);
    expect(fixture.archivedBundles()).toEqual([]);
    expect(readdirSync(path.join(fixture.records, HASH))).toEqual([]);
  });

  // risk: data loss on parked (C2) — without the bundle option a failed push is still a failed save.
  it('never bundles unless the caller asks (parked containers)', async() => {
    breakRemote();

    const outcome = await fixture.saver(undefined, { bundling: fixture.bundling() }).saver.save(target);

    expect(outcome).toMatchObject({ ok: false });
    expect(fixture.archivedBundles()).toEqual([]);
    expect(existsSync(path.join(fixture.staging, HASH))).toBe(false);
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
