// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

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
