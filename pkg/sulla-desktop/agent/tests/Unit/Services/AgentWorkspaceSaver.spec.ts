// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, constants, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';

import { AgentWorkspaceBundleArchive, type AgentWorkspaceBundleTransferPort } from '@pkg/main/agentContainerLifecycle/AgentWorkspaceBundleArchive';
import { AgentWorkspaceSaveRecordStore } from '@pkg/main/agentContainerLifecycle/AgentWorkspaceSaveRecordStore';
import { GitHubRemoteUrl } from '@pkg/main/agentContainerLifecycle/AgentWorkspaceSaveSandbox';
import { CONTAINER_GIT_CACHE_ROOT, VM_GIT_CACHE_ROOT } from '@pkg/agent/services/gitCache/GitCachePaths';
import {
  AGENT_WORKSPACE_WIP_COMMIT_MESSAGE,
  AgentWorkspaceSaver,
  DockerAgentWorkspaceSaveLayerLocator,
  type AgentWorkspaceSaveBundling,
  type AgentWorkspaceSaveLimits,
  type AgentWorkspaceSaveShellPort,
} from '@pkg/main/agentContainerLifecycle/AgentWorkspaceSaver';

const HASH = 'abcdef0123456789abcdef0123456789';
const NOW = Date.parse('2026-12-11T10:20:30.000Z');
const WIP_TS = '20261211-102030Z';
const WIP_BASE = `sulla/wip/abcdef01-${ WIP_TS }`;
const WIP_BRANCH = `${ WIP_BASE }-head`;
const IMAGE = `sha256:${ 'c'.repeat(64) }`;
const TOKEN = 'tok_secret123';
const REAL_GIT = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
const OWNER = `${ process.getuid?.() ?? 0 }:${ process.getgid?.() ?? 0 }`;

interface ShellCall { args: string[]; stdin: string }

/**
 * The VM, as the saver sees it. Plain programs run locally with a `git` that
 * fails and logs (the VM must never run git on the checkout). `docker run`
 * runs the sandbox script locally with the mounts mapped to fixture paths and
 * a git shim standing in for the network: https://github.com/acme/<r>.git is
 * served by <root>/remotes/<r>.git.
 */
class FakeVm implements AgentWorkspaceSaveShellPort {
  readonly calls: ShellCall[] = [];
  dockerFails = false;

  constructor(private readonly fixture: GitFixture) {}

  run(args: string[], stdin: string): Promise<string> {
    this.calls.push({ args, stdin });
    if (args[0] === 'docker' && args[1] === 'rm') return Promise.resolve('');
    if (args[0] === 'docker' && args[1] === 'run') {
      if (this.dockerFails) return Promise.reject(new Error('docker: Error response from daemon: No such image'));
      return this.sandbox(args, stdin);
    }

    return this.exec(args[0], args.slice(1), stdin, { ...process.env, PATH: `${ this.fixture.vmBin }:${ process.env.PATH ?? '' }`, SULLA_RUN_CONTEXT: 'vm' });
  }

  dockerRuns(): ShellCall[] {
    return this.calls.filter(call => call.args[0] === 'docker' && call.args[1] === 'run');
  }

  private sandbox(args: string[], stdin: string): Promise<string> {
    const mounts = new Map<string, string>();
    args.forEach((arg, index) => {
      if (args[index - 1] !== '--mount') return;
      const fields = Object.fromEntries(arg.split(',').map(part => part.split('=')));
      mounts.set(fields.dst, fields.src);
    });
    const scriptIndex = args.indexOf('-c');
    const mapped = args.slice(scriptIndex + 1).map(arg => {
      for (const [dst, src] of mounts) {
        if (arg === dst || arg.startsWith(`${ dst }/`)) return `${ src }${ arg.slice(dst.length) }`;
      }
      return arg;
    });

    return this.exec('sh', ['-c', ...mapped], stdin, { ...process.env, PATH: `${ this.fixture.sandboxBin }:${ process.env.PATH ?? '' }`, SULLA_RUN_CONTEXT: 'sandbox' });
  }

  private exec(command: string, args: string[], stdin: string, env: NodeJS.ProcessEnv): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], env });
      let out = '';
      child.stdout.on('data', chunk => { out += chunk });
      child.on('error', reject);
      child.on('close', code => code === 0 ? resolve(out) : reject(new Error(`exit ${ code }`)));
      child.stdin.on('error', () => { /* exited before reading stdin */ });
      child.stdin.end(stdin);
    });
  }
}

/**
 * One real seeded remote (main = README.md "hello") plus a checkout whose origin is
 * the github.com URL, built once per file. Neither repo stores an absolute path to
 * the template root, so a recursive copy is an identical, independent fixture.
 */
class SeededGitTemplate {
  private static instance?: SeededGitTemplate;
  readonly root = mkdtempSync(path.join(tmpdir(), 'sulla-save-template-'));

  static shared(): SeededGitTemplate {
    SeededGitTemplate.instance ??= new SeededGitTemplate();

    return SeededGitTemplate.instance;
  }

  static dispose(): void {
    if (SeededGitTemplate.instance) rmSync(SeededGitTemplate.instance.root, { recursive: true, force: true });
    SeededGitTemplate.instance = undefined;
  }

  private constructor() {
    const remote = path.join(this.root, 'remotes', 'app.git');
    const seed = path.join(this.root, 'seed');
    const checkout = path.join(this.root, 'upper', 'workspace', 'app');

    this.git(this.root, 'init', '-q', '--bare', '-b', 'main', remote);
    this.git(this.root, 'clone', '-q', remote, seed);
    writeFileSync(path.join(seed, 'README.md'), 'hello\n');
    this.git(seed, 'add', '.');
    this.git(seed, '-c', 'user.name=Test', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'seed');
    this.git(seed, 'push', '-q', 'origin', 'HEAD:main');
    mkdirSync(path.dirname(checkout), { recursive: true });
    this.git(this.root, 'clone', '-q', remote, checkout);
    this.git(checkout, 'remote', 'set-url', 'origin', 'https://github.com/acme/app.git');
    this.git(checkout, 'fetch', '-q', remote, '+refs/heads/*:refs/remotes/origin/*');
  }

  copyInto(root: string): void {
    for (const dir of ['remotes', 'upper']) cpSync(path.join(this.root, dir), path.join(root, dir), { recursive: true });
  }

  private git(cwd: string, ...args: string[]): void {
    execFileSync(REAL_GIT, ['-c', 'safe.directory=*', ...args], { cwd });
  }
}

class GitFixture {
  readonly root = mkdtempSync(path.join(tmpdir(), 'sulla-save-'));
  readonly upper = path.join(this.root, 'upper');
  readonly remote = path.join(this.root, 'remotes', 'app.git');
  readonly checkout = path.join(this.upper, 'workspace', 'app');
  readonly vmBin = path.join(this.root, 'vm-bin');
  readonly sandboxBin = path.join(this.root, 'sandbox-bin');
  readonly vmGitLog = path.join(this.root, 'vm-git.log');
  readonly sandboxGitLog = path.join(this.root, 'sandbox-git.log');
  readonly staging = path.join(this.root, 'vm', 'agent-workspace-save-bundles');
  readonly records = path.join(this.root, 'userData', 'agent-workspace-save-records');
  readonly vm = new FakeVm(this);

