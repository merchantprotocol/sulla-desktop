// SPDX-License-Identifier: GPL-2.0-or-later
import { execFileSync } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';

import { BranchTestRunner } from '@pkg/agent/services/workspaces/BranchTestRunner';
import { SharedWorkspaceLayout } from '@pkg/agent/services/workspaces/SharedWorkspaceLayout';
import type { AttachedWorktree, SharedWorkspace } from '@pkg/agent/services/workspaces/SharedWorkspaceTypes';

const layout = SharedWorkspaceLayout.forRepo('acme/widgets');
const workspace: SharedWorkspace = { repo: layout.repo, containerName: layout.containerName, checkoutPath: layout.checkoutPath, storeVolume: 'v' };
const header = (exit: number, size: number, elapsed: number, state = 'abc 1 2') =>
  `__SULLA_BRANCH_TEST__ exit=${ exit } size=${ size } elapsed=${ elapsed }\n__SULLA_BRANCH_TEST__ before=${ state }\n__SULLA_BRANCH_TEST__ after=${ state }\n__SULLA_BRANCH_TEST__ output\n`;

function harness(runShared: (...a: any[]) => Promise<string>, readOnly = true) {
  const attachReadOnly = vi.fn(async(_w: SharedWorkspace, branch: string): Promise<AttachedWorktree> =>
    ({ workspace, branch, path: readOnly ? layout.readOnlyWorktreePath(branch) : layout.worktreePath(branch), readOnly }));
  const detachReadOnly = vi.fn(async() => true);
  const runner = new BranchTestRunner({
    registry: { ensure: async() => workspace } as any,
    worktrees: { attachReadOnly, detachReadOnly } as any,
    store: { runShared } as any,
  });
  return { runner, attachReadOnly, detachReadOnly };
}

describe('BranchTestRunner (agents run a worker branch\'s tests without pushing)', () => {
  // Story: One writer per branch / shared workspaces: a test run reads the branch and never removes or writes the writer's worktree
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md
  // Catches: a test run reporting the wrong exit code/pass state, or flagging tree changes wrongly
  it('reports pass/fail from the command exit code and the output tail', async() => {
    const { runner } = harness(async() => header(1, 5, 0) + 'boom\n');
    const report = await runner.run({ repo: 'acme/widgets', branch: 'feat/x', command: 'yarn test' });
    expect(report).toMatchObject({ exitCode: 1, passed: false, timedOut: false, outputTail: 'boom\n', outputTruncated: false, worktreeChanged: false, source: 'pushed-branch', detached: true });
  });

  // Story: no lost work: a run that wrote into a worker's tree is surfaced, a timeout is told apart from a killed command
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md
  // Catches: 124/137 at the deadline not reported as timedOut, early 137 (OOM) wrongly reported as timeout
  it.each([[124, 600, true], [137, 600, true], [137, 3, false], [124, 1, false]])('exit %i after %is: timedOut=%s', async(code, elapsed, timedOut) => {
    const { runner } = harness(async() => header(code, 0, elapsed));
    const report = await runner.run({ repo: 'acme/widgets', branch: 'b', command: 'x', timeoutSeconds: 600 });
    expect(report.timedOut).toBe(timedOut);
    expect(report.timeoutSeconds).toBe(600);
  });

  it('flags a command that changed the worktree and truncates the tail', async() => {
    const out = `__SULLA_BRANCH_TEST__ exit=0 size=99999 elapsed=1\n__SULLA_BRANCH_TEST__ before=h 1\n__SULLA_BRANCH_TEST__ after=h 2\n__SULLA_BRANCH_TEST__ output\ntail`;
    const { runner } = harness(async() => out);
    const report = await runner.run({ repo: 'acme/widgets', branch: 'b', command: 'x' });
    expect(report).toMatchObject({ worktreeChanged: true, outputTruncated: true, outputBytes: 99999, passed: true });
  });

  it('rejects empty commands, bad branches and bad timeouts, and clamps the timeout', async() => {
    const { runner, attachReadOnly } = harness(async() => header(0, 0, 0));
    await expect(runner.run({ repo: 'acme/widgets', branch: 'b', command: '  ' })).rejects.toThrow(/command is required/);
    await expect(runner.run({ repo: 'acme/widgets', branch: '-evil', command: 'x' })).rejects.toThrow(/Invalid branch/);
    await expect(runner.run({ repo: 'acme/widgets', branch: 'b', command: 'x', timeoutSeconds: -1 })).rejects.toThrow(/positive/);
    expect(attachReadOnly).not.toHaveBeenCalled();
    expect((await runner.run({ repo: 'acme/widgets', branch: 'b', command: 'x', timeoutSeconds: 999999 })).timeoutSeconds).toBe(25 * 60);
  });

  it('fails clearly when the run script printed no result header', async() => {
    const { runner, detachReadOnly } = harness(async() => 'garbage');
    await expect(runner.run({ repo: 'acme/widgets', branch: 'b', command: 'x' })).rejects.toThrow(/no result header/);
    expect(detachReadOnly).toHaveBeenCalledTimes(1); // still released after a failure
  });

  // Story: shared package store stays correct / no lost work: concurrent runs share one attachment; only the last detaches
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md
  // Catches: first finisher removing the tree under a still-running second run
  it('shares one read-only attachment between concurrent runs and detaches once, after the last', async() => {
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    let order: string[] = [];
    const { runner, attachReadOnly, detachReadOnly } = harness(async(_w, _p, _s, args: string[]) => {
      if (args[0] === 'slow') { await gate; order.push('slow-done'); } else order.push('fast-done');
      return header(0, 0, 0);
    });
    detachReadOnly.mockImplementation(async() => { order.push('detach'); return true; });
    const slow = runner.run({ repo: 'acme/widgets', branch: 'b', command: 'slow' });
    const fast = await runner.run({ repo: 'acme/widgets', branch: 'b', command: 'fast' });
    expect(fast.detached).toBe(false);
    expect(detachReadOnly).not.toHaveBeenCalled();
    release();
    expect((await slow).detached).toBe(true);
    expect(attachReadOnly).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['fast-done', 'slow-done', 'detach']);
  });

  // Story: no lost work: the real run script (not a mock) gives the real exit code, tail and timeout verdict
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md
  // Catches: the shell script breaking the exit-code/timeout/tail contract the parser depends on
  it('the real run script yields exit code, bounded tail and timeout verdict', async() => {
    const tmp = execFileSync('mktemp', ['-d']).toString().trim();
    execFileSync('git', ['init', '-q', tmp]);
    const { runner } = harness(async(_w, cwd, script: string, args: string[]) =>
      execFileSync('sh', ['-c', script, 'x', ...args], { cwd: tmp, encoding: 'utf8' }));
    const ok = await runner.run({ repo: 'acme/widgets', branch: 'b', command: 'echo hello; echo oops >&2; exit 3' });
    expect(ok).toMatchObject({ exitCode: 3, passed: false, timedOut: false, worktreeChanged: false });
    expect(ok.outputTail).toContain('hello');
    expect(ok.outputTail).toContain('oops');
    const dirty = await runner.run({ repo: 'acme/widgets', branch: 'b', command: 'touch newfile' });
    expect(dirty).toMatchObject({ exitCode: 0, passed: true, worktreeChanged: true });
    const slow = await runner.run({ repo: 'acme/widgets', branch: 'b', command: 'sleep 30', timeoutSeconds: 1 });
    expect(slow).toMatchObject({ exitCode: 124, timedOut: true, passed: false });
    execFileSync('rm', ['-rf', tmp]);
  }, 30_000);
});
