// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { AgentDependencyReclaimer } from '@pkg/main/agentContainerLifecycle/AgentDependencyReclaimer';

import { DependencyReclaimWorkspaceFixture, LocalCommandRunner } from './DependencyReclaimFixture';

const MINUTE = 60_000;
const IDLE_MS = 15 * MINUTE;

class Harness {
  readonly workspace = new DependencyReclaimWorkspaceFixture();
  readonly runner = new LocalCommandRunner();
  readonly logs: string[] = [];
  readonly reclaimer = new AgentDependencyReclaimer(
    this.runner,
    this.runner,
    { info: message => this.logs.push(message), warn: message => this.logs.push(message) },
    [`${ this.workspace.base }/conversations`],
    undefined,
    30_000,
    this.workspace.proc,
  );

  containerTarget() {
    return { kind: 'container' as const, containerName: 'sulla-agent-job-1-0', workspaceRoot: this.workspace.root };
  }
}

let harness: Harness | undefined;
const setup = () => (harness = new Harness());
afterEach(() => { harness?.workspace.dispose(); harness = undefined });

describe('C1 running agent: deps reclaimed after 15 min idle', () => {
  it('deletes ignored node_modules and dist 15+ min after the last install, keeping the checkout and unsaved work', async() => {
    // risk: data loss — uncommitted/unpushed work or tracked files deleted along with deps
    const h = setup();
    const statusBefore = h.workspace.gitStatus();
    h.workspace.ageEverything(Date.now() - 20 * MINUTE);

    const result = await h.reclaimer.reclaim(h.containerTarget(), { idleCutoffMs: Date.now() - IDLE_MS });

    expect(result.skippedReason).toBeUndefined();
    expect(result.removedPaths.sort()).toEqual([
      `${ h.workspace.root }/app/dist`,
      `${ h.workspace.root }/app/node_modules`,
      `${ h.workspace.root }/app/packages/web/node_modules`,
      `${ h.workspace.root }/scratch/node_modules`,
    ].sort());
    expect(result.bytesFreed).toBeGreaterThanOrEqual((64 + 16 + 32 + 8) * 1024);
    expect(h.workspace.exists('app/node_modules')).toBe(false);
    expect(h.workspace.exists('app/dist')).toBe(false);
    // Source checkout and unsaved work survive untouched.
    expect(h.workspace.read('app/src/index.js')).toContain('uncommitted edit');
    expect(h.workspace.read('app/NOTES.md')).toBe('untracked notes\n');
    expect(h.workspace.exists('app/src/feature.js')).toBe(true);
    expect(h.workspace.commitCount()).toBe(2);
    expect(h.workspace.gitStatus()).toBe(statusBefore);
    // Tracked build/ is not ignored; ambiguous output and a fake venv outside a repo are kept.
    expect(h.workspace.read('app/build/tracked.js')).toBe('tracked build script\n');
    expect(h.workspace.exists('scratch/dist/report.html')).toBe(true);
    expect(h.workspace.exists('scratch/venv/lib/site.py')).toBe(true);
    expect(result.skippedPaths).toEqual(expect.arrayContaining([
      { path: `${ h.workspace.root }/app/build`, reason: 'not-ignored' },
      { path: `${ h.workspace.root }/scratch/dist`, reason: 'outside-repo' },
      { path: `${ h.workspace.root }/scratch/venv`, reason: 'outside-repo' },
    ]));
    expect(h.logs.some(line => line.includes('sulla-agent-job-1-0') && line.includes(`freed=${ result.bytesFreed }`))).toBe(true);
  });

  it('keeps everything when the last install was under 15 min ago', async() => {
    // risk: deleting deps an agent is about to use again forces a slow reinstall mid-task
    const h = setup();
    h.workspace.ageEverything(Date.now() - 10 * MINUTE);

    const result = await h.reclaimer.reclaim(h.containerTarget(), { idleCutoffMs: Date.now() - IDLE_MS });

    expect(result.skippedReason).toBe('recent-activity');
    expect(result.removedPaths).toEqual([]);
    expect(h.workspace.exists('app/node_modules/left-pad/index.js')).toBe(true);
    expect(h.workspace.exists('app/dist/bundle.js')).toBe(true);
  });

  it('counts a fresh test run (node_modules/.vite cache marker) as activity even when package files are old', async() => {
    // risk: npm-extracted files keep tarball mtimes, so only markers prove a recent test run
    const h = setup();
    h.workspace.ageEverything(Date.now() - 60 * MINUTE);
    h.workspace.write('app/node_modules/.vite/vitest/abc/results.json', '{}');

    const result = await h.reclaimer.reclaim(h.containerTarget(), { idleCutoffMs: Date.now() - IDLE_MS });

    expect(result.skippedReason).toBe('recent-activity');
    expect(h.workspace.exists('app/node_modules/left-pad/index.js')).toBe(true);
  });

  it('never deletes a running install when the timer fires (break-it: worker mid-install)', async() => {
    // risk: deleting node_modules under a live `npm install` corrupts the agent's install
    const h = setup();
    h.workspace.ageEverything(Date.now() - 60 * MINUTE);
    h.workspace.runningProcess(4242, ['node', '/usr/lib/node_modules/npm/bin/npm-cli.js', 'install']);

    const result = await h.reclaimer.reclaim(h.containerTarget(), { idleCutoffMs: Date.now() - IDLE_MS });

    expect(result.skippedReason).toBe('busy');
    expect(result.busyProcesses?.[0]).toContain('4242');
    expect(result.removedPaths).toEqual([]);
    expect(h.workspace.exists('app/node_modules/left-pad/index.js')).toBe(true);
    expect(h.workspace.exists('app/dist/bundle.js')).toBe(true);
  });

  it.each([
    [['/usr/local/bin/pnpm', 'install']],
    [['python3', '-m', 'pip', 'install', '-r', 'requirements.txt']],
    [['node', '/workspace/app/node_modules/vitest/vitest.mjs', 'run']],
    [['/usr/bin/make', 'all']],
    [['cargo', 'build']],
    // Flag args before the script no longer hide it.
    [['node', '--max-old-space-size=4096', '/workspace/app/node_modules/.bin/vitest', 'run']],
    [['node', '-r', 'ts-node/register', '/workspace/app/node_modules/jest/bin/jest.js']],
    [['python3', '-u', '-m', 'pytest', '-x']],
    [['/usr/bin/python3', '/usr/local/bin/pytest']],
    [['node', '/workspace/app/node_modules/@playwright/test/cli.js', 'test']],
    [['node', '--test', 'test/']],
    [['node', '/workspace/app/node_modules/.bin/tsx', 'watch', 'src/index.ts']],
    [['ts-node', 'script.ts']],
    [['node', '/workspace/app/node_modules/next/dist/bin/next', 'build']],
    [['nest', 'start']],
    [['esbuild', 'src/index.ts', '--bundle']],
    [['rollup', '-c']],
    [['turbo', 'run', 'build']],
    [['nx', 'test']],
    [['deno', 'test']],
    [['java', '-jar', 'app.jar']],
    [['dotnet', 'build']],
    [['bundle', 'exec', 'rspec']],
    [['rake', 'test']],
  ])('treats %j as a running install/test/build', async(argv) => {
    // risk: missing a build tool means deleting its output while it writes
    const h = setup();
    h.workspace.ageEverything(Date.now() - 60 * MINUTE);
    h.workspace.runningProcess(77, argv);

    const result = await h.reclaimer.reclaim(h.containerTarget(), { idleCutoffMs: Date.now() - IDLE_MS });

    expect(result.skippedReason).toBe('busy');
    expect(h.workspace.exists('app/node_modules/left-pad/index.js')).toBe(true);
  });

  it('is not blocked by an idle agent CLI whose arguments merely mention npm', async() => {
    // risk: a prompt containing "npm install" in argv would block reclaim forever
    const h = setup();
    h.workspace.ageEverything(Date.now() - 60 * MINUTE);
    h.workspace.runningProcess(10, ['node', '/usr/local/bin/claude', '--append-system-prompt', 'run npm install then make']);

    const result = await h.reclaimer.reclaim(h.containerTarget(), { idleCutoffMs: Date.now() - IDLE_MS });

    expect(result.skippedReason).toBeUndefined();
    expect(h.workspace.exists('app/node_modules')).toBe(false);
  });

  it('removes a real virtualenv outside a repo but never a non-ignored or nested-repo directory', async() => {
    // risk: deleting a nested checkout named build/ or a tracked file inside an ignored-looking dir
    const h = setup();
    h.workspace.write('scratch/.venv/pyvenv.cfg', 'home = /usr/bin\n');
    h.workspace.write('scratch/.venv/lib/python3/site.py', 'v'.repeat(4096));
    h.workspace.write('other/build/.git/HEAD', 'ref: refs/heads/main\n');
    h.workspace.write('other/build/main.c', 'int main(){}\n');

    const result = await h.reclaimer.reclaim(h.containerTarget());

    expect(h.workspace.exists('scratch/.venv')).toBe(false);
    expect(h.workspace.read('other/build/main.c')).toBe('int main(){}\n');
    expect(result.removedPaths).toContain(`${ h.workspace.root }/scratch/.venv`);
  });

  it('keeps an ignored dir that still has a force-added tracked file', async() => {
    // risk: `git add -f dist/keep.js` is real work that check-ignore alone would delete
    const h = setup();
    h.workspace.write('app/dist/keep.js', 'force added\n');
    const { execFileSync } = await import('node:child_process');
    execFileSync('git', ['-C', h.workspace.repo, 'add', '-f', 'dist/keep.js']);

    const result = await h.reclaimer.reclaim(h.containerTarget());

    expect(h.workspace.read('app/dist/keep.js')).toBe('force added\n');
    expect(result.removedPaths).not.toContain(`${ h.workspace.root }/app/dist`);
    expect(result.skippedPaths?.find(item => item.path === `${ h.workspace.root }/app/dist`)?.reason).toMatch(/tracked-files|not-ignored/);
  });

  it('refuses directory targets inside the VM conversations dir (provider homes) and non-workspace roots', async() => {
    // risk: the reclaimer deleting <hash>/home sessions or walking above the workspace root
    const h = setup();
    const inConversations = await h.reclaimer.reclaim({ kind: 'directory', directory: `${ h.workspace.base }/conversations/0123456789abcdef0123456789abcdef/workspace` });
    const notWorkspace = await h.reclaimer.reclaim({ kind: 'container', containerName: 'c1', workspaceRoot: '/' });

    expect(inConversations.skippedReason).toBe('unavailable');
    expect(notWorkspace.skippedReason).toBe('unavailable');
    expect(h.runner.execs).toEqual([]);
  });

  it('reclaims a stopped container through its directory view without a busy check', async() => {
    // risk: a parked (stopped) container keeps gigabytes of deps forever
    const h = setup();
    h.workspace.ageEverything(Date.now() - 60 * MINUTE);
    h.workspace.runningProcess(1, ['npm', 'install']); // VM processes belong to other containers

    const result = await h.reclaimer.reclaim({ kind: 'directory', directory: h.workspace.root }, { idleCutoffMs: Date.now() - IDLE_MS });

    expect(result.skippedReason).toBeUndefined();
    expect(h.workspace.exists('app/node_modules')).toBe(false);
    expect(h.workspace.read('app/NOTES.md')).toBe('untracked notes\n');
  });
});

