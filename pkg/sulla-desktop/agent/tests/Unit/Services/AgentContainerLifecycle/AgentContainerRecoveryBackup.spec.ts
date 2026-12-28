// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

// Story: Before cleanup removes a container holding unpushed or dirty git work, it keeps a verified copy of that work
// Asked: 2026-12-28 · Source: Codex review of PR #4513 @ 79300abb (H3, M1)
// Catches: a sandbox that cannot write its own staging directory (agent image USER sulla, every capability dropped),
// a staged rename crashing the dirty-file archive, a backup that fills the data disk, and a killed run leaking its
// staging copy or sandbox. These run the REAL guest Python against a real git repository; only `docker` is a stand-in
// that plays the container (docker cp of its files, docker run as the image's user unless --user says otherwise).

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { AgentContainerRecoveryBackup, type AgentContainerRecoveryBackupOptions } from '@pkg/main/agentContainerPrune/AgentContainerRecoveryBackup';
import type { AgentContainerInventoryItem } from '@pkg/main/agentContainerPrune/AgentContainerPruneTypes';
import type { GuestScriptRunnerPort } from '@pkg/main/agentContainerPrune/GuestConversationWorkspaceRemover';

const PYTHON = process.env.SULLA_TEST_PYTHON ?? 'python3';
// The script refuses to extract without tarfile's data filter (Python 3.11.4+), as it must in the VM.
const CAN_RUN = spawnSync(PYTHON, ['-c', 'import tarfile,sys; sys.exit(0 if hasattr(tarfile, "data_filter") else 1)']).status === 0 &&
  spawnSync('git', ['--version']).status === 0;
const CID = 'abcdef0123456789abcdef01';
const JOB = 'agent-job-backup-1';

/**
 * `docker` for the guest script: inspect/cp/ps/rm/run against a directory that plays the stopped
 * container. `run` executes the sandbox's shell script with /source and /backup mapped to their bind
 * sources, as the image's user unless `--user` overrides it; like the real sandbox (every capability
 * dropped) a user that does not own the 0700 staging directory cannot write to it.
 */
const DOCKER_SHIM = String.raw`
import json, os, subprocess, sys, tarfile, time
state = os.environ["FAKE_DOCKER_STATE"]
args = sys.argv[1:]
with open(os.path.join(state, "log.jsonl"), "a") as log:
    log.write(json.dumps(args) + "\n")
behaviour = json.load(open(os.path.join(state, "behaviour.json")))
inspect = json.load(open(os.path.join(state, "inspect.json")))
command = args[0]
if command == "inspect":
    print(json.dumps([inspect]))
elif command == "ps":
    print(behaviour.get("leftoverSandboxes", ""))
elif command == "rm":
    pass
elif command == "cp":
    time.sleep(behaviour.get("cpSleepSeconds", 0))
    source = args[1].split(":", 1)[1]
    with tarfile.open(fileobj=sys.stdout.buffer, mode="w|") as archive:
        archive.add(os.path.join(state, "rootfs") + source, arcname=os.path.basename(source.rstrip("/")))
elif command == "run":
    user = args[args.index("--user") + 1] if "--user" in args else inspect["Config"]["User"]
    uid = {"sulla": 10001, "root": 0}.get(user.split(":")[0])
    uid = int(user.split(":")[0]) if uid is None else uid
    mounts = [dict(part.split("=", 1) for part in args[i + 1].split(",") if "=" in part) for i, a in enumerate(args) if a == "--mount"]
    script = args[args.index("-c") + 1]
    for mount in sorted(mounts, key=lambda m: -len(m["target"])):
        if mount["target"] == "/backup" and (os.stat(mount["source"]).st_uid != uid):
            sys.stderr.write("sh: /backup: Permission denied\n")
            sys.exit(2)
        script = script.replace(mount["target"], mount["source"])
    sys.exit(subprocess.run(["sh", "-c", script], env={"PATH": os.environ["PATH"], "HOME": state}).returncode)
else:
    sys.exit(125)
`;

