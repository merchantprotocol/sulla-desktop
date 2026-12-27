// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it, vi } from 'vitest';

import { BranchWorktreeManager } from '@pkg/agent/services/workspaces/BranchWorktreeManager';
import { SharedWorkspaceLayout } from '@pkg/agent/services/workspaces/SharedWorkspaceLayout';
import type { SharedWorkspace } from '@pkg/agent/services/workspaces/SharedWorkspaceTypes';

const layout = SharedWorkspaceLayout.forRepo('acme/widgets');
const workspace: SharedWorkspace = { repo: layout.repo, containerName: layout.containerName, checkoutPath: layout.checkoutPath, storeVolume: 'v' };

function manager() {
  const script = vi.fn(async() => '');
  const withReader = vi.fn(async(_repo: string, fn: () => Promise<unknown>) => fn());
  const mgr = new BranchWorktreeManager({ shell: { script } as any, gate: { withReader } as any } as any);
  return { mgr, script };
}

describe('BranchWorktreeManager.detachReadOnly', () => {
  // Story: no lost work / one writer per branch: ending a reader attach never removes a writer's worktree
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md
  // Catches: detach deleting a writer's worktree (and its unpushed work), or a path outside wt-ro
  it('never touches the writer worktree, a path outside wt-ro, or a non-read-only attach', async() => {
    const { mgr, script } = manager();
    const writer = { workspace, branch: 'b', path: layout.worktreePath('b'), readOnly: false };
    expect(await mgr.detachReadOnly(writer)).toBe(false);
    expect(await mgr.detachReadOnly({ ...writer, readOnly: true })).toBe(false); // flagged read-only but at the writer path
    expect(await mgr.detachReadOnly({ ...writer, path: '/etc', readOnly: true })).toBe(false);
    expect(script).not.toHaveBeenCalled();
  });

  it('removes only the detached wt-ro tree for a read-only attach', async() => {
    const { mgr, script } = manager();
    const ro = layout.readOnlyWorktreePath('b');
    expect(await mgr.detachReadOnly({ workspace, branch: 'b', path: ro, readOnly: true })).toBe(true);
    expect(script).toHaveBeenCalledTimes(1);
    const call = script.mock.calls[0] as any[];
    expect(call[3]).toEqual([layout.checkoutPath, ro]);
  });
});