describe('busy guard by evidence (a live process using the workspace keeps everything)', () => {
  const ageAndTarget = (h: Harness) => {
    h.workspace.ageEverything(Date.now() - 60 * MINUTE);
    return h.containerTarget();
  };

  it('treats any process whose cwd is inside the workspace as busy, whatever its name', async() => {
    // risk: data loss mid-run — a 20-minute `./run-e2e.sh` (unknown name) loses node_modules under it
    const h = setup();
    const target = ageAndTarget(h);
    h.workspace.runningProcess(321, ['/bin/sh', './run-e2e.sh'], { cwd: `${ h.workspace.root }/app` });

    const result = await h.reclaimer.reclaim(target, { idleCutoffMs: Date.now() - IDLE_MS });

    expect(result.skippedReason).toBe('busy');
    expect(result.busyProcesses?.[0]).toContain('321');
    expect(result.busyProcesses?.[0]).toContain(`cwd ${ h.workspace.root }/app`);
    expect(h.workspace.exists('app/node_modules/left-pad/index.js')).toBe(true);
  });

  it('treats a process holding a file open inside a heavy dir as busy even when its cwd is elsewhere', async() => {
    // risk: a server started from / that loaded modules from the workspace crashes when they vanish
    const h = setup();
    const target = ageAndTarget(h);
    h.workspace.runningProcess(322, ['/usr/bin/sleepy-server'], { cwd: '/', fds: ['/dev/null', `${ h.workspace.root }/app/node_modules/left-pad/index.js`] });

    const result = await h.reclaimer.reclaim(target, { idleCutoffMs: Date.now() - IDLE_MS });

    expect(result.skippedReason).toBe('busy');
    expect(result.busyProcesses?.[0]).toContain('open ');
    expect(h.workspace.exists('app/node_modules/left-pad/index.js')).toBe(true);
  });

  it('ignores processes with no evidence: cwd and open files outside the workspace, unknown name', async() => {
    // risk: an unrelated process (a shell parked in /) would otherwise block reclaim forever
    const h = setup();
    const target = ageAndTarget(h);
    h.workspace.runningProcess(323, ['/bin/bash'], { cwd: '/home/sulla', fds: ['/dev/pts/0', '/home/sulla/.bash_history'] });
    h.workspace.runningProcess(324, ['node', '/opt/tool/server.js'], { cwd: '/opt/tool', fds: [`${ h.workspace.root }/app/src/index.js`] });

    const result = await h.reclaimer.reclaim(target, { idleCutoffMs: Date.now() - IDLE_MS });

    expect(result.skippedReason).toBeUndefined();
    expect(h.workspace.exists('app/node_modules')).toBe(false);
  });

  it.each([
    ['claude binary', ['/usr/local/bin/claude', '--print']],
    ['claude via node with flags', ['node', '--no-warnings', '/usr/lib/node_modules/@anthropic-ai/claude-code/cli.js', '--resume']],
    ['codex native binary', ['/usr/local/bin/codex-x86_64-unknown-linux-musl', 'exec']],
    ['codex via node', ['node', '/usr/lib/node_modules/@openai/codex/bin/codex.js', 'exec']],
    ['gemini cli', ['node', '/usr/lib/node_modules/@google/gemini-cli/dist/index.js']],
  ])('never counts the agent\'s own provider CLI (%s) sitting in the workspace as busy', async(_label, argv) => {
    // risk: C1 never fires because the idle agent CLI always has its cwd in the workspace
    const h = setup();
    const target = ageAndTarget(h);
    h.workspace.runningProcess(400, argv, { cwd: h.workspace.root, fds: [`${ h.workspace.root }/app/node_modules/left-pad/index.js`] });

    const result = await h.reclaimer.reclaim(target, { idleCutoffMs: Date.now() - IDLE_MS });

    expect(result.skippedReason).toBeUndefined();
    expect(h.workspace.exists('app/node_modules')).toBe(false);
  });

  it('still counts a test run the provider CLI spawned in the workspace', async() => {
    // risk: exempting the CLI must not exempt the `npm test` it launched
    const h = setup();
    const target = ageAndTarget(h);
    h.workspace.runningProcess(400, ['/usr/local/bin/claude'], { cwd: h.workspace.root });
    h.workspace.runningProcess(401, ['/bin/bash', '-c', 'cd app && ./scripts/e2e'], { cwd: `${ h.workspace.root }/app` });

    const result = await h.reclaimer.reclaim(target, { idleCutoffMs: Date.now() - IDLE_MS });

    expect(result.skippedReason).toBe('busy');
    expect(result.busyProcesses?.[0]).toContain('401');
  });

  it('does not count its own processes or the container entry command (PID 1) started in the workdir', async() => {
    // risk: the reclaim's own `timeout`/sh (exec'd with --workdir) or PID 1 would make every run busy
    const h = setup();
    const target = ageAndTarget(h);
    h.workspace.runningProcess(1, ['node', '/opt/sulla/transport.js'], { cwd: h.workspace.root });
    h.workspace.runningProcess(500, ['timeout', '118', 'sh', '-c', '<script>', 'sulla-deps-reclaim', h.workspace.root, '0', '1', '/proc'], { cwd: h.workspace.root });
    h.workspace.runningProcess(501, ['sh', '-c', '<script>', 'sulla-deps-reclaim', h.workspace.root, '0', '1', '/proc'], { cwd: h.workspace.root });

    const result = await h.reclaimer.reclaim(target, { idleCutoffMs: Date.now() - IDLE_MS });

    expect(result.skippedReason).toBeUndefined();
    expect(h.workspace.exists('app/node_modules')).toBe(false);
  });
});