/** Runs guest commands on this machine, as the VM's guest runner does over the shell bridge. */
class LocalGuestRunner implements GuestScriptRunnerPort {
  constructor(private readonly env: NodeJS.ProcessEnv) {}

  run(args: string[], input: string, timeoutMs: number): Promise<string> {
    const [command, ...rest] = args;
    return new Promise((resolve, reject) => {
      const child = spawn(command === 'python3' ? PYTHON : command, rest, { env: this.env, stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '';
      const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('guest command timed out')) }, timeoutMs);
      child.stdout.on('data', chunk => { stdout += String(chunk) });
      child.on('error', reject);
      child.on('close', () => { clearTimeout(timer); resolve(stdout) });
      child.stdin.end(input);
    });
  }
}

class BackupFixture {
  readonly dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sulla-recovery-backup-')));
  readonly state = path.join(this.dir, 'docker');
  readonly dataVolume = path.join(this.dir, 'data');
  readonly backupRoot = path.join(this.dataVolume, 'sulla-agent-recovery-backups');
  readonly repo = path.join(this.state, 'rootfs', 'workspace', 'repo');
  private behaviour: Record<string, unknown> = {};

  constructor() {
    const bin = path.join(this.dir, 'bin');
    fs.mkdirSync(bin);
    fs.mkdirSync(this.dataVolume);
    fs.mkdirSync(this.repo, { recursive: true });
    fs.writeFileSync(path.join(bin, 'docker'), `#!${ this.resolvedPython() }\n${ DOCKER_SHIM }`, { mode: 0o755 });
    // The agent image runs as USER sulla (uid 10001).
    fs.writeFileSync(path.join(this.state, 'inspect.json'), JSON.stringify({
      Image: 'sha256:agent', State: { Running: false }, Config: { User: 'sulla', Labels: { 'com.sulla.job-id': JOB } },
    }));
    this.setBehaviour({});
    this.env = { ...process.env, PATH: `${ bin }:${ process.env.PATH }`, FAKE_DOCKER_STATE: this.state };
  }

  readonly env: NodeJS.ProcessEnv;

  setBehaviour(value: Record<string, unknown>): void {
    this.behaviour = value;
    fs.writeFileSync(path.join(this.state, 'behaviour.json'), JSON.stringify(this.behaviour));
  }

  git(...args: string[]): string {
    const result = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: this.repo, encoding: 'utf8' });
    if (result.status !== 0) throw new Error(`git ${ args.join(' ') } failed: ${ result.stderr }`);
    return result.stdout;
  }

  write(relative: string, content: string): void {
    fs.mkdirSync(path.dirname(path.join(this.repo, relative)), { recursive: true });
    fs.writeFileSync(path.join(this.repo, relative), content);
  }

  /** A repository with a staged rename under a 3-character root dir, a dirty tracked file, untracked and ignored files, and a dependency cache. */
  seedWorkInProgress(): void {
    this.git('init', '-q', '-b', 'feature');
    this.write('pkg/old.ts', 'export const old = 1;\n');
    this.write('pkg/keep.ts', 'export const keep = 1;\n');
    this.write('.gitignore', 'notes.log\nnode_modules/\n');
    this.git('add', '-A');
    this.git('commit', '-q', '-m', 'base');
    this.git('mv', 'pkg/old.ts', 'pkg/new.ts');
    this.write('pkg/keep.ts', 'export const keep = 2; // unpushed edit\n');
    this.write('pkg/untracked.txt', 'draft\n');
    this.write('notes.log', 'ignored but user-made\n');
    this.write('node_modules/dep/index.js', 'module.exports = 1;\n');
  }

  backup(options: Partial<AgentContainerRecoveryBackupOptions> = {}): AgentContainerRecoveryBackup {
    return new AgentContainerRecoveryBackup(
      new LocalGuestRunner(this.env),
      { listGitRoots: async() => ({ state: 'listed' as const, roots: ['/workspace/repo'] }) },
      { dataVolume: this.dataVolume, backupRoot: this.backupRoot, minFreeBytesAfterCopy: 1, maxCopyBytes: 64 * 1024 ** 2, gitSeconds: 30, ...options },
    );
  }

  dockerCalls(): string[][] {
    const log = path.join(this.state, 'log.jsonl');
    return fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  }

  backupEntries(): string[] {
    return fs.existsSync(this.backupRoot) ? fs.readdirSync(this.backupRoot).sort() : [];
  }

  tarList(archive: string): string[] {
    return spawnSync('tar', ['-tzf', archive], { encoding: 'utf8' }).stdout.trim().split('\n').sort();
  }

  remove(): void {
    fs.rmSync(this.dir, { recursive: true, force: true });
  }

  private resolvedPython(): string {
    return spawnSync(PYTHON, ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }).stdout.trim();
  }
}

