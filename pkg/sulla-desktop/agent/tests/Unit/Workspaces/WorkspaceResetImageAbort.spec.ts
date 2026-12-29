// SPDX-License-Identifier: GPL-2.0-or-later
import '../../Support/TestHomeEnv';
import { describe, expect, it, vi } from 'vitest';

import { WorkspaceResetImageUnavailableError } from '@pkg/agent/services/workspaces/SharedWorkspaceErrors';
import { WorkspaceResetGate } from '@pkg/agent/services/workspaces/WorkspaceConcurrency';
import { WorkspaceReset } from '@pkg/agent/services/workspaces/WorkspaceReset';

function build(resolveImage: () => Promise<string>) {
  const shell = { script: vi.fn(async() => ''), guestScript: vi.fn(async() => ''), containerRun: vi.fn(async() => '') };
  const workspace = { checkoutPath: '/x/main' } as any;
  const registry = {
    resolveImage:      vi.fn(resolveImage),
    describe:          vi.fn(() => workspace),
    invalidate:        vi.fn(),
    ensureDuringReset: vi.fn(async() => workspace),
  };
  const worktrees = {
    listWorktrees: vi.fn(async() => []),
    localState:    vi.fn(),
    holdsLocalWork: vi.fn(() => false),
    restore:       vi.fn(async() => true),
  };
  const leases = { list: vi.fn(async() => []) };
  const gate = new WorkspaceResetGate();
  const reset = new WorkspaceReset({ shell, registry, worktrees, leases, gate } as any);
  return { shell, registry, worktrees, leases, gate, reset };
}

describe('WorkspaceReset checks the agent image first', () => {
  // Story: no lost work, fail closed: a reset never wipes a workspace it cannot rebuild
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md (Reset never loses work)
  // Catches: reset removing/wiping the container and checkout, then failing to rebuild because the image is missing
  it('aborts with WorkspaceResetImageUnavailableError and touches nothing', async() => {
    const t = build(async() => { throw new Error('image not pulled') });
    const err = await t.reset.reset('acme/widgets').catch(e => e);
    expect(err).toBeInstanceOf(WorkspaceResetImageUnavailableError);
    expect(String(err.message)).toContain('image not pulled');
    expect(t.shell.script).not.toHaveBeenCalled();
    expect(t.shell.guestScript).not.toHaveBeenCalled();
    expect(t.shell.containerRun).not.toHaveBeenCalled();
    expect(t.registry.ensureDuringReset).not.toHaveBeenCalled();
    expect(t.worktrees.restore).not.toHaveBeenCalled();
  });

  // Story: same as above
  // Catches: the gate staying closed after an aborted reset, hanging every later attach/ensure
  it('reopens the gate after the abort', async() => {
    const t = build(async() => { throw new Error('nope') });
    await expect(t.reset.reset('acme/widgets')).rejects.toBeInstanceOf(WorkspaceResetImageUnavailableError);
    expect(t.gate.isResetting('acme/widgets')).toBe(false);
  });

  // Story: same as above
  // Catches: the pre-check blocking a healthy reset
  it('still wipes and rebuilds when the image resolves', async() => {
    const t = build(async() => 'sulla-tools:test');
    const report = await t.reset.reset('acme/widgets');
    expect(report.repo).toBe('acme/widgets');
    expect(t.shell.guestScript).toHaveBeenCalledWith('sulla-ws-reset-wipe', expect.any(String), expect.any(Array), expect.anything());
    expect(t.registry.ensureDuringReset).toHaveBeenCalled();
    expect(t.gate.isResetting('acme/widgets')).toBe(false);
  });
});