describe('atomic delete: rename is the commit point', () => {
  it('leaves no half-deleted dir and no .sulla-reclaim leftovers after a normal run', async() => {
    // risk: a half-emptied node_modules with .package-lock.json makes `npm install` report up to date
    const h = setup();

    const result = await h.reclaimer.reclaim(h.containerTarget());

    expect(result.removedPaths).toContain(`${ h.workspace.root }/app/node_modules`);
    expect(h.workspace.exists('app/node_modules')).toBe(false);
    expect(h.workspace.reclaimLeftovers()).toEqual([]);
    expect(h.workspace.read('app/package-lock.json')).toBe('{}\n');
  });

  it('sweeps a .sulla-reclaim dir a cut-off run left behind, without touching anything else', async() => {
    // risk: a timed-out run's renamed copy would otherwise hold its gigabytes forever
    const h = setup();
    h.workspace.write('app/.sulla-reclaim-123-1-abcdef/left-pad/index.js', 'q'.repeat(24 * 1024));
    h.workspace.write('app/.sulla-reclaim-123-1-abcdef/.package-lock.json', '{}\n');
    h.workspace.ageEverything(Date.now() - 1 * MINUTE);

    const result = await h.reclaimer.reclaim(h.containerTarget(), { idleCutoffMs: Date.now() - IDLE_MS });

    // The fresh deps are kept (recent activity) but the orphaned copy is always safe to delete.
    expect(result.skippedReason).toBe('recent-activity');
    expect(h.workspace.reclaimLeftovers()).toEqual([]);
    expect(h.workspace.exists('app/node_modules/left-pad/index.js')).toBe(true);
    expect(h.workspace.read('app/NOTES.md')).toBe('untracked notes\n');
  });

  it.skipIf(process.getuid?.() === 0)('keeps a dir it cannot rename whole (marker included) instead of emptying it in place', async() => {
    // risk: rm -rf in place leaves node_modules/.package-lock.json over missing packages
    const h = setup();
    h.workspace.write('app/packages/web/node_modules/.package-lock.json', '{}\n');
    const { chmodSync } = await import('node:fs');
    const parent = `${ h.workspace.root }/app/packages/web`;
    chmodSync(parent, 0o555);
    try {
      const result = await h.reclaimer.reclaim(h.containerTarget());

      expect(result.skippedPaths).toEqual(expect.arrayContaining([{ path: `${ parent }/node_modules`, reason: 'rename-failed' }]));
      expect(result.removedPaths).not.toContain(`${ parent }/node_modules`);
    } finally {
      chmodSync(parent, 0o755);
    }
    expect(h.workspace.read('app/packages/web/node_modules/react/index.js')).toHaveLength(16 * 1024);
    expect(h.workspace.read('app/packages/web/node_modules/.package-lock.json')).toBe('{}\n');
  });

  it('bounds the in-container script by the caller budget, not only its own timeout', async() => {
    // risk: the before-stop hook gives up at its budget while the script keeps deleting
    const h = setup();

    await h.reclaimer.reclaim(h.containerTarget(), { budgetMs: 10_000 });
    await h.reclaimer.reclaim(h.containerTarget(), { budgetMs: 10 * 60_000 });

    // argv: sh -c wrapper name <timeout seconds> script root cutoff busy proc
    expect(h.runner.execs[0].args[4]).toBe('8');
    expect(h.runner.execs[1].args[4]).toBe('28'); // capped by the reclaimer's own 30 s timeout
  });
});