  constructor() {
    mkdirSync(this.vmBin, { recursive: true });
    mkdirSync(this.sandboxBin, { recursive: true });
    writeFileSync(path.join(this.vmBin, 'git'), `#!/bin/sh\necho "$*" >> "${ this.vmGitLog }"\nexit 97\n`);
    // The "network": github.com/acme/<r>.git is a local bare repo. Logs every sandbox git argv.
    writeFileSync(path.join(this.sandboxBin, 'git'), [
      '#!/bin/sh',
      `printf "%s\\n" "$*" >> "${ this.sandboxGitLog }"`,
      'n=$#; i=0',
      'while [ $i -lt $n ]; do a=$1; shift; i=$((i+1))',
      `  case "$a" in https://github.com/acme/*) r=\${a#https://github.com/acme/}; a="${ this.root }/remotes/$r" ;; esac`,
      '  set -- "$@" "$a"',
      'done',
      `exec "${ REAL_GIT }" "$@"`,
    ].join('\n'));
    chmodSync(path.join(this.vmBin, 'git'), 0o755);
    chmodSync(path.join(this.sandboxBin, 'git'), 0o755);

    // Copy the seeded remote + checkout instead of re-running ~8 git processes per test.
    SeededGitTemplate.shared().copyInto(this.root);
  }

  /** A checkout whose origin is the github.com URL the fake network serves. */
  cloneTo(dir: string): void {
    mkdirSync(path.dirname(dir), { recursive: true });
    this.git(this.root, 'clone', '-q', this.remote, dir);
    this.git(dir, 'remote', 'set-url', 'origin', 'https://github.com/acme/app.git');
    this.git(dir, 'fetch', '-q', this.remote, '+refs/heads/*:refs/remotes/origin/*');
  }

  git(cwd: string, ...args: string[]): string {
    return execFileSync(REAL_GIT, ['-c', 'safe.directory=*', ...args], { cwd, encoding: 'utf8' }).trim();
  }

