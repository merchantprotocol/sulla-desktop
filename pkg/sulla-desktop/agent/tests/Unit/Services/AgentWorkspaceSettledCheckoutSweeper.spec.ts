// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { execFile, execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AgentContainerExecPort } from '../../../services/AgentWorkspaceGitStateRecorder';
import { AgentWorkspaceSettledCheckoutSweeper } from '../../../services/AgentWorkspaceSettledCheckoutSweeper';

// Story: When a worker's task completes, the runtime deletes its fully pushed clones from the container workspace, and never deletes anything that holds unpushed work
// Asked: 2026-12-28 · Source: PO brief to the bug sweep ("workers can't remove their own workspace, clones linger"), PR #4715
// Catches: pushed clones lingering until the 24 h prune, or (worse) a clone with dirty/untracked/unpushed/stashed work being deleted
// Real git repos in a temp dir; the "container" is a local sh. No network, no containers.

const run = promisify(execFile);
const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env: GIT_ENV, stdio: ['ignore', 'pipe', 'pipe'] }).toString();

/** Runs the sweeper's argv locally, as `docker exec` would inside the container. */
class LocalExec implements AgentContainerExecPort {
  readonly calls: string[][] = [];
  async exec(_container: string, args: string[], _timeoutMs: number): Promise<string> {
    this.calls.push(args);
    return (await run(args[0], args.slice(1), { env: GIT_ENV, maxBuffer: 10 * 1024 * 1024 })).stdout;
  }
}

const logger = { info: vi.fn(), warn: vi.fn() };
let base: string;
let remote: string;

beforeAll(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sweep-spec-')));
  remote = path.join(base, 'remote.git');
  git(base, 'init', '-q', '--bare', '-b', 'main', remote);
  const seed = path.join(base, 'seed');
  fs.mkdirSync(seed);
  git(seed, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(seed, 'a.txt'), 'one\n');
  git(seed, 'add', '.'); git(seed, 'commit', '-q', '-m', 'seed');
  git(seed, 'push', '-q', remote, 'main');
});
afterAll(() => { fs.rmSync(base, { recursive: true, force: true }) });

let counter = 0;
/** A fresh workspace root with a clone of the remote at `<root>/<name>`. */
function workspace(...names: string[]) {
  const root = path.join(base, `ws${ ++counter }`);
  fs.mkdirSync(root);
  for (const name of names) git(root, 'clone', '-q', remote, name);
  return root;
}
const sweep = (root: string, exec = new LocalExec()) => new AgentWorkspaceSettledCheckoutSweeper(exec, logger).sweep({ containerName: 'c', workspaceRoot: root });

