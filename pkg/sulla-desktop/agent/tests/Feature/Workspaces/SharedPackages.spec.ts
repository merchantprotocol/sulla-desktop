// SPDX-License-Identifier: GPL-2.0-or-later
// Real flock + shell scripts against a temp repo; see Support/LocalWorkspaceHarness.
import fs from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { WorkspaceLockTimeoutError } from '@pkg/agent/services/workspaces/SharedWorkspaceErrors';
import { LocalWorkspaceHarness } from '../../Support/LocalWorkspaceHarness';

let h: LocalWorkspaceHarness;
const until = async(check: () => boolean) => {
  for (let i = 0; i < 200 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 25));
  expect(check()).toBe(true);
};

beforeEach(async() => {
  h = new LocalWorkspaceHarness({ runWaitSeconds: 1 });
  await h.createWorkspace({ branches: { 'feat/same': { 'a.txt': 'a\n' }, 'feat/deps': { 'yarn.lock': '# lock B\n' } } });
  const main = h.p(h.workspace.checkoutPath);
  fs.mkdirSync(path.join(main, 'node_modules'));
  fs.writeFileSync(path.join(main, 'node_modules', 'pkg-from-main.txt'), 'main\n');
  fs.writeFileSync(h.p(h.layout.installMarker), h.lockfileHash(main));
  h.alive.add('job-a');
});
afterEach(async() => { await h.cleanup() });

describe('a worktree only borrows node_modules that match its own lockfile', () => {
  // Story: A branch that changes dependencies never runs against the main checkout's packages
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md (lockfile differs -> no shared node_modules)
  // Catches: linking main's node_modules into a worktree whose yarn.lock differs
  it('installs its own packages when its lockfile differs from main', async() => {
    const wt = await h.worktrees.attach(h.workspace, 'feat/deps', 'job-a');
    expect(wt.dependencies).toBe('installed');
    expect(fs.lstatSync(path.join(h.p(wt.path), 'node_modules'), { throwIfNoEntry: false })?.isSymbolicLink() ?? false).toBe(false);
    expect(fs.readFileSync(h.installLog, 'utf8')).toContain(h.p(wt.path));
  });

  // Story: Many agents on one repo do not each pay for (or corrupt) a full install
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md (shared packages)
  // Catches: a matching worktree being reinstalled instead of sharing main's install
  it('shares main\'s node_modules when the lockfile matches', async() => {
    const wt = await h.worktrees.attach(h.workspace, 'feat/same', 'job-a');
    expect(wt.dependencies).toBe('shared');
    expect(fs.lstatSync(path.join(h.p(wt.path), 'node_modules')).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(path.join(h.p(wt.path), 'node_modules', 'pkg-from-main.txt'))).toBe(true);
    expect(fs.existsSync(h.installLog)).toBe(false);
  });
});

describe('installs are exclusive, runs are shared', () => {
  // Story: Tests never run while packages are being rewritten underneath them
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md (installs exclusive, runs shared)
  // Catches: a test/run command starting while an install holds the packages lock
  it('makes a run wait for a running install, then lets it through', async() => {
    const main = h.workspace.checkoutPath;
    const release = path.join(h.tmp, 'release');
    const started = path.join(h.tmp, 'started');
    h.installBody = `touch "${ started }"; i=0; while [ ! -f "${ release }" ] && [ $i -lt 200 ]; do sleep 0.05; i=$((i+1)); done`;
    const install = h.store.install(h.workspace, main);
    await until(() => fs.existsSync(started));
    await expect(h.store.runShared(h.workspace, main, 'echo ran')).rejects.toBeInstanceOf(WorkspaceLockTimeoutError);
    fs.writeFileSync(release, '');
    await install;
    expect((await h.store.runShared(h.workspace, main, 'echo ran')).trim()).toBe('ran');
  });

  // Story: Several agents can run tests at the same time on one repo
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md (runs are shared)
  // Catches: runs serialising behind each other (second run cannot start until the first ends)
  it('runs two commands at the same time', async() => {
    const main = h.workspace.checkoutPath;
    const meet = `d="$1"; touch "$d/$2"; i=0; while [ ! -f "$d/$3" ] && [ $i -lt 100 ]; do sleep 0.05; i=$((i+1)); done; [ -f "$d/$3" ] && echo met`;
    const [a, b] = await Promise.all([
      h.store.runShared(h.workspace, main, meet, [h.tmp, 'one', 'two']),
      h.store.runShared(h.workspace, main, meet, [h.tmp, 'two', 'one']),
    ]);
    expect([a.trim(), b.trim()]).toEqual(['met', 'met']);
  });
});