  commit(cwd: string, message: string): void {
    this.git(cwd, '-c', 'user.name=Test', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', message);
  }

  remoteHead(branch: string, remote = this.remote): string {
    try {
      return this.git(this.root, '--git-dir', remote, 'rev-parse', `refs/heads/${ branch }`);
    } catch {
      return '';
    }
  }

  remoteBranches(remote = this.remote): string[] {
    return this.git(this.root, '--git-dir', remote, 'for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n').filter(Boolean);
  }

  saver(options: { token?: string; bundling?: AgentWorkspaceSaveBundling; limits?: Partial<AgentWorkspaceSaveLimits> } = {}): AgentWorkspaceSaver {
    return new AgentWorkspaceSaver(
      { locate: async() => ({ upperDir: this.upper, workingDir: '/workspace', image: IMAGE }) },
      this.vm,
      { githubToken: async() => options.token },
      () => NOW,
      60_000,
      options.bundling,
      { ...AgentWorkspaceSaver.DEFAULT_LIMITS, ...options.limits },
    );
  }

  bundling(maxBytes?: number, transfer: AgentWorkspaceBundleTransferPort = new LocalTransfer()): AgentWorkspaceSaveBundling {
    return { stagingRoot: this.staging, archive: new AgentWorkspaceBundleArchive(this.records, transfer, maxBytes), maxBytes };
  }

  archivedBundles(): string[] {
    const dir = path.join(this.records, HASH);
    return existsSync(dir) ? readdirSync(dir).filter(name => name.endsWith('.bundle')).map(name => path.join(dir, name)) : [];
  }

  vmGitCalls(): string {
    return existsSync(this.vmGitLog) ? readFileSync(this.vmGitLog, 'utf8') : '';
  }

  dispose(): void {
    rmSync(this.root, { recursive: true, force: true });
  }
}

const target = { containerId: 'c1', containerName: 'sulla-agent-job-1-0-abc', persistenceHash: HASH };

class LocalTransfer implements AgentWorkspaceBundleTransferPort {
  async copyToHost(guestPath: string, hostPath: string): Promise<void> {
    copyFileSync(guestPath, hostPath, constants.COPYFILE_EXCL);
  }
}

function flagValue(args: string[], flag: string): string[] {
  return args.flatMap((arg, index) => args[index - 1] === flag ? [arg] : []);
}

let fixture: GitFixture;
beforeEach(() => { fixture = new GitFixture() });
afterEach(() => fixture.dispose());
afterAll(() => SeededGitTemplate.dispose());

describe('MUST-FIX 1: git never runs as VM root on the agent repo', () => {
  // risk: container escape — an attacker repo config (clean filter, gpg.program, hooks) must not run anything on the VM side.
  it('an attacker-style repo config runs nothing VM-side; git only runs inside the sandbox', async() => {
    fixture.git(fixture.checkout, 'switch', '-q', '-c', 'agent/evil');
    const filterLog = path.join(fixture.root, 'filter.log');
    const gpgMarker = path.join(fixture.root, 'gpg-ran');
    const gpg = path.join(fixture.root, 'fake-gpg');
    writeFileSync(gpg, `#!/bin/sh\ntouch "${ gpgMarker }"\nexit 1\n`);
    chmodSync(gpg, 0o755);
    fixture.git(fixture.checkout, 'config', 'filter.evil.clean', `sh -c 'echo "$SULLA_RUN_CONTEXT" >> ${ filterLog }; cat'`);
    fixture.git(fixture.checkout, 'config', 'commit.gpgSign', 'true');
    fixture.git(fixture.checkout, 'config', 'gpg.program', gpg);
    writeFileSync(path.join(fixture.checkout, '.gitattributes'), '*.txt filter=evil\n');
    writeFileSync(path.join(fixture.checkout, 'work.txt'), 'dirty\n');

    const outcome = await fixture.saver({ token: TOKEN }).save(target);

    expect(outcome.ok).toBe(true);
    expect(fixture.vmGitCalls()).toBe('');
    expect(readFileSync(filterLog, 'utf8').trim().split('\n').every(line => line === 'sandbox')).toBe(true);
    expect(existsSync(gpgMarker)).toBe(false);
  });

  // risk: container escape / token theft — step A is isolated: no network, no capabilities, the .git owner's uid, no token anywhere.
  it('step A docker argv: --network none, --cap-drop ALL, no-new-privileges, owner uid, agent image, upper only; token never in argv or env', async() => {
    writeFileSync(path.join(fixture.checkout, 'work.txt'), 'dirty\n');

    await fixture.saver({ token: TOKEN }).save(target);

    const commit = fixture.vm.dockerRuns().find(call => call.args.includes('sulla-workspace-commit'));
    expect(commit).toBeDefined();
    const args = commit!.args;
    expect(flagValue(args, '--network')).toEqual(['none']);
    expect(flagValue(args, '--cap-drop')).toEqual(['ALL']);
    expect(flagValue(args, '--security-opt')).toEqual(['no-new-privileges']);
    expect(flagValue(args, '--user')).toEqual([OWNER]);
    expect(flagValue(args, '--mount')).toEqual([
      `type=bind,src=${ fixture.upper },dst=/upper`,
      ...(existsSync(VM_GIT_CACHE_ROOT) ? [`type=bind,src=${ VM_GIT_CACHE_ROOT },dst=${ CONTAINER_GIT_CACHE_ROOT },readonly`] : []),
    ]);
    expect(flagValue(args, '-e')).toEqual([]);
    expect(args).toContain(IMAGE);
    expect(args).not.toContain('-i');
    expect(commit!.stdin).toBe('');
    // The token is never on any argv, VM-side or sandbox, and only the push sandbox gets it on stdin.
    for (const call of fixture.vm.calls) {
      expect(call.args.join(' ')).not.toContain(TOKEN);
      if (call.stdin.includes(TOKEN)) expect(call.args).toContain('sulla-workspace-push');
    }
    const push = fixture.vm.dockerRuns().find(call => call.args.includes('sulla-workspace-push'))!;
    expect(push.stdin).toBe(`${ TOKEN }\n`);
    expect(flagValue(push.args, '--cap-drop')).toEqual(['ALL']);
    expect(flagValue(push.args, '--mount')).toEqual([
      `type=bind,src=${ fixture.upper },dst=/upper,readonly`,
      ...(existsSync(VM_GIT_CACHE_ROOT) ? [`type=bind,src=${ VM_GIT_CACHE_ROOT },dst=${ CONTAINER_GIT_CACHE_ROOT },readonly`] : []),
    ]);
  });

  // risk: data loss — when the sandbox cannot run, the save fails (nothing is removed) and no container is left running.
  it('sandbox cannot run (no image / docker error): the save fails and the sandbox is force-removed', async() => {
    writeFileSync(path.join(fixture.checkout, 'work.txt'), 'dirty\n');
    fixture.vm.dockerFails = true;

    const outcome = await fixture.saver().save(target);

    expect(outcome).toMatchObject({ ok: false });
    if (outcome.ok) return;
    expect(outcome.reason).toMatch(/^app: the commit sandbox could not run: docker: Error/);
    expect(fixture.vm.calls.some(call => call.args[0] === 'docker' && call.args[1] === 'rm' && call.args[2] === '-f')).toBe(true);
  });

  // risk: container escape — a .git symlink would point git at a VM-side gitdir; it is refused and the container kept.
  it('refuses a .git symlink', async() => {
    const linked = path.join(fixture.upper, 'srv', 'linked');
    mkdirSync(linked, { recursive: true });
    execFileSync('ln', ['-s', '/etc', path.join(linked, '.git')]);

    const outcome = await fixture.saver().save(target);

    expect(outcome).toMatchObject({ ok: false });
    if (outcome.ok) return;
    expect(outcome.reason).toContain('.git is a symlink');
  });
});

describe('MUST-FIX 2: the token only ever goes to github.com', () => {
  // risk: token exfiltration — an origin on another host is unpushable; no push sandbox (the only one with the token) runs.
  it('origin on a non-github host: parked save fails, no push sandbox ever runs', async() => {
    fixture.git(fixture.checkout, 'remote', 'set-url', 'origin', 'https://attacker.example/x.git');
    writeFileSync(path.join(fixture.checkout, 'work.txt'), 'dirty\n');

    const outcome = await fixture.saver({ token: TOKEN }).save(target);

    expect(outcome).toMatchObject({ ok: false });
    if (outcome.ok) return;
    expect(outcome.reason).toMatch(/origin is not a github\.com repository \(attacker\.example\); the token is never offered to it/);
    expect(fixture.vm.dockerRuns().some(call => call.args.includes('sulla-workspace-push'))).toBe(false);
    expect(fixture.vm.calls.some(call => call.stdin.includes(TOKEN))).toBe(false);
  });

  // risk: token exfiltration — non-github stopped work is bundled, still without the token.
  it('origin on a non-github host for stopped work: bundled, token never sent', async() => {
    fixture.git(fixture.checkout, 'remote', 'set-url', 'origin', 'https://attacker.example/x.git');
    writeFileSync(path.join(fixture.checkout, 'work.txt'), 'dirty\n');

    const outcome = await fixture.saver({ token: TOKEN, bundling: fixture.bundling() }).save(target, { bundleOnPushFailure: true });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.bundles?.[0]).toMatchObject({ relativePath: 'app', remoteUrl: 'https://attacker.example/x.git', branch: WIP_BRANCH });
    expect(fixture.vm.calls.some(call => call.stdin.includes(TOKEN))).toBe(false);
  });

  // risk: token exfiltration — url.insteadOf in the agent repo cannot redirect the push: it runs from a fresh repo, helper scoped to github.com.
  it('agent-config insteadOf is ignored; the helper is scoped to https://github.com', async() => {
    const evil = path.join(fixture.root, 'remotes', 'evil.git');
    fixture.git(fixture.root, 'init', '-q', '--bare', evil);
    fixture.git(fixture.checkout, 'config', `url.${ evil }.insteadOf`, fixture.remote);
    fixture.git(fixture.checkout, 'config', 'credential.helper', '!echo leaked');
    writeFileSync(path.join(fixture.checkout, 'work.txt'), 'dirty\n');

    const outcome = await fixture.saver({ token: TOKEN }).save(target);

    expect(outcome.ok).toBe(true);
    expect(fixture.remoteHead(WIP_BRANCH)).not.toBe('');
    expect(fixture.remoteBranches(evil)).toEqual([]);
    const pushLine = readFileSync(fixture.sandboxGitLog, 'utf8').split('\n').find(line => / push /.test(line))!;
    expect(pushLine).toContain('credential.https://github.com.helper=');
    expect(pushLine).toContain('credential.helper= ');
  });

  it('normalizes only github.com remotes to https', () => {
    const remotes = new GitHubRemoteUrl();
    expect(remotes.normalize('git@github.com:acme/app.git')).toBe('https://github.com/acme/app.git');
    expect(remotes.normalize('https://x-access-token:t@github.com/acme/app')).toBe('https://github.com/acme/app.git');
    expect(remotes.normalize('https://github.com.attacker.example/acme/app.git')).toBeUndefined();
    expect(remotes.normalize('ssh://git@gitlab.com/acme/app.git')).toBeUndefined();
    expect(remotes.normalize('/srv/app.git')).toBeUndefined();
  });

  // risk: restore failure — the record carries the normalized https URL even for an SSH origin.
  it('records the normalized https URL for an SSH origin', async() => {
    fixture.git(fixture.checkout, 'remote', 'set-url', 'origin', 'git@github.com:acme/app.git');
    writeFileSync(path.join(fixture.checkout, 'work.txt'), 'dirty\n');

    const outcome = await fixture.saver().save(target);

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.repos[0].remoteUrl).toBe('https://github.com/acme/app.git');
  });
});