describe('AgentWorkspaceSettledCheckoutSweeper on a completed task', () => {
  it('removes a clean, fully pushed checkout', async() => {
    const root = workspace('clean');
    const result = await sweep(root);
    expect(result.error).toBeNull();
    expect(result.removed).toEqual([path.join(root, 'clean')]);
    expect(fs.existsSync(path.join(root, 'clean'))).toBe(false);
    expect(fs.existsSync(root)).toBe(true); // the workspace root itself is never removed
  });

  it('keeps checkouts with uncommitted changes, untracked files, local-only commits or a stash', async() => {
    const root = workspace('dirty', 'untracked', 'ahead', 'stashed', 'clean');
    fs.appendFileSync(path.join(root, 'dirty', 'a.txt'), 'edit\n');
    fs.writeFileSync(path.join(root, 'untracked', 'new.txt'), 'x\n');
    fs.writeFileSync(path.join(root, 'ahead', 'b.txt'), 'x\n');
    git(path.join(root, 'ahead'), 'add', '.'); git(path.join(root, 'ahead'), 'commit', '-q', '-m', 'local only');
    fs.appendFileSync(path.join(root, 'stashed', 'a.txt'), 'wip\n');
    git(path.join(root, 'stashed'), 'stash', 'push', '-q');

    const result = await sweep(root);

    expect(result.removed).toEqual([path.join(root, 'clean')]);
    for (const name of ['dirty', 'untracked', 'ahead', 'stashed']) expect(fs.existsSync(path.join(root, name, '.git')), name).toBe(true);
    expect(fs.readFileSync(path.join(root, 'dirty', 'a.txt'), 'utf8')).toContain('edit');
    expect(fs.existsSync(path.join(root, 'untracked', 'new.txt'))).toBe(true);
  });

  it('keeps a clean checkout that contains a dirty nested clone', async() => {
    const root = workspace('outer');
    const inner = path.join(root, 'outer', 'inner');
    git(path.join(root, 'outer'), 'clone', '-q', remote, 'inner');
    fs.appendFileSync(path.join(inner, 'a.txt'), 'precious\n');
    fs.appendFileSync(path.join(root, 'outer', '.git', 'info', 'exclude'), 'inner/\n'); // the parent ignores it, so it looks clean

    const result = await sweep(root);

    expect(result.removed).toEqual([]);
    expect(fs.readFileSync(path.join(inner, 'a.txt'), 'utf8')).toContain('precious');
  });

  it('removes nothing when the workspace scan did not complete', async() => {
    const root = workspace('clean');
    const exec = new LocalExec();
    const brokenScan: AgentContainerExecPort = { exec: async(container, args, timeout) => { const out = await exec.exec(container, args, timeout); return out.replace(/^D.*$/m, '') } };
    const result = await sweep(root, brokenScan as LocalExec);
    expect(result.removed).toEqual([]);
    expect(result.error).not.toBeNull();
    expect(fs.existsSync(path.join(root, 'clean', '.git'))).toBe(true);
  });

  it('never deletes a path outside the workspace root or reached through a symlink', async() => {
    const root = workspace('real');
    const outside = path.join(workspace('elsewhere'), 'elsewhere');
    fs.symlinkSync(path.join(root, 'real'), path.join(root, 'link'));
    const stdout = (await run('sh', ['-c', AgentWorkspaceSettledCheckoutSweeper.REMOVE_SCRIPT, 'x', root, outside, path.join(root, 'link')], { env: GIT_ENV })).stdout;
    expect(stdout).toContain(`K\t${ outside }`);
    expect(stdout).toContain(`K\t${ path.join(root, 'link') }`);
    expect(stdout).not.toContain('X\t');
    expect(fs.existsSync(path.join(outside, '.git'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'real', '.git'))).toBe(true);
  });

  it('re-checks right before deleting, so work written after the scan is kept', async() => {
    const root = workspace('late');
    const repo = path.join(root, 'late');
    const stdout = (await (async() => {
      fs.writeFileSync(path.join(repo, 'written-after-scan.txt'), 'late work\n');
      return (await run('sh', ['-c', AgentWorkspaceSettledCheckoutSweeper.REMOVE_SCRIPT, 'x', root, repo], { env: GIT_ENV })).stdout;
    })());
    expect(stdout).toContain(`K\t${ repo }`);
    expect(fs.readFileSync(path.join(repo, 'written-after-scan.txt'), 'utf8')).toBe('late work\n');
  });
});

describe('when the sweep runs', () => {
  // Catches: a failed, stopped or cancelled task having its checkouts deleted (nothing was accepted, the clones are the only copy for recovery)
  it('applies only to a task closed as completed', () => {
    const sweeper = new AgentWorkspaceSettledCheckoutSweeper(new LocalExec(), logger);
    expect(sweeper.appliesTo('delegated-job-completed')).toBe(true);
    for (const reason of ['delegated-job-failed', 'delegated-job-stopped', 'delegated-job-cancelled', 'idle-timeout', '']) expect(sweeper.appliesTo(reason), reason).toBe(false);
  });
});

