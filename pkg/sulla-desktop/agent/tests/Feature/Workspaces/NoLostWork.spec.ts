// SPDX-License-Identifier: GPL-2.0-or-later
// Real git against a temp repo; see Support/LocalWorkspaceHarness.
import fs from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { LocalWorkspaceHarness } from '../../Support/LocalWorkspaceHarness';

let h: LocalWorkspaceHarness;
beforeEach(async() => {
  h = new LocalWorkspaceHarness();
  await h.createWorkspace({ branches: { 'feat/pushed': { 'a.txt': 'a\n' }, 'feat/dirty': { 'b.txt': 'b\n' } } });
  h.alive.add('job-a');
});
afterEach(async() => { await h.cleanup() });

describe('detach never deletes work that GitHub does not have', () => {
  // Story: Finishing a job never throws away the agent's finished-but-unpushed or half-done work
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md (no lost work, fail closed)
  // Catches: detach removing a worktree that has uncommitted files
  it('keeps a worktree with uncommitted changes and frees the lease', async() => {
    const wt = await h.worktrees.attach(h.workspace, 'feat/dirty', 'job-a');
    fs.writeFileSync(path.join(h.p(wt.path), 'scratch.txt'), 'half done\n');
    const [report] = await h.worktrees.detach('job-a');
    expect(report.removed).toBe(false);
    expect(fs.readFileSync(path.join(h.p(wt.path), 'scratch.txt'), 'utf8')).toBe('half done\n');
    expect(await h.leases.holder(h.layout, 'feat/dirty')).toBeUndefined();
  });

  // Story: same as above
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md
  // Catches: detach removing a worktree with commits that were never pushed
  it('keeps a worktree with unpushed commits', async() => {
    const wt = await h.worktrees.attach(h.workspace, 'feat/new', 'job-a');
    fs.writeFileSync(path.join(h.p(wt.path), 'done.txt'), 'finished\n');
    await h.git(h.p(wt.path), 'add', '-A');
    await h.git(h.p(wt.path), 'commit', '--quiet', '-m', 'finished work');
    const [report] = await h.worktrees.detach('job-a');
    expect(report.removed).toBe(false);
    expect(report.localState.unpushedCommits).toBe(1);
    expect(fs.existsSync(path.join(h.p(wt.path), 'done.txt'))).toBe(true);
  });

  // Story: same as above (fail closed)
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md ("uninspectable" work is kept)
  // Catches: a worktree git cannot read being treated as clean and deleted
  it('keeps a worktree it cannot inspect', async() => {
    const wt = await h.worktrees.attach(h.workspace, 'feat/dirty', 'job-a');
    fs.writeFileSync(path.join(h.p(wt.path), 'precious.txt'), 'x\n');
    fs.rmSync(path.join(h.p(wt.path), '.git'));
    const [report] = await h.worktrees.detach('job-a');
    expect(report.removed).toBe(false);
    expect(report.localState.condition).toBe('unknown');
    expect(fs.existsSync(path.join(h.p(wt.path), 'precious.txt'))).toBe(true);
  });

  // Story: Cleanup still happens when nothing would be lost
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md (worktrees cleaned up)
  // Catches: fail-closed logic keeping every worktree forever
  it('removes a clean, fully pushed worktree', async() => {
    const wt = await h.worktrees.attach(h.workspace, 'feat/pushed', 'job-a');
    const [report] = await h.worktrees.detach('job-a');
    expect(report.removed).toBe(true);
    expect(fs.existsSync(h.p(wt.path))).toBe(false);
  });
});

describe('Reset workspace rescues local-only work', () => {
  // Story: "Reset workspace" rebuilds from GitHub without losing local-only branches, stashes or edits
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md (Reset never loses work)
  // Catches: reset wiping an unpushed commit, a local-only branch, a stash, or uncommitted edits
  it('bundles unpushed commits, local-only branches and stashes, and saves uncommitted edits', async() => {
    const dirty = await h.worktrees.attach(h.workspace, 'feat/dirty', 'job-a');
    fs.writeFileSync(path.join(h.p(dirty.path), 'b.txt'), 'edited\n');
    fs.writeFileSync(path.join(h.p(dirty.path), 'untracked.txt'), 'u\n');
    const local = await h.worktrees.attach(h.workspace, 'feat/unpushed', 'job-a');
    fs.writeFileSync(path.join(h.p(local.path), 'c.txt'), 'c\n');
    await h.git(h.p(local.path), 'add', '-A');
    await h.git(h.p(local.path), 'commit', '--quiet', '-m', 'local only');

    const main = h.p(h.workspace.checkoutPath);
    const base = await h.git(main, 'rev-parse', 'origin/main');
    fs.writeFileSync(path.join(main, 'app.txt'), 'stashed\n');
    await h.git(main, 'stash', 'push', '--quiet', '-m', 'wip');
    const tree = await h.git(main, 'rev-parse', `${ base }^{tree}`);
    const orphanCommit = await h.git(main, 'commit-tree', tree, '-p', base, '-m', 'orphan');
    await h.git(main, 'branch', 'feat/orphan', orphanCommit);

    const report = await h.reset.reset('acme/widgets');

    const byBranch = (name: string) => report.rescued.find(item => item.branch === name);
    expect(fs.readFileSync(h.p(byBranch('feat/dirty')!.patchPath!), 'utf8')).toContain('+edited');
    expect(byBranch('feat/dirty')!.untrackedPath).toBeTruthy();
    expect(byBranch('feat/unpushed')!.bundlePath).toBeTruthy();
    const bundleHeads = await h.exec(['git', 'bundle', 'list-heads', h.p(byBranch('feat/unpushed')!.bundlePath!)]);
    expect(bundleHeads).toContain('refs/heads/feat/unpushed');
    expect(byBranch('feat/orphan')?.kind).toBe('branch');
    expect(report.rescued.some(item => item.kind === 'stash')).toBe(true);
    const refsBundle = report.rescued.find(item => item.kind === 'branch')!.bundlePath!;
    expect(await h.exec(['git', 'bundle', 'list-heads', h.p(refsBundle)])).toContain('refs/heads/feat/orphan');
    // Branches that exist on GitHub come back; the writer's lease survives the reset.
    expect(report.restored).toContain('feat/dirty');
    expect((await h.leases.holder(h.layout, 'feat/dirty'))?.jobId).toBe('job-a');
  });
});
