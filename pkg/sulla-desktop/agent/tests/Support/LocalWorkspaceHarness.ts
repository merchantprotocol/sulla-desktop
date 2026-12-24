// SPDX-License-Identifier: GPL-2.0-or-later
// Runs the shared-workspace core's REAL shell scripts (git, flock, sha256sum) in a temp dir
// instead of in a Docker container, so tests exercise the actual lease / worktree / reset /
// package-lock behaviour. Only the outside edge is faked: `docker exec` and `sudo` are removed.
// Guest paths under SHARED_WORKSPACES_ROOT are remapped into the temp dir. Synthetic repos only.
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BranchWorktreeManager } from '@pkg/agent/services/workspaces/BranchWorktreeManager';
import { BranchWriterLeases } from '@pkg/agent/services/workspaces/BranchWriterLeases';
import { SharedPackageStore } from '@pkg/agent/services/workspaces/SharedPackageStore';
import { SHARED_WORKSPACES_ROOT, SharedWorkspaceLayout } from '@pkg/agent/services/workspaces/SharedWorkspaceLayout';
import type { SharedWorkspace } from '@pkg/agent/services/workspaces/SharedWorkspaceTypes';
import { WorkspaceResetGate } from '@pkg/agent/services/workspaces/WorkspaceConcurrency';
import { GuestWorkspaceLock } from '@pkg/agent/services/workspaces/GuestWorkspaceLock';
import { WorkspaceReset } from '@pkg/agent/services/workspaces/WorkspaceReset';

export const REPO = 'acme/widgets';

export interface RunError extends Error { exitCode?: number; stderr?: string }

export class LocalWorkspaceHarness {
  readonly tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sulla-ws-test-'));
  readonly local = path.join(this.tmp, 'shared-workspaces');
  readonly origin = path.join(this.tmp, 'origin.git');
  readonly layout = SharedWorkspaceLayout.forRepo(REPO);
  readonly workspace: SharedWorkspace = {
    repo: this.layout.repo, containerName: this.layout.containerName,
    checkoutPath: this.layout.checkoutPath, storeVolume: 'test-store',
  };
  readonly alive = new Set<string>();
  readonly installLog = path.join(this.tmp, 'install.log');
  /** Script body that stands in for the real `yarn install`; runs under the real install locks. */
  installBody = `echo "$1" >> "${ this.installLog }"`;
  readonly gate = new WorkspaceResetGate();
  readonly leases: BranchWriterLeases;
  readonly worktrees: BranchWorktreeManager;
  readonly store: SharedPackageStore;
  readonly reset: WorkspaceReset;
  readonly shell: any;
  private readonly env: NodeJS.ProcessEnv;