describe('mount check: exact or prefix match on unescaped mountinfo', () => {
  it('keeps a dir that is itself a mount point, so a bind-mounted shared store is never wiped', async() => {
    // risk: rm -rf empties a shared pnpm store bind-mounted at <ws>/app/node_modules for every container
    const h = setup();
    h.workspace.mounts(['/', `${ h.workspace.root }/app/node_modules`]);

    const result = await h.reclaimer.reclaim(h.containerTarget());

    expect(result.skippedPaths).toEqual(expect.arrayContaining([{ path: `${ h.workspace.root }/app/node_modules`, reason: 'mount-point' }]));
    expect(h.workspace.exists('app/node_modules/left-pad/index.js')).toBe(true);
    // Unrelated dirs are still reclaimed.
    expect(h.workspace.exists('app/dist')).toBe(false);
  });

  it('matches a mount below the dir and unescapes \\040 in paths with spaces', async() => {
    // risk: a mount under a path with a space was never recognised and got emptied
    const h = setup();
    h.workspace.write('my cache/node_modules/tool/index.js', 'm'.repeat(4096));
    h.workspace.mounts([`${ h.workspace.root }/my cache/node_modules`, `${ h.workspace.root }/scratch/node_modules/tool`]);

    const result = await h.reclaimer.reclaim(h.containerTarget());

    expect(result.skippedPaths).toEqual(expect.arrayContaining([
      { path: `${ h.workspace.root }/my cache/node_modules`, reason: 'mount-point' },
      { path: `${ h.workspace.root }/scratch/node_modules`, reason: 'mount-point' },
    ]));
    expect(h.workspace.exists('my cache/node_modules/tool/index.js')).toBe(true);
    expect(h.workspace.exists('scratch/node_modules/tool/index.js')).toBe(true);
  });

  it('does not treat a sibling with the same prefix as a mount of the dir', async() => {
    // risk: over-matching keeps deps forever; `node_modules2` is not inside `node_modules`
    const h = setup();
    h.workspace.mounts([`${ h.workspace.root }/app/node_modules2`]);

    const result = await h.reclaimer.reclaim(h.containerTarget());

    expect(result.removedPaths).toContain(`${ h.workspace.root }/app/node_modules`);
  });
});

