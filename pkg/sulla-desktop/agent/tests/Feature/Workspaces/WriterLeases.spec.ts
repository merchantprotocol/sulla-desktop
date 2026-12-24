// SPDX-License-Identifier: GPL-2.0-or-later
// Real shell scripts (git, flock) against a temp repo; see Support/LocalWorkspaceHarness.
import fs from 'node:fs';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { BranchWriterBusyError } from '@pkg/agent/services/workspaces/SharedWorkspaceErrors';
import { LocalWorkspaceHarness } from '../../Support/LocalWorkspaceHarness';

let h: LocalWorkspaceHarness;
beforeEach(async() => { h = new LocalWorkspaceHarness(); await h.createWorkspace() });
afterEach(async() => { await h.cleanup() });

describe('one writer per branch', () => {
  // Story: Two agents never edit the same branch at once, so one cannot overwrite the other's work
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md (one writer per branch)
  // Catches: a second live job being handed the branch's writer lease / worktree
  it('refuses a second live job and leaves the first job as the writer', async() => {
    h.alive.add('job-a'); h.alive.add('job-b');
    await h.worktrees.attach(h.workspace, 'feat/x', 'job-a');
    await expect(h.worktrees.attach(h.workspace, 'feat/x', 'job-b')).rejects.toBeInstanceOf(BranchWriterBusyError);
    expect((await h.leases.holder(h.layout, 'feat/x'))?.jobId).toBe('job-a');
  });

  // Story: A crashed or finished job never blocks its branch forever
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md (takeover only when absent or holder dead)
  // Catches: a dead holder's lease still refusing every new writer
  it('lets a new job take over a dead holder\'s lease, and clears its stale git lock', async() => {
    h.alive.add('job-a');
    const first = await h.worktrees.attach(h.workspace, 'feat/x', 'job-a');
    const gitDir = h.p(await h.git(h.p(first.path), 'rev-parse', '--absolute-git-dir'));
    const stale = `${ gitDir }/index.lock`;
    fs.writeFileSync(stale, '');
    const old = new Date(Date.now() - 10 * 60_000);
    fs.utimesSync(stale, old, old);
    h.alive.delete('job-a');
    h.alive.add('job-b');
    await h.worktrees.attach(h.workspace, 'feat/x', 'job-b');
    expect((await h.leases.holder(h.layout, 'feat/x'))?.jobId).toBe('job-b');
    expect(fs.existsSync(stale)).toBe(false);
  });

  // Story: A job that resumes its own branch never breaks its own in-flight commit
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md (re-acquiring your own lease never deletes live git locks)
  // Catches: re-attach deleting index.lock / HEAD.lock while the job's own git is mid-commit
  it('keeps its own live git locks when the same job re-attaches', async() => {
    h.alive.add('job-a');
    const first = await h.worktrees.attach(h.workspace, 'feat/x', 'job-a');
    const gitDir = h.p(await h.git(h.p(first.path), 'rev-parse', '--absolute-git-dir'));
    const old = new Date(Date.now() - 10 * 60_000);
    for (const name of ['index.lock', 'HEAD.lock']) {
      fs.writeFileSync(`${ gitDir }/${ name }`, '');
      fs.utimesSync(`${ gitDir }/${ name }`, old, old);
    }
    await h.worktrees.attach(h.workspace, 'feat/x', 'job-a');
    expect(fs.existsSync(`${ gitDir }/index.lock`)).toBe(true);
    expect(fs.existsSync(`${ gitDir }/HEAD.lock`)).toBe(true);
    expect((await h.leases.holder(h.layout, 'feat/x'))?.jobId).toBe('job-a');
  });
});