describe('sweep safety for repos that other work depends on (PR #4728)', () => {
  // Story: A worker's finished task never deletes a clean checkout that still owns a linked git worktree, so the work living in that worktree isn't orphaned
  // Asked: 2026-12-28 · Source: PO brief to the bug sweep (bug 4, workspace sweeper), cross-company review finding M1
  // Catches: a clean/pushed repo being removed while `.git/worktrees` still lists a live linked worktree
  it('keeps a clean checkout that owns a linked worktree', async() => {
    const root = workspace('main-repo');
    const repo = path.join(root, 'main-repo');
    const linked = path.join(base, `linked-${ counter }`); // outside the workspace root, still registered in the repo
    git(repo, 'worktree', 'add', '-q', '-b', 'side', linked);

    const result = await sweep(root);

    expect(result.removed).not.toContain(repo);
    expect(fs.existsSync(path.join(repo, '.git', 'worktrees'))).toBe(true);
    expect(fs.existsSync(path.join(linked, '.git'))).toBe(true);
  });

  // Story: A retained repo that holds unsaved work keeps its nested clean checkouts (submodule-style clones) too, so nothing is deleted from inside it
  // Asked: 2026-12-28 · Source: PO brief to the bug sweep (bug 4), review finding M2
  // Catches: a clean nested clone being deleted out from under a dirty parent; and over-correcting by keeping unrelated clean siblings
  it('keeps a clean nested clone inside a dirty parent but still sweeps clean siblings', async() => {
    const root = workspace('parent', 'sibling');
    const parent = path.join(root, 'parent');
    const nested = path.join(parent, 'nested');
    git(parent, 'clone', '-q', remote, 'nested');
    fs.appendFileSync(path.join(parent, '.git', 'info', 'exclude'), 'nested/\n');
    fs.appendFileSync(path.join(parent, 'a.txt'), 'unsaved\n');

    const result = await sweep(root);

    expect(fs.existsSync(path.join(nested, '.git'))).toBe(true);
    expect(fs.readFileSync(path.join(parent, 'a.txt'), 'utf8')).toContain('unsaved');
    expect(result.removed).toEqual([path.join(root, 'sibling')]);
  });

  // Story: Unpushed work buried deep inside a clean checkout is never deleted with it
  // Asked: 2026-12-28 · Source: PO brief to the bug sweep (bug 4), review finding S1
  // Catches: the workspace scan (4 levels deep) missing a nested repo with unpushed commits, so the clean parent is removed
  it('keeps a clean checkout whose nested repo below scan depth has unpushed commits', async() => {
    const root = workspace('outer');
    const outer = path.join(root, 'outer');
    const deepDir = path.join(outer, 'a', 'b', 'c', 'd', 'e');
    fs.mkdirSync(path.dirname(deepDir), { recursive: true });
    git(path.dirname(deepDir), 'clone', '-q', remote, 'e');
    fs.writeFileSync(path.join(deepDir, 'work.txt'), 'x\n');
    git(deepDir, 'add', '.'); git(deepDir, 'commit', '-q', '-m', 'local only');
    fs.appendFileSync(path.join(outer, '.git', 'info', 'exclude'), 'a/\n');

    const result = await sweep(root);

    expect(result.removed).toEqual([]);
    expect(fs.existsSync(path.join(deepDir, 'work.txt'))).toBe(true);
  });

  // Story: Untracked files are never deleted even if the repo's own config hides them from `git status`
  // Asked: 2026-12-28 · Source: PO brief to the bug sweep (bug 4), review finding S1 hardening
  // Catches: `status.showUntrackedFiles=no` in a repo making the re-check see a clean tree and delete real work
  it('keeps a checkout with untracked files even when its config hides untracked files', async() => {
    const root = workspace('quiet');
    const repo = path.join(root, 'quiet');
    git(repo, 'config', 'status.showUntrackedFiles', 'no');
    fs.writeFileSync(path.join(repo, 'precious.txt'), 'x\n');
    // The scan may or may not see the file; the delete-time re-check must keep it either way.
    const stdout = (await run('sh', ['-c', AgentWorkspaceSettledCheckoutSweeper.REMOVE_SCRIPT, 'x', root, repo], { env: GIT_ENV })).stdout;
    expect(stdout).toContain(`K\t${ repo }`);
    expect(fs.readFileSync(path.join(repo, 'precious.txt'), 'utf8')).toBe('x\n');
  });
});