/**
 * Runs the reclaim command like LocalCommandRunner, but with a `du` shim first on PATH. The
 * script calls `du` once per eligible dir right before that dir's re-checks and rename, so the
 * shim's `onSecondDir` action fires after the first dir was deleted and before the second is
 * touched: exactly the "install starts mid-run" / "dir written mid-run" window.
 */
class MidRunRunner extends LocalCommandRunner {
  readonly shimDir: string;

  constructor(base: string, onSecondDir: string) {
    super();
    this.shimDir = path.join(base, 'shim');
    fs.mkdirSync(this.shimDir, { recursive: true });
    const realDu = execFileSync('sh', ['-c', 'command -v du'], { encoding: 'utf8' }).trim();
    const counter = path.join(this.shimDir, 'count');
    fs.writeFileSync(path.join(this.shimDir, 'du'), [
      '#!/bin/sh',
      `n=$(cat ${ JSON.stringify(counter) } 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > ${ JSON.stringify(counter) }`,
      `if [ "$n" = 2 ]; then ${ onSecondDir }; fi`,
      `exec ${ JSON.stringify(realDu) } "$@"`,
      '',
    ].join('\n'));
    fs.chmodSync(path.join(this.shimDir, 'du'), 0o755);
  }

  override run(args: string[], timeoutMs: number): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile(args[0], args.slice(1), {
        timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, PATH: `${ this.shimDir }:${ process.env.PATH ?? '/usr/bin:/bin' }` },
      }, (error, stdout) => {
        if (error) reject(error); else resolve(stdout);
      });
    });
  }
}