function stoppedContainer(): AgentContainerInventoryItem {
  return {
    id: CID, name: `sulla-agent-${ JOB }-0-1`, labels: { 'com.sulla.workload': 'agent', 'com.sulla.job-id': JOB },
    running: false, status: 'exited', finishedAtMs: 1, createdAtMs: 0, startedAt: null, finishedAt: null, sizeRwBytes: 0, persistenceHash: 'a'.repeat(32),
  };
}

describe.skipIf(!CAN_RUN)('AgentContainerRecoveryBackup runs its real guest script', () => {
  let fixture: BackupFixture;

  beforeEach(() => { fixture = new BackupFixture() });
  afterEach(() => { fixture.remove() });

  // risk: data loss — the only copy of unpushed, renamed, dirty and untracked work survives docker rm -v
  it('backs up a repo with a staged rename, dirty, untracked and ignored files from an image that runs as USER sulla', async() => {
    fixture.seedWorkInProgress();
    const head = fixture.git('rev-parse', 'HEAD').trim();

    const result = await fixture.backup().create(stoppedContainer());

    expect(result.repositories).toBe(1);
    expect(path.dirname(result.path)).toBe(fixture.backupRoot);
    expect(fs.readdirSync(result.path).sort()).toEqual(['manifest.json', 'repo-01-dirty.tar.gz', 'repo-01-tracked.patch', 'repo-01.bundle']);
    // The bundle restores the branch and its commit.
    const restored = path.join(fixture.dir, 'restored');
    expect(spawnSync('git', ['clone', '-q', '-b', 'feature', path.join(result.path, 'repo-01.bundle'), restored]).status).toBe(0);
    expect(spawnSync('git', ['-C', restored, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim()).toBe(head);
    // The dirty-file archive holds every user-made change and none of the dependency cache.
    expect(fixture.tarList(path.join(result.path, 'repo-01-dirty.tar.gz'))).toEqual(['notes.log', 'pkg/keep.ts', 'pkg/new.ts', 'pkg/untracked.txt']);
    expect(fs.readFileSync(path.join(result.path, 'repo-01-tracked.patch'), 'utf8')).toContain('+export const keep = 2; // unpushed edit');
    const manifest = JSON.parse(fs.readFileSync(path.join(result.path, 'manifest.json'), 'utf8'));
    expect(manifest).toMatchObject({ containerId: CID, repositories: [{ path: '/workspace/repo', bundle: 'repo-01.bundle' }] });
    // Nothing staged is left behind; the sandbox ran as the guest user, labelled, with no network or capabilities.
    expect(fixture.backupEntries()).toEqual([path.basename(result.path)]);
    const sandbox = fixture.dockerCalls().find(call => call[0] === 'run')!;
    expect(sandbox).toEqual(expect.arrayContaining(['--user', `${ process.getuid!() }:${ process.getgid!() }`, '--label', `${ AgentContainerRecoveryBackup.SANDBOX_LABEL }=${ CID }`, '--cap-drop', 'ALL', '--network', 'none', '--read-only']));
  });

  // risk: disk full — a backup never copies onto a data disk without headroom; the container is kept instead
  it('refuses before copying anything when the data disk lacks headroom', async() => {
    fixture.seedWorkInProgress();

    await expect(fixture.backup({ minFreeBytesAfterCopy: Number.MAX_SAFE_INTEGER }).create(stoppedContainer())).rejects.toThrow(/not enough free space/);

    expect(fixture.dockerCalls().some(call => call[0] === 'cp')).toBe(false);
    expect(fixture.backupEntries()).toEqual([]);
  });

  // risk: disk full — the copy cap bounds what one backup can write, and its partial copy is deleted
  it('refuses a repository larger than the copy cap and leaves no partial copy', async() => {
    fixture.seedWorkInProgress();
    fixture.write('pkg/big.bin', 'x'.repeat(256 * 1024));

    await expect(fixture.backup({ maxCopyBytes: 128 * 1024 }).create(stoppedContainer())).rejects.toThrow(/backup bound/);

    expect(fixture.backupEntries()).toEqual([]);
  });

  // risk: disk full — a hung copy stops at the script's own deadline and its staging directory is deleted
  it('stops at its own deadline and deletes the staging copy and labelled sandboxes', async() => {
    fixture.seedWorkInProgress();
    fixture.setBehaviour({ cpSleepSeconds: 60 });
    const started = Date.now();

    await expect(fixture.backup({ timeoutMs: 15_000, guestReserveMs: 10_000 }).create(stoppedContainer())).rejects.toThrow(/deadline/);

    expect(Date.now() - started).toBeLessThan(14_000);
    expect(fixture.backupEntries()).toEqual([]);
    const sweeps = fixture.dockerCalls().filter(call => call[0] === 'ps');
    expect(sweeps.at(-1)).toEqual(['ps', '-aq', '--filter', `label=${ AgentContainerRecoveryBackup.SANDBOX_LABEL }=${ CID }`]);
  }, 30_000);

  // risk: disk full — leftovers of a killed earlier run (stale staging, labelled sandboxes) are removed by the next run
  it('sweeps stale staging directories and leftover sandboxes, and keeps fresh staging and finished backups', async() => {
    fixture.seedWorkInProgress();
    fs.mkdirSync(fixture.backupRoot, { recursive: true });
    const old = Date.now() / 1000 - 2 * 86_400;
    for (const name of ['.staging-stale', 'agent-job-old-backup']) {
      fs.mkdirSync(path.join(fixture.backupRoot, name));
      fs.utimesSync(path.join(fixture.backupRoot, name), old, old);
    }
    fs.mkdirSync(path.join(fixture.backupRoot, '.staging-live'));
    fixture.setBehaviour({ leftoverSandboxes: 'deadbeef' });

    const result = await fixture.backup().create(stoppedContainer());

    expect(fixture.backupEntries()).toEqual(['.staging-live', 'agent-job-old-backup', path.basename(result.path)].sort());
    expect(fixture.dockerCalls()).toContainEqual(['rm', '-f', 'deadbeef']);
  });

  // risk: data loss — discard deletes exactly one finished backup and refuses anything else
  it('discards one finished backup and refuses paths outside the backup root', async() => {
    fixture.seedWorkInProgress();
    const backup = fixture.backup();
    const result = await backup.create(stoppedContainer());

    await expect(backup.discard(fixture.dataVolume)).rejects.toThrow(/outside the recovery backup root/);
    await expect(backup.discard(`${ fixture.backupRoot }/../data`)).rejects.toThrow();
    expect(fs.existsSync(result.path)).toBe(true);
    await backup.discard(result.path);
    expect(fs.existsSync(result.path)).toBe(false);
  });
});