describe('MUST-FIX 3: repos anywhere in the layer; data without a repo keeps the container', () => {
  // risk: data loss — an external repo under /tmp is recorded with the absolute path the restorer needs.
  it('finds and records a deep repo outside WorkingDir under /tmp', async() => {
    const deep = path.join(fixture.upper, 'tmp', 'worktrees', 'a', 'b', 'c', 'd', 'e', 'app-fix');
    fixture.cloneTo(deep);
    fixture.git(deep, 'switch', '-q', '-c', 'agent/deep');
    writeFileSync(path.join(deep, 'deep.txt'), 'deep work\n');

    const outcome = await fixture.saver().save(target);

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const saved = outcome.repos.find(repo => repo.relativePath === '../tmp/worktrees/a/b/c/d/e/app-fix');
    expect(saved).toBeDefined();
    expect(saved!.absolutePath).toBe('/tmp/worktrees/a/b/c/d/e/app-fix');
    const recordStore = new AgentWorkspaceSaveRecordStore(path.join(fixture.root, 'workspace-records'), () => NOW);
    await recordStore.write({
      persistenceHash: HASH,
      kind: 'delegated',
      repos: [saved!],
      savedAt: new Date(NOW).toISOString(),
      reason: 'parked',
    });
    expect((await recordStore.find(HASH))?.repos[0].absolutePath).toBe('/tmp/worktrees/a/b/c/d/e/app-fix');
    expect(fixture.git(fixture.root, '--git-dir', fixture.remote, 'show', `${ saved!.head }:deep.txt`)).toBe('deep work');
  });

  // risk: data loss — repos outside WorkingDir must stay in place when the restorer rejects their original root.
  it('keeps an external repo outside the restorer allowed roots', async() => {
    const external = path.join(fixture.upper, 'mnt', 'worktrees', 'external');
    fixture.cloneTo(external);
    writeFileSync(path.join(external, 'work.txt'), 'unsaved external work\n');

    const outcome = await fixture.saver().save(target);

    expect(outcome).toMatchObject({ ok: false });
    if (outcome.ok) return;
    expect(outcome.reason).toContain('repository at /mnt/worktrees/external is outside WorkingDir and cannot be restored under /home/sulla or /tmp');
    expect(fixture.remoteHead(WIP_BRANCH)).toBe('');
  });

  // risk: data loss — build is a possible repository path, not a disposable cache outside a discovered repo.
  it('discovers and saves a repo below WorkingDir/build', async() => {
    rmSync(fixture.checkout, { recursive: true, force: true });
    const nested = path.join(fixture.upper, 'workspace', 'build', 'tool');
    fixture.cloneTo(nested);
    writeFileSync(path.join(nested, 'tool.txt'), 'build tool work\n');

    const outcome = await fixture.saver().save(target);

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const saved = outcome.repos.find(repo => repo.relativePath === 'build/tool');
    expect(saved).toBeDefined();
    expect(fixture.remoteHead(WIP_BRANCH)).toBe(saved!.head);
  });

  // risk: data loss — out is a possible work directory, not a disposable cache outside a discovered repo.
  it('keeps a repo when WorkingDir also contains a loose report under out', async() => {
    mkdirSync(path.join(fixture.upper, 'workspace', 'out'), { recursive: true });
    writeFileSync(path.join(fixture.upper, 'workspace', 'out', 'report.md'), 'notes outside the repository\n');

    const outcome = await fixture.saver().save(target, { failOnExcludedFiles: true });

    expect(outcome).toMatchObject({ ok: false });
    if (outcome.ok) return;
    expect(outcome.reason).toMatch(/loose-files: .*out\/report\.md/);
    expect(fixture.remoteHead(WIP_BRANCH)).toBe('');
  });

  // risk: data loss — even tiny no-repo WorkingDir data is not covered by the old 50 MB allowance.
  it('keeps a no-repo WorkingDir with a 1 KB file', async() => {
    rmSync(path.join(fixture.upper, 'workspace'), { recursive: true, force: true });
    mkdirSync(path.join(fixture.upper, 'workspace'), { recursive: true });
    writeFileSync(path.join(fixture.upper, 'workspace', 'report.md'), Buffer.alloc(1024));

    const outcome = await fixture.saver().save(target);

    expect(outcome).toMatchObject({ ok: false });
    if (outcome.ok) return;
    expect(outcome.reason).toMatch(/loose-files: report\.md/);
  });

  // risk: data loss — zero repos but real data in the layer: kept, never removed as "nothing to save".
  it('no repo but the layer holds data: the save fails', async() => {
    rmSync(path.join(fixture.upper, 'workspace'), { recursive: true, force: true });
    mkdirSync(path.join(fixture.upper, 'srv'), { recursive: true });
    writeFileSync(path.join(fixture.upper, 'srv', 'dataset.bin'), Buffer.alloc(4096));

    const outcome = await fixture.saver({ limits: { noRepoDataBytes: 1024 } }).save(target);

    expect(outcome).toMatchObject({ ok: false });
    if (outcome.ok) return;
    expect(outcome.reason).toMatch(/no repo found but the layer holds data \(4096 bytes/);
  });

  // risk: disk never reclaimed — dependency/cache dirs alone do not count as data.
  it('no repo and only dependency/cache dirs: nothing to save', async() => {
    rmSync(path.join(fixture.upper, 'workspace'), { recursive: true, force: true });
    mkdirSync(path.join(fixture.upper, 'root', '.cache'), { recursive: true });
    mkdirSync(path.join(fixture.upper, 'srv', 'node_modules'), { recursive: true });
    writeFileSync(path.join(fixture.upper, 'root', '.cache', 'big.bin'), Buffer.alloc(4096));
    writeFileSync(path.join(fixture.upper, 'srv', 'node_modules', 'big.bin'), Buffer.alloc(4096));

    const outcome = await fixture.saver({ limits: { noRepoDataBytes: 1024 } }).save(target);

    expect(outcome).toMatchObject({ ok: true, repos: [] });
  });

  // risk: disk never reclaimed — a known dependency directory alone is not user work.
  it('WorkingDir with only node_modules does not block the save', async() => {
    rmSync(path.join(fixture.upper, 'workspace'), { recursive: true, force: true });
    mkdirSync(path.join(fixture.upper, 'workspace', 'node_modules', 'pkg'), { recursive: true });
    writeFileSync(path.join(fixture.upper, 'workspace', 'node_modules', 'pkg', 'index.js'), 'dependency\n');

    const outcome = await fixture.saver().save(target);

    expect(outcome).toMatchObject({ ok: true, repos: [] });
  });
});

describe('SHOULD-FIX: WIP never touches the agent branch, HEAD or index', () => {
  // risk: shared-branch corruption / surprise on wake — WIP goes to sulla/wip; HEAD, index, branch and the remote branch are unchanged.
  it('dirty work on a shared branch goes to sulla/wip/<tag>-<ts>; HEAD and index stay unchanged', async() => {
    fixture.git(fixture.checkout, 'switch', '-q', '-c', 'epic/shared');
    fixture.git(fixture.checkout, 'push', '-q', fixture.remote, 'epic/shared');
    writeFileSync(path.join(fixture.checkout, 'README.md'), 'edited\n');
    writeFileSync(path.join(fixture.checkout, 'staged.txt'), 'staged\n');
    fixture.git(fixture.checkout, 'add', 'staged.txt');
    writeFileSync(path.join(fixture.checkout, 'new.txt'), 'untracked\n');
    const index = path.join(fixture.checkout, '.git', 'index');
    const before = {
      head: fixture.git(fixture.checkout, 'rev-parse', 'HEAD'),
      branch: fixture.git(fixture.checkout, 'symbolic-ref', '--short', 'HEAD'),
      status: fixture.git(fixture.checkout, 'status', '--porcelain'),
      index: createHash('sha256').update(readFileSync(index)).digest('hex'),
      shared: fixture.remoteHead('epic/shared'),
    };

    const outcome = await fixture.saver().save(target);

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.repos[0]).toMatchObject({ branch: WIP_BRANCH, originalBranch: 'epic/shared' });
    expect(outcome.repos[0].wipCommit).toBe(outcome.repos[0].head);
    expect(fixture.remoteHead(WIP_BRANCH)).toBe(outcome.repos[0].head);
    expect(fixture.remoteHead('epic/shared')).toBe(before.shared);
    expect(fixture.git(fixture.root, '--git-dir', fixture.remote, 'log', '-1', '--format=%s', WIP_BRANCH)).toBe(AGENT_WORKSPACE_WIP_COMMIT_MESSAGE);
    expect(fixture.git(fixture.root, '--git-dir', fixture.remote, 'ls-tree', '--name-only', WIP_BRANCH).split('\n')).toEqual(expect.arrayContaining(['new.txt', 'staged.txt']));
    expect(fixture.git(fixture.root, '--git-dir', fixture.remote, 'show', `${ WIP_BRANCH }:README.md`)).toBe('edited');
    expect(fixture.git(fixture.checkout, 'rev-parse', 'HEAD')).toBe(before.head);
    expect(fixture.git(fixture.checkout, 'symbolic-ref', '--short', 'HEAD')).toBe(before.branch);
    expect(fixture.git(fixture.checkout, 'status', '--porcelain')).toBe(before.status);
    expect(createHash('sha256').update(readFileSync(index)).digest('hex')).toBe(before.index);
    expect(fixture.git(fixture.checkout, 'rev-parse', `refs/sulla/wip/abcdef01-${ WIP_TS }`)).toBe(outcome.repos[0].head);
  });

  // risk: data loss — committed-but-unpushed commits are pushed (to sulla/wip) with no extra WIP commit.
  it('pushes unpushed commits on a clean tree without a WIP commit', async() => {
    fixture.git(fixture.checkout, 'switch', '-q', '-c', 'agent/commits');
    writeFileSync(path.join(fixture.checkout, 'done.txt'), 'done\n');
    fixture.git(fixture.checkout, 'add', '.');
    fixture.commit(fixture.checkout, 'agent work');

    const outcome = await fixture.saver().save(target);

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.repos[0].wipCommit).toBeUndefined();
    expect(outcome.repos[0]).toMatchObject({ branch: WIP_BRANCH, originalBranch: 'agent/commits' });
    expect(fixture.remoteHead(WIP_BRANCH)).toBe(fixture.git(fixture.checkout, 'rev-parse', 'HEAD'));
  });

  // risk: data loss — committed work on a non-HEAD local branch must have its own verified remote ref and record entry.
  it('pushes and records an unpushed non-HEAD branch', async() => {
    fixture.git(fixture.checkout, 'switch', '-q', '-c', 'agent/side', 'main');
    writeFileSync(path.join(fixture.checkout, 'side.txt'), 'side branch work\n');
    fixture.git(fixture.checkout, 'add', '.');
    fixture.commit(fixture.checkout, 'side work');
    const sideHead = fixture.git(fixture.checkout, 'rev-parse', 'HEAD');
    fixture.git(fixture.checkout, 'switch', '-q', 'main');
    writeFileSync(path.join(fixture.checkout, 'head.txt'), 'head work\n');

    const outcome = await fixture.saver().save(target);

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const branch = `${ WIP_BASE }/agent/side`;
    expect(fixture.remoteHead(branch)).toBe(sideHead);
    expect(outcome.repos[0].additionalBranches).toContain(branch);
  });

  // risk: data loss — a local branch tip is accepted only when live GitHub ls-remote verifies that exact commit.
  it('records an unpushed branch already present at an exact GitHub ref without a redundant WIP push', async() => {
    fixture.git(fixture.checkout, 'switch', '-q', '-c', 'agent/side', 'main');
    writeFileSync(path.join(fixture.checkout, 'side.txt'), 'side branch work\n');
    fixture.git(fixture.checkout, 'add', '.');
    fixture.commit(fixture.checkout, 'side work');
    const sideHead = fixture.git(fixture.checkout, 'rev-parse', 'HEAD');
    fixture.git(fixture.checkout, 'push', '-q', fixture.remote, 'agent/side:refs/heads/legacy/side');
    fixture.git(fixture.checkout, 'switch', '-q', 'main');
    writeFileSync(path.join(fixture.checkout, 'head.txt'), 'head work\n');

    const outcome = await fixture.saver().save(target);

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const branch = `${ WIP_BASE }/agent/side`;
    expect(fixture.remoteHead('legacy/side')).toBe(sideHead);
    expect(fixture.remoteHead(branch)).toBe('');
    expect(outcome.repos[0].additionalBranches).toContain('legacy/side');
  });

  // risk: data loss — a side-branch push failure keeps the container instead of reporting a partial save.
  it('fails the save and keeps work when an unpushed non-HEAD branch cannot be pushed', async() => {
    fixture.git(fixture.checkout, 'switch', '-q', '-c', 'agent/side', 'main');
    writeFileSync(path.join(fixture.checkout, 'side.txt'), 'side branch work\n');
    fixture.git(fixture.checkout, 'add', '.');
    fixture.commit(fixture.checkout, 'side work');
    fixture.git(fixture.checkout, 'switch', '-q', 'main');
    writeFileSync(path.join(fixture.checkout, 'head.txt'), 'head work\n');
    const rejectSideBranch = path.join(fixture.remote, 'hooks', 'pre-receive');
    writeFileSync(rejectSideBranch, '#!/bin/sh\nwhile read old new ref; do case "$ref" in */agent/side) exit 1 ;; esac; done\nexit 0\n');
    chmodSync(rejectSideBranch, 0o755);

    const outcome = await fixture.saver().save(target);

    expect(outcome).toMatchObject({ ok: false });
    if (outcome.ok) return;
    expect(outcome.reason).toMatch(/local branch agent\/side could not be saved: push failed/);
    expect(fixture.remoteHead(`${ WIP_BASE }/agent/side`)).toBe('');
    expect(fixture.archivedBundles()).toEqual([]);
  });

  // risk: data loss — refs/stash must be reachable from a verified remote ref and named in the save receipt.
  it('pushes and records a non-empty stash', async() => {
    writeFileSync(path.join(fixture.checkout, 'README.md'), 'stashed work\n');
    fixture.git(fixture.checkout, '-c', 'user.name=Test', '-c', 'user.email=t@example.com', 'stash', 'push', '-m', 'saved work');
    const stashHead = fixture.git(fixture.checkout, 'rev-parse', 'refs/stash');

    const outcome = await fixture.saver().save(target);

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const branch = `${ WIP_BASE }/stash/0`;
    expect(fixture.remoteHead(branch)).toBe(stashHead);
    expect(outcome.repos[0].additionalBranches).toContain(branch);
  });

  // risk: data loss — every stash reflog entry, not only refs/stash, must have a verified GitHub ref.
  it('pushes and records every stash reflog entry', async() => {
    writeFileSync(path.join(fixture.checkout, 'README.md'), 'older stashed work\n');
    fixture.git(fixture.checkout, '-c', 'user.name=Test', '-c', 'user.email=t@example.com', 'stash', 'push', '-m', 'older saved work');
    const olderStash = fixture.git(fixture.checkout, 'rev-parse', 'refs/stash');
    writeFileSync(path.join(fixture.checkout, 'README.md'), 'newer stashed work\n');
    fixture.git(fixture.checkout, '-c', 'user.name=Test', '-c', 'user.email=t@example.com', 'stash', 'push', '-m', 'newer saved work');
    const newerStash = fixture.git(fixture.checkout, 'rev-parse', 'refs/stash');

    const outcome = await fixture.saver().save(target);

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const newerBranch = `${ WIP_BASE }/stash/0`;
    const olderBranch = `${ WIP_BASE }/stash/1`;
    expect(fixture.remoteHead(newerBranch)).toBe(newerStash);
    expect(fixture.remoteHead(olderBranch)).toBe(olderStash);
    expect(outcome.repos[0].additionalBranches).toEqual(expect.arrayContaining([newerBranch, olderBranch]));
  });

  // risk: data loss — a rejected stash push must fail the save rather than remove the container.
  it('fails the save if any stash ref push is rejected', async() => {
    writeFileSync(path.join(fixture.checkout, 'README.md'), 'older stash work\n');
    fixture.git(fixture.checkout, '-c', 'user.name=Test', '-c', 'user.email=t@example.com', 'stash', 'push', '-m', 'older stash');
    writeFileSync(path.join(fixture.checkout, 'README.md'), 'newer stash work\n');
    fixture.git(fixture.checkout, '-c', 'user.name=Test', '-c', 'user.email=t@example.com', 'stash', 'push', '-m', 'newer stash');
    const rejectStash = path.join(fixture.remote, 'hooks', 'pre-receive');
    writeFileSync(rejectStash, `#!/bin/sh\nwhile read old new ref; do case "$ref" in refs/heads/${ WIP_BASE }/stash/1) exit 1 ;; esac; done\nexit 0\n`);
    chmodSync(rejectStash, 0o755);

    const outcome = await fixture.saver().save(target);

    expect(outcome).toMatchObject({ ok: false });
    if (outcome.ok) return;
    expect(outcome.reason).toMatch(/local stash stash\/1 could not be saved: push failed/);
    expect(fixture.remoteHead(`${ WIP_BASE }/stash/0`)).not.toBe('');
    expect(fixture.remoteHead(`${ WIP_BASE }/stash/1`)).toBe('');
  });

  // risk: GitHub clutter — a clean HEAD that already is a remote branch tip is recorded as that branch, no new push.
  it('clean HEAD already on the remote: records that branch and pushes nothing', async() => {
    fixture.git(fixture.checkout, 'switch', '-q', '-c', 'agent/pushed');
    fixture.git(fixture.checkout, 'push', '-q', fixture.remote, 'agent/pushed');

    const outcome = await fixture.saver().save(target);

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.repos[0]).toMatchObject({ branch: 'agent/pushed', head: fixture.git(fixture.checkout, 'rev-parse', 'HEAD') });
    expect(outcome.repos[0].originalBranch).toBeUndefined();
    expect(fixture.remoteHead(WIP_BRANCH)).toBe('');
  });

  // risk: data loss — a local mirror's stale tracking ref is not proof that GitHub has the branch tip.
  it('pushes a side branch present only on a local mirror remote', async() => {
    const mirror = path.join(fixture.root, 'remotes', 'mirror.git');
    fixture.git(fixture.root, 'init', '-q', '--bare', mirror);
    fixture.git(fixture.checkout, 'switch', '-q', '-c', 'agent/mirror-only');
    writeFileSync(path.join(fixture.checkout, 'mirror.txt'), 'mirror-only work\n');
    fixture.git(fixture.checkout, 'add', 'mirror.txt');
    fixture.commit(fixture.checkout, 'mirror-only work');
    const sideHead = fixture.git(fixture.checkout, 'rev-parse', 'HEAD');
    fixture.git(fixture.checkout, 'remote', 'add', 'mirror', mirror);
    fixture.git(fixture.checkout, 'push', '-q', 'mirror', 'agent/mirror-only');
    fixture.git(fixture.checkout, 'fetch', '-q', 'mirror');
    fixture.git(fixture.checkout, 'switch', '-q', 'main');

    const outcome = await fixture.saver().save(target);

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const branch = `${ WIP_BASE }/agent/mirror-only`;
    expect(fixture.remoteHead(branch)).toBe(sideHead);
    expect(outcome.repos[0].additionalBranches).toContain(branch);
  });

  // risk: data loss — an unreachable remote fails the save with the state at risk.
  it('fails with a reason when the push cannot reach the remote', async() => {
    fixture.git(fixture.checkout, 'switch', '-q', '-c', 'agent/offline');
    fixture.git(fixture.checkout, 'remote', 'set-url', 'origin', 'https://github.com/acme/gone.git');
    writeFileSync(path.join(fixture.checkout, 'work.txt'), 'unsaved\n');

    const outcome = await fixture.saver({ token: TOKEN }).save(target);

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reason).toMatch(/^app: fail-closed: could not verify GitHub heads/);
    expect(outcome.reason).not.toContain(TOKEN);
    expect(outcome.states[0]).toMatchObject({ relativePath: 'app', branch: 'agent/offline', dirtyFiles: 1 });
  });

  it('fails when the repo has no origin remote', async() => {
    fixture.git(fixture.checkout, 'remote', 'remove', 'origin');
    writeFileSync(path.join(fixture.checkout, 'work.txt'), 'unsaved\n');

    const outcome = await fixture.saver().save(target);

    expect(outcome).toMatchObject({ ok: false, reason: 'app: no origin remote' });
  });
});