function midRunReclaimer(workspace: DependencyReclaimWorkspaceFixture, runner: LocalCommandRunner, logs: string[]): AgentDependencyReclaimer {
  return new AgentDependencyReclaimer(
    runner,
    runner,
    { info: message => logs.push(message), warn: message => logs.push(message) },
    [`${ workspace.base }/conversations`],
    undefined,
    30_000,
    workspace.proc,
  );
}

const HEAVY_DIRS = ['app/dist', 'app/node_modules', 'app/packages/web/node_modules', 'scratch/node_modules'];

describe('busy and idle re-check before every rename (install or write that starts mid-run)', () => {
  let workspace: DependencyReclaimWorkspaceFixture | undefined;
  afterEach(() => { workspace?.dispose(); workspace = undefined });

  it('stops when an install starts after the first dir is deleted: dir 1 gone with its bytes counted, the rest kept, busy', async() => {
    // risk: data loss / broken install — deleting deps under an install that started mid-run
    workspace = new DependencyReclaimWorkspaceFixture();
    workspace.ageEverything(Date.now() - 20 * MINUTE);
    // A real-looking install process, staged outside the fake /proc until the second dir comes up.
    const staged = path.join(workspace.base, 'staged-proc');
    const install = path.join(staged, '4242');
    fs.mkdirSync(install, { recursive: true });
    fs.writeFileSync(path.join(install, 'cmdline'), ['node', '/usr/lib/node_modules/npm/bin/npm-cli.js', 'install', ''].join('\0'));
    fs.symlinkSync(`${ workspace.root }/app`, path.join(install, 'cwd'));
    const runner = new MidRunRunner(workspace.base, `mv ${ JSON.stringify(install) } ${ JSON.stringify(path.join(workspace.proc, '4242')) }`);
    const logs: string[] = [];

    const result = await midRunReclaimer(workspace, runner, logs).reclaim(
      { kind: 'container', containerName: 'sulla-agent-job-1-0', workspaceRoot: workspace.root },
      { idleCutoffMs: Date.now() - IDLE_MS },
    );

    expect(result.skippedReason).toBe('busy');
    expect(result.removedPaths).toHaveLength(1);
    expect(result.bytesFreed).toBeGreaterThan(0);
    expect(result.busyProcesses?.join('\n')).toContain('4242');
    const [deleted] = result.removedPaths;
    const kept = HEAVY_DIRS.filter(dir => `${ workspace!.root }/${ dir }` !== deleted);
    expect(kept).toHaveLength(HEAVY_DIRS.length - 1);
    expect(workspace.exists(deleted.slice(workspace.root.length + 1))).toBe(false);
    for (const dir of kept) expect(workspace.exists(dir)).toBe(true);
    expect(workspace.reclaimLeftovers()).toEqual([]);
    expect(workspace.read('app/src/index.js')).toContain('uncommitted edit');
    expect(logs.some(line => line.includes('stopped mid-run') && line.includes(`freed=${ result.bytesFreed }`))).toBe(true);
  });

  it('keeps a dir written after the idle cutoff mid-run as became-active and still deletes the others', async() => {
    // risk: data loss — a dir that became active after the scan is deleted from under its writer
    workspace = new DependencyReclaimWorkspaceFixture();
    workspace.ageEverything(Date.now() - 20 * MINUTE);
    // The shim gets `du -sk <dir>`: touch that second dir now (newer than the 15 min cutoff).
    const runner = new MidRunRunner(workspace.base, 'touch "$2"');

    const result = await midRunReclaimer(workspace, runner, []).reclaim(
      { kind: 'container', containerName: 'sulla-agent-job-1-0', workspaceRoot: workspace.root },
      { idleCutoffMs: Date.now() - IDLE_MS },
    );

    expect(result.skippedReason).toBeUndefined();
    const becameActive = (result.skippedPaths ?? []).filter(item => item.reason === 'became-active');
    expect(becameActive).toHaveLength(1);
    expect(result.removedPaths).toHaveLength(HEAVY_DIRS.length - 1);
    expect(result.removedPaths).not.toContain(becameActive[0].path);
    expect(workspace.exists(becameActive[0].path.slice(workspace.root.length + 1))).toBe(true);
    for (const removed of result.removedPaths) expect(workspace.exists(removed.slice(workspace.root.length + 1))).toBe(false);
    expect(result.bytesFreed).toBeGreaterThan(0);
  });
});
