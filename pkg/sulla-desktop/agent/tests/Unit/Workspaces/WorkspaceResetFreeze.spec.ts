// SPDX-License-Identifier: GPL-2.0-or-later
import '../../Support/TestHomeEnv';
import { describe, expect, it, vi } from 'vitest';

import { WorkspaceResetGate } from '@pkg/agent/services/workspaces/WorkspaceConcurrency';
import { SharedWorkspaceLayout } from '@pkg/agent/services/workspaces/SharedWorkspaceLayout';
import { WorkspaceReset } from '@pkg/agent/services/workspaces/WorkspaceReset';

const REPO = 'acme/widgets';
const layout = SharedWorkspaceLayout.forRepo(REPO);

/** A workspace whose single worktree turns dirty only after the sessions were frozen (i.e. a session wrote during the reset). */
function build(opts: { freezeFails?: boolean; wipeFails?: boolean; thawFails?: boolean } = {}) {
  const order: string[] = [];
  let frozen = false;
  const guestScript = vi.fn(async(label: string, _script: string, args: string[] = [], _opts?: unknown) => {
    order.push(label);
    if (label === 'sulla-ws-reset-freeze') {
      if (opts.freezeFails) throw new Error('No such container');
      frozen = true;
    }
    if (label === 'sulla-ws-reset-wipe' && opts.wipeFails) throw new Error('disk busy');
    if (label === 'sulla-ws-reset-thaw' && opts.thawFails) throw new Error('container gone');
    return '';
  });
  const script = vi.fn(async(_c: string, label: string) => {
    order.push(label);
    return label === 'sulla-ws-rescue' ? 'bundle\npatch\n' : '';
  });
  const shell = { script, guestScript, containerRun: vi.fn(async() => '') };
  const workspace = { checkoutPath: `${ layout.root }/main` } as any;
  const registry = {
    resolveImage: vi.fn(async() => 'sulla-tools:test'),
    describe: vi.fn(() => workspace),
    invalidate: vi.fn(),
    ensureDuringReset: vi.fn(async() => workspace),
  };
  const worktrees = {
    listWorktrees: vi.fn(async() => { order.push('list'); return [{ branch: 'sulla/job1-t0', path: `${ layout.root }/wt/sulla-job1-t0` }] }),
    // Clean before the freeze, dirty with an unpushed commit after: the snapshot must see the later state.
    localState: vi.fn(async(_w: unknown, branch: string, path: string) => {
      order.push('state');
      return frozen
        ? { branch, path, unpushedCommits: 1, dirty: true, condition: 'inspected' as const }
        : { branch, path, unpushedCommits: 0, dirty: false, condition: 'inspected' as const };
    }),
    holdsLocalWork: vi.fn((s: any) => s.dirty || s.unpushedCommits > 0 || s.condition !== 'inspected'),
    restore: vi.fn(async() => true),
  };
  const leases = { list: vi.fn(async() => []) };
  const gate = new WorkspaceResetGate();
  const reset = new WorkspaceReset({ shell, registry, worktrees, leases, gate } as any);
  return { order, guestScript, script, worktrees, gate, reset };
}

describe('WorkspaceReset freezes attached sessions before it rescues', () => {
  // Story: Resetting a workspace never loses what a running agent committed or edited while the reset was in progress
  // Asked: 2026-12-24 · Source: Coding Manager brief, #4648 (reset freezes sessions before the rescue snapshot)
  // Catches: the rescue snapshot being taken while sessions still run, so later commits/edits are wiped with the container
  it('freezes first under ensure.lock + git.lock, then inspects worktrees', async() => {
    const t = build();
    await t.reset.reset(REPO);
    expect(t.order[0]).toBe('sulla-ws-reset-freeze');
    expect(t.order.indexOf('sulla-ws-reset-freeze')).toBeLessThan(t.order.indexOf('list'));
    expect(t.order.indexOf('sulla-ws-reset-freeze')).toBeLessThan(t.order.indexOf('state'));
    const call = t.guestScript.mock.calls.find(c => c[0] === 'sulla-ws-reset-freeze')!;
    expect(call[2]).toEqual([layout.containerName, 'STOP']);
    expect((call[3] as any).lock).toEqual([layout.ensureLock, layout.gitLock].map(path => expect.objectContaining({ path, mode: 'exclusive' })));
  });

  // Story: same as above
  // Catches: work done by a session between reset start and freeze being missed by the rescue
  it('rescues the state as of the freeze (a worktree that went dirty with a commit)', async() => {
    const t = build();
    const report = await t.reset.reset(REPO);
    expect(report.rescued).toHaveLength(1);
    expect(report.rescued[0]).toMatchObject({ branch: 'sulla/job1-t0', kind: 'worktree', unpushedCommits: 1, dirty: true, restored: true });
    expect(report.rescued[0].bundlePath).toContain('.bundle');
    expect(report.rescued[0].patchPath).toContain('.patch');
    expect(t.order.indexOf('sulla-ws-rescue')).toBeGreaterThan(t.order.indexOf('sulla-ws-reset-freeze'));
    expect(t.order.indexOf('sulla-ws-reset-wipe')).toBeGreaterThan(t.order.indexOf('sulla-ws-rescue'));
  });

  // Story: Reset of a workspace whose container is gone still keeps all local work
  // Asked: 2026-12-24 · Source: Coding Manager brief, #4648
  // Catches: a failed freeze falling through to the wipe and deleting the checkout
  it('moves the workspace aside and does not wipe when the freeze fails', async() => {
    const t = build({ freezeFails: true });
    const report = await t.reset.reset(REPO);
    expect(report.preservedRoot).toContain(layout.rescueDir);
    expect(t.order).toContain('sulla-ws-reset-preserve');
    expect(t.order).not.toContain('sulla-ws-reset-wipe');
    expect(t.order).not.toContain('sulla-ws-reset-thaw');
    expect(t.gate.isResetting(REPO)).toBe(false);
  });

  // Story: A reset that fails to wipe leaves the agents running, not frozen forever
  // Asked: 2026-12-24 · Source: Coding Manager brief, #4648 (thaw on wipe failure)
  // Catches: sessions stuck in SIGSTOP after a failed reset; the real error being hidden; the gate staying closed
  it('thaws the sessions, rethrows the wipe error and reopens the gate when the wipe fails', async() => {
    const t = build({ wipeFails: true });
    await expect(t.reset.reset(REPO)).rejects.toThrow('disk busy');
    const thaw = t.guestScript.mock.calls.find(c => c[0] === 'sulla-ws-reset-thaw')!;
    expect(thaw[2]).toEqual([layout.containerName, 'CONT']);
    expect(t.order.indexOf('sulla-ws-reset-thaw')).toBeGreaterThan(t.order.indexOf('sulla-ws-reset-wipe'));
    expect(t.gate.isResetting(REPO)).toBe(false);
  });

  // Story: same as above
  // Catches: a failing thaw replacing the wipe error the user needs to see
  it('still surfaces the wipe error when the thaw itself fails', async() => {
    const t = build({ wipeFails: true, thawFails: true });
    await expect(t.reset.reset(REPO)).rejects.toThrow('disk busy');
    expect(t.gate.isResetting(REPO)).toBe(false);
  });
});