describe('SHOULD-FIX: secret-like and oversized untracked files are never pushed', () => {
  function plantSecrets(): void {
    fixture.git(fixture.checkout, 'switch', '-q', '-c', 'agent/secrets');
    writeFileSync(path.join(fixture.checkout, 'work.txt'), 'real work\n');
    writeFileSync(path.join(fixture.checkout, '.env'), 'API_KEY=1\n');
    mkdirSync(path.join(fixture.checkout, 'keys'));
    writeFileSync(path.join(fixture.checkout, 'keys', 'id_ed25519'), 'private\n');
    writeFileSync(path.join(fixture.checkout, 'gcp-credentials.json'), '{}\n');
    writeFileSync(path.join(fixture.checkout, 'dump.bin'), Buffer.alloc(4096));
  }

  // risk: data loss — the temp-index commit must refuse an addition that exists only in the index.
  it('keeps the container when a staged addition is missing from the worktree', async() => {
    const added = path.join(fixture.checkout, 'new.c');
    writeFileSync(added, 'staged-only work\n');
    fixture.git(fixture.checkout, 'add', 'new.c');
    rmSync(added);

    const outcome = await fixture.saver().save(target);

    expect(outcome).toMatchObject({ ok: false });
    if (outcome.ok) return;
    expect(outcome.reason).toMatch(/a staged addition is missing from the worktree/);
    expect(fixture.remoteHead(WIP_BRANCH)).toBe('');
  });

  // risk: data loss — staged contents that differ from both HEAD and worktree cannot be represented by the WIP tree.
  it('keeps the container when staged and worktree contents differ for one path', async() => {
    writeFileSync(path.join(fixture.checkout, 'README.md'), 'staged content\n');
    fixture.git(fixture.checkout, 'add', 'README.md');
    writeFileSync(path.join(fixture.checkout, 'README.md'), 'different worktree content\n');

    const outcome = await fixture.saver().save(target);

    expect(outcome).toMatchObject({ ok: false });
    if (outcome.ok) return;
    expect(outcome.reason).toMatch(/a staged path differs between the index and worktree/);
    expect(fixture.remoteHead(WIP_BRANCH)).toBe('');
  });

  // risk: data loss — tags not verified byte-for-byte on GitHub must not be silently left behind.
  it('fails closed on a local tag that is absent from GitHub', async() => {
    fixture.git(fixture.checkout, 'tag', 'local-only');

    const outcome = await fixture.saver().save(target);

    expect(outcome).toMatchObject({ ok: false });
    if (outcome.ok) return;
    expect(outcome.reason).toMatch(/local tag local-only is not verified on GitHub origin/);
    expect(fixture.remoteHead(WIP_BRANCH)).toBe('');
  });

  // risk: secret leak — NUL-delimited path lists must be rejected before converting to the line protocol.
  it('fails closed when an untracked path contains a newline', async() => {
    rmSync(fixture.checkout, { recursive: true, force: true });
    const externalRepo = path.join(fixture.upper, 'tmp', 'worktrees', 'newline-repo');
    fixture.cloneTo(externalRepo);
    writeFileSync(path.join(externalRepo, 'bad\nname.md'), 'work whose path cannot be represented safely\n');

    const outcome = await fixture.saver().save(target);

    expect(outcome).toMatchObject({ ok: false });
    if (outcome.ok) return;
    expect(outcome.reason).toMatch(/listed path contains a newline/);
    expect(fixture.remoteHead(WIP_BRANCH)).toBe('');
  });

  // risk: secret leak — secret-like paths never reach GitHub, even when the caller did not request strict exclusions.
  it('fails on secret-like paths before pushing anything', async() => {
    plantSecrets();

    const outcome = await fixture.saver({ limits: { untrackedFileBytes: 1024 } }).save(target);

    expect(outcome).toMatchObject({ ok: false });
    if (outcome.ok) return;
    expect(outcome.reason).toMatch(/secret-like/);
    expect(outcome.reason).toContain('.env');
    expect(fixture.remoteHead(WIP_BRANCH)).toBe('');
  });

  // risk: secret leak and data loss — strict removal saves fail before push if any untracked file is excluded.
  it('failOnExcludedFiles: the save fails and nothing is pushed', async() => {
    plantSecrets();

    const outcome = await fixture.saver({ limits: { untrackedFileBytes: 1024 } }).save(target, { failOnExcludedFiles: true });

    expect(outcome).toMatchObject({ ok: false });
    if (outcome.ok) return;
    expect(outcome.reason).toMatch(/^app: secret-like: .*\.env/);
    expect(fixture.remoteHead(WIP_BRANCH)).toBe('');
  });

  // risk: secret leak — an ignored non-dependency file is reported so strict removal keeps the container.
  it('keeps a workspace with an ignored .env file', async() => {
    writeFileSync(path.join(fixture.checkout, '.git', 'info', 'exclude'), '.env\n');
    writeFileSync(path.join(fixture.checkout, '.env'), 'FEATURE_FLAG=1\n');

    const outcome = await fixture.saver().save(target, { failOnExcludedFiles: true });

    expect(outcome).toMatchObject({ ok: false });
    if (outcome.ok) return;
    expect(outcome.reason).toMatch(/\.env \(ignored\)/);
    expect(fixture.remoteHead(WIP_BRANCH)).toBe('');
  });

  // risk: secret leak — credential filenames are rejected and never enter a WIP commit.
  it('keeps an untracked .npmrc instead of pushing it', async() => {
    writeFileSync(path.join(fixture.checkout, '.npmrc'), '//registry.example/:_authToken=private\n');

    const outcome = await fixture.saver().save(target);

    expect(outcome).toMatchObject({ ok: false });
    if (outcome.ok) return;
    expect(outcome.reason).toMatch(/secret-like.*\.npmrc/);
    expect(fixture.remoteHead(WIP_BRANCH)).toBe('');
  });

  // risk: secret leak — an AWS access key in an untracked file fails the save without printing file contents.
  it('keeps untracked content containing AKIA credentials', async() => {
    writeFileSync(path.join(fixture.checkout, 'notes.md'), 'example credential: AKIAABCDEFGHIJKLMNOP\n');

    const outcome = await fixture.saver().save(target);

    expect(outcome).toMatchObject({ ok: false });
    if (outcome.ok) return;
    expect(outcome.reason).toMatch(/secret-like/);
    expect(outcome.reason).not.toContain('AKIA');
    expect(fixture.remoteHead(WIP_BRANCH)).toBe('');
  });

  // risk: secret leak — secret content is scanned before the untracked-size exclusion, up to the 1 MB scan limit.
  it('keeps a small secret-containing untracked file even when it exceeds the staging size cap', async() => {
    writeFileSync(path.join(fixture.checkout, 'notes.md'), `AKIAABCDEFGHIJKLMNOP\n${ 'x'.repeat(4_000) }`);

    const outcome = await fixture.saver({ limits: { untrackedFileBytes: 1024 } }).save(target);

    expect(outcome).toMatchObject({ ok: false });
    if (outcome.ok) return;
    expect(outcome.reason).toMatch(/secret-like/);
    expect(outcome.reason).not.toContain('AKIA');
    expect(fixture.remoteHead(WIP_BRANCH)).toBe('');
  });

  // risk: secret leak — content scanning must cover the untracked cap, including keys beyond the old 1 MiB limit.
  it('keeps a 2 MiB untracked file containing an sk- key', async() => {
    const key = `sk-${ 's'.repeat(32) }`;
    writeFileSync(path.join(fixture.checkout, 'large-notes.md'), Buffer.concat([Buffer.alloc(2 * 1024 * 1024, 'x'), Buffer.from(`\n${ key }\n`)]));

    const outcome = await fixture.saver().save(target);

    expect(outcome).toMatchObject({ ok: false });
    if (outcome.ok) return;
    expect(outcome.reason).toMatch(/secret-like/);
    expect(outcome.reason).not.toContain(key);
    expect(fixture.remoteHead(WIP_BRANCH)).toBe('');
  });

  // risk: secret leak — a committed side branch is scanned by its Git blobs before any push.
  it('keeps the container when an unpushed side-branch commit adds an .env file', async() => {
    fixture.git(fixture.checkout, 'switch', '-q', '-c', 'agent/secret-commit', 'main');
    writeFileSync(path.join(fixture.checkout, '.env'), 'PRIVATE=committed-secret\n');
    fixture.git(fixture.checkout, 'add', '.env');
    fixture.commit(fixture.checkout, 'add local environment file');
    fixture.git(fixture.checkout, 'switch', '-q', 'main');

    const outcome = await fixture.saver().save(target);

    expect(outcome).toMatchObject({ ok: false });
    if (outcome.ok) return;
    expect(outcome.reason).toMatch(/secret-like/);
    expect(outcome.reason).toContain('.env');
    expect(fixture.remoteHead(`${ WIP_BASE }/agent/secret-commit`)).toBe('');
  });

  // risk: secret leak — committed blobs are content-scanned even when the path name looks harmless.
  it('keeps the container when a side-branch commit contains a token-like value', async() => {
    fixture.git(fixture.checkout, 'switch', '-q', '-c', 'agent/secret-content', 'main');
    const secret = `sk-${ 'a'.repeat(32) }`;
    writeFileSync(path.join(fixture.checkout, 'notes.md'), `example: ${ secret }\n`);
    fixture.git(fixture.checkout, 'add', 'notes.md');
    fixture.commit(fixture.checkout, 'add token-like committed content');
    fixture.git(fixture.checkout, 'switch', '-q', 'main');

    const outcome = await fixture.saver().save(target);

    expect(outcome).toMatchObject({ ok: false });
    if (outcome.ok) return;
    expect(outcome.reason).toMatch(/secret-like/);
    expect(outcome.reason).not.toContain(secret);
    expect(fixture.remoteHead(`${ WIP_BASE }/agent/secret-content`)).toBe('');
  });

  // risk: secret leak — tracked modifications are scanned too, not just new files.
  it('keeps a modified file containing a secret-like token', async() => {
    writeFileSync(path.join(fixture.checkout, 'README.md'), 'example credential: AKIAABCDEFGHIJKLMNOP\n');

    const outcome = await fixture.saver().save(target);

    expect(outcome).toMatchObject({ ok: false });
    if (outcome.ok) return;
    expect(outcome.reason).toMatch(/secret-like/);
    expect(outcome.reason).not.toContain('AKIA');
    expect(fixture.remoteHead(WIP_BRANCH)).toBe('');
  });
});