  constructor(storeOptions: { runWaitSeconds?: number } = {}) {
    const bin = path.join(this.tmp, 'bin');
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, 'docker'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'sudo'), '#!/bin/sh\nexec "$@"\n', { mode: 0o755 });
    const gitconfig = path.join(this.tmp, 'gitconfig');
    fs.writeFileSync(gitconfig, '[user]\n\tname = Test\n\temail = test@example.invalid\n[init]\n\tdefaultBranch = main\n[protocol "file"]\n\tallow = always\n');
    this.env = {
      PATH: `${ bin }:${ process.env.PATH }`, HOME: this.tmp, GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0', LANG: 'C',
    };
    const locks = new GuestWorkspaceLock();
    const self = this;
    this.shell = {
      deadlineSeconds: (timeoutMs = 30 * 60_000) => Math.max(1, Math.floor(timeoutMs / 1000) - 5),
      script: (_container: string, label: string, script: string, args: string[], options: any = {}) =>
        self.exec(self.withLocks(locks, options, ['sh', '-c', label === 'sulla-ws-install' ? self.installBody : script, label, ...args]), options),
      guestScript: (label: string, script: string, args: string[], options: any = {}) =>
        self.exec(self.withLocks(locks, options, ['sh', '-c', script, label, ...args]), options),
      containerRun: (_container: string, _label: string, command: string[], options: any = {}) =>
        self.exec(self.withLocks(locks, options, command), options),
    };
    const guest = { run: (args: string[], input?: string | Buffer) => this.exec(args, { input }) };
    const refresher = { refresh: async(ws: SharedWorkspace) => { await this.git(this.map(ws.checkoutPath), 'fetch', '--quiet', 'origin') } };
    const registry: any = {
      describe: () => this.workspace,
      invalidate: () => undefined,
      resolveImage: async() => 'sulla-agent:test',
      ensureDuringReset: async() => { await this.cloneMain(); return this.workspace },
    };
    this.store = new SharedPackageStore(guest, this.shell, locks, { minFreeBytes: 0, gate: this.gate, runWaitSeconds: storeOptions.runWaitSeconds ?? 1 });
    this.leases = new BranchWriterLeases(this.shell, { isJobAlive: async(jobId: string) => this.alive.has(jobId) }, 'test-instance');
    this.worktrees = new BranchWorktreeManager({ shell: this.shell, leases: this.leases, store: this.store, refresher: refresher as any, gate: this.gate, describe: registry });
    this.reset = new WorkspaceReset({ shell: this.shell, registry, worktrees: this.worktrees, leases: this.leases, gate: this.gate });
  }

  /** The guest path the product code uses -> the temp path it really runs against. */
  map(value: string): string { return value.split(SHARED_WORKSPACES_ROOT).join(this.local) }
  unmap(value: string): string { return value.split(this.local).join(SHARED_WORKSPACES_ROOT) }
  /** Product path (e.g. layout.worktreePath) as a real temp path. */
  p(guestPath: string): string { return this.map(guestPath) }

  private withLocks(locks: GuestWorkspaceLock, options: any, command: string[]): string[] {
    const list = !options.lock ? [] : Array.isArray(options.lock) ? options.lock : [options.lock];
    return list.length ? locks.wrapAll(list.map((l: any) => l.path), list[0].mode, list[0].waitSeconds, command) : command;
  }

  exec(argv: string[], options: { cwd?: string; input?: string | Buffer } = {}): Promise<string> {
    const mapped = argv.map(arg => this.map(arg));
    return new Promise((resolve, reject) => {
      const child = execFile(mapped[0], mapped.slice(1), { cwd: options.cwd ? this.map(options.cwd) : this.tmp, env: this.env, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
        if (!error) return resolve(this.unmap(stdout));
        const failure = new Error(`${ mapped.slice(0, 6).join(' ') } failed: ${ stderr || error.message }`) as RunError;
        failure.exitCode = typeof (error as any).code === 'number' ? (error as any).code : undefined;
        failure.stderr = stderr;
        reject(failure);
      });
      if (options.input !== undefined) child.stdin?.end(options.input);
    });
  }

  async git(cwd: string, ...args: string[]): Promise<string> { return (await this.exec(['git', '-C', cwd, ...args])).trim() }

  /** origin (bare) with main + the given branches (each one commit ahead of main), a main checkout, and state dirs. */
  async createWorkspace(options: { branches?: Record<string, Record<string, string>>; lockfile?: string } = {}): Promise<void> {
    const seed = path.join(this.tmp, 'seed');
    await this.exec(['git', 'init', '--quiet', '--bare', this.origin]);
    await this.exec(['git', 'clone', '--quiet', this.origin, seed]);
    fs.writeFileSync(path.join(seed, 'package.json'), '{"name":"synthetic","version":"1.0.0"}\n');
    fs.writeFileSync(path.join(seed, 'yarn.lock'), options.lockfile ?? '# lock A\n');
    fs.writeFileSync(path.join(seed, 'app.txt'), 'one\n');
    await this.git(seed, 'add', '-A');
    await this.git(seed, 'commit', '--quiet', '-m', 'init');
    await this.git(seed, 'branch', '-M', 'main');
    await this.git(seed, 'push', '--quiet', 'origin', 'main');
    await this.git(this.origin, 'symbolic-ref', 'HEAD', 'refs/heads/main');
    for (const [branch, files] of Object.entries(options.branches ?? {})) {
      await this.git(seed, 'checkout', '--quiet', '-b', branch, 'main');
      for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(seed, name), content);
      await this.git(seed, 'add', '-A');
      await this.git(seed, 'commit', '--quiet', '-m', `work on ${ branch }`);
      await this.git(seed, 'push', '--quiet', 'origin', branch);
    }
    fs.rmSync(seed, { recursive: true, force: true });
    await this.cloneMain();
  }

  async cloneMain(): Promise<void> {
    const main = this.p(this.layout.checkoutPath);
    fs.rmSync(main, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(main), { recursive: true });
    await this.exec(['git', 'clone', '--quiet', this.origin, main]);
    await this.git(main, 'checkout', '--quiet', '--detach', 'origin/main');
    fs.mkdirSync(this.p(this.layout.leasesDir), { recursive: true });
  }

  /** Hash the install marker the same way the product's shell does. */
  lockfileHash(dir: string): string {
    const hash = crypto.createHash('sha256');
    for (const name of ['package.json', 'yarn.lock', '.yarnrc.yml', 'pnpm-lock.yaml', 'package-lock.json']) {
      const file = path.join(dir, name);
      if (fs.existsSync(file)) hash.update(fs.readFileSync(file));
    }
    return hash.digest('hex');
  }

  async cleanup(): Promise<void> { fs.rmSync(this.tmp, { recursive: true, force: true }) }
}