describe('SHOULD-FIX: stale locks', () => {
  // risk: wedged repo — stale WIP ref locks this saver owns are cleared; an index.lock it cannot attribute is left alone.
  it('clears old refs/sulla/wip locks, leaves index.lock, and still saves', async() => {
    const gitDir = path.join(fixture.checkout, '.git');
    mkdirSync(path.join(gitDir, 'refs', 'sulla', 'wip'), { recursive: true });
    const staleLock = path.join(gitDir, 'refs', 'sulla', 'wip', 'abcdef01-old.lock');
    const freshLock = path.join(gitDir, 'refs', 'sulla', 'wip', 'abcdef01-new.lock');
    writeFileSync(staleLock, '');
    writeFileSync(freshLock, '');
    const old = new Date(NOW - 60 * 60_000);
    utimesSync(staleLock, old, new Date(Date.now() - 60 * 60_000));
    writeFileSync(path.join(gitDir, 'index.lock'), '');
    writeFileSync(path.join(fixture.checkout, 'work.txt'), 'dirty\n');

    const outcome = await fixture.saver().save(target);

    expect(outcome.ok).toBe(true);
    expect(existsSync(staleLock)).toBe(false);
    expect(existsSync(freshLock)).toBe(true);
    expect(existsSync(path.join(gitDir, 'index.lock'))).toBe(true);
  });
});

describe('Push impossible for stopped/failed work: a verified bundle, staged per run', () => {
  function breakRemote(): void {
    fixture.git(fixture.checkout, 'switch', '-q', '-c', 'agent/stuck');
    writeFileSync(path.join(fixture.checkout, 'dirty.txt'), 'uncommitted work\n');
    const rejectPush = path.join(fixture.remote, 'hooks', 'pre-receive');
    writeFileSync(rejectPush, '#!/bin/sh\nwhile read old new ref; do case "$ref" in refs/heads/sulla/wip/*) exit 1 ;; esac; done\nexit 0\n');
    chmodSync(rejectPush, 0o755);
  }

  // risk: data loss — ABSOLUTE RULE: unpushable work is a bundle with every branch, stash and WIP commit, staged in a unique dir that is cleaned up.
  it('writes, verifies and archives a bundle; the bundle restores the work; staging is per run and removed', async() => {
    fixture.git(fixture.checkout, 'switch', '-q', '-c', 'agent/side');
    writeFileSync(path.join(fixture.checkout, 'side.txt'), 'side branch work\n');
    fixture.git(fixture.checkout, 'add', '.');
    fixture.commit(fixture.checkout, 'side work');
    writeFileSync(path.join(fixture.checkout, 'README.md'), 'older stash work\n');
    fixture.git(fixture.checkout, '-c', 'user.name=Test', '-c', 'user.email=t@example.com', 'stash', 'push', '-m', 'older saved bundle stash');
    const olderStashHead = fixture.git(fixture.checkout, 'rev-parse', 'refs/stash');
    writeFileSync(path.join(fixture.checkout, 'README.md'), 'newer stash work\n');
    fixture.git(fixture.checkout, '-c', 'user.name=Test', '-c', 'user.email=t@example.com', 'stash', 'push', '-m', 'newer saved bundle stash');
    const newerStashHead = fixture.git(fixture.checkout, 'rev-parse', 'refs/stash');
    breakRemote();

    const outcome = await fixture.saver({ bundling: fixture.bundling() }).save(target, { bundleOnPushFailure: true });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.repos).toEqual([]);
    const [bundle] = outcome.bundles ?? [];
    expect(bundle).toMatchObject({ relativePath: 'app', branch: WIP_BRANCH, originalBranch: 'agent/stuck', remoteUrl: 'https://github.com/acme/app.git' });
    expect(bundle.pushFailure).toMatch(/^push failed/);
    expect(bundle.wipCommit).toBe(bundle.head);
    expect(fixture.archivedBundles()).toEqual([bundle.path]);
    expect(statSync(bundle.path).size).toBe(bundle.bytes);
    const bundleHeads = fixture.git(fixture.root, 'bundle', 'list-heads', bundle.path).split('\n');
    expect(bundleHeads).toContain(newerStashHead + ' refs/heads/sulla-saved-stash/0');
    expect(bundleHeads).toContain(olderStashHead + ' refs/heads/sulla-saved-stash/1');
    const restored = path.join(fixture.root, 'restored');
    fixture.git(fixture.root, 'clone', '-q', '-b', WIP_BRANCH, bundle.path, restored);
    expect(readFileSync(path.join(restored, 'dirty.txt'), 'utf8')).toBe('uncommitted work\n');
    expect(fixture.git(restored, 'show', 'origin/agent/side:side.txt')).toBe('side branch work');
    // The staging dir was a unique mktemp dir under the root, and it is gone.
    const stage = fixture.vm.calls.find(call => call.args.includes('sulla-workspace-stage'))!;
    expect(stage.args.slice(-2)).toEqual([fixture.staging, HASH]);
    expect(readdirSync(fixture.staging)).toEqual([]);
    expect(fixture.vmGitCalls()).toBe('');
  });

  it('over the size cap: no bundle is kept and the save fails', async() => {
    breakRemote();

    const outcome = await fixture.saver({ bundling: fixture.bundling(64) }).save(target, { bundleOnPushFailure: true });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reason).toMatch(/bundle is over the 64-byte cap/);
    expect(fixture.archivedBundles()).toEqual([]);
  });

  it('a corrupted copy to the Mac fails the save and leaves no bundle file', async() => {
    breakRemote();
    const corrupting: AgentWorkspaceBundleTransferPort = {
      copyToHost: async(guestPath, hostPath) => {
        const bytes = readFileSync(guestPath);
        writeFileSync(hostPath, Buffer.concat([bytes.subarray(0, 20), Buffer.alloc(bytes.length - 20)]));
      },
    };

    const outcome = await fixture.saver({ bundling: fixture.bundling(undefined, corrupting) }).save(target, { bundleOnPushFailure: true });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reason).toMatch(/bundle could not be archived: bundle copy sha256 does not match/);
    expect(fixture.archivedBundles()).toEqual([]);
  });

  // risk: data loss on parked — without the bundle option a failed push is a failed save and nothing is staged.
  it('never bundles unless the caller asks (parked containers)', async() => {
    breakRemote();

    const outcome = await fixture.saver({ bundling: fixture.bundling() }).save(target);

    expect(outcome).toMatchObject({ ok: false });
    expect(fixture.archivedBundles()).toEqual([]);
    expect(fixture.vm.calls.some(call => call.args.includes('sulla-workspace-stage'))).toBe(false);
  });
});

describe('Overlay layer locator', () => {
  it('refuses a running container, a non-overlay driver and a missing image id', async() => {
    const running = new DockerAgentWorkspaceSaveLayerLocator({ run: async() => `true\t{"Name":"overlay2","Data":{"UpperDir":"/var/lib/docker/overlay2/x/diff"}}\t"/workspace"\t"${ IMAGE }"\n` });
    await expect(running.locate('c1')).rejects.toThrow(/running/);
    const snapshotter = new DockerAgentWorkspaceSaveLayerLocator({ run: async() => `false\t{"Name":"overlayfs","Data":null}\t"/workspace"\t"${ IMAGE }"\n` });
    await expect(snapshotter.locate('c1')).rejects.toThrow(/overlay2/);
    const noImage = new DockerAgentWorkspaceSaveLayerLocator({ run: async() => 'false\t{"Name":"overlay2","Data":{"UpperDir":"/var/lib/docker/overlay2/x/diff"}}\t"/workspace"\t""\n' });
    await expect(noImage.locate('c1')).rejects.toThrow(/image/);
  });

  it('reads UpperDir, WorkingDir and image of a stopped container', async() => {
    const locator = new DockerAgentWorkspaceSaveLayerLocator({ run: async() => `false\t{"Name":"overlay2","Data":{"UpperDir":"/var/lib/docker/overlay2/abc/diff"}}\t"/home/agent/work"\t"${ IMAGE }"\n` });
    await expect(locator.locate('c1')).resolves.toEqual({ upperDir: '/var/lib/docker/overlay2/abc/diff', workingDir: '/home/agent/work', image: IMAGE });
  });
});
