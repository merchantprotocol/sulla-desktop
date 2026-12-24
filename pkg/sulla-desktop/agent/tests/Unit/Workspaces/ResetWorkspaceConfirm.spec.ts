// SPDX-License-Identifier: GPL-2.0-or-later
import '../../Support/TestHomeEnv';
import { describe, expect, it, vi } from 'vitest';

import { ResetWorkspaceWorker } from '@pkg/agent/tools/workspaces/reset_workspace';

function worker(reset = vi.fn(async() => ({ repo: 'acme/widgets', restored: ['b'], rescued: [], attachedJobs: [], durationMs: 5 }))) {
  const list = vi.fn(async() => [{ jobId: 'j1', branch: 'feat/x' }]);
  const factory = { services: () => ({ leases: { list }, reset: { reset } }) } as any;
  return { tool: new ResetWorkspaceWorker(factory) as any, reset, list };
}

describe('workspaces/reset_workspace', () => {
  // Story: no lost work, fail closed: a reset never runs unless the caller says confirm:true
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md
  // Catches: an agent wiping a shared workspace (and running writers) without explicit confirmation
  it.each([undefined, false, 'true', 1])('does not reset when confirm is %s, and lists attached writers', async(confirm) => {
    const { tool, reset } = worker();
    const res = await tool._validatedCall({ repo: 'acme/widgets', confirm });
    expect(res.successBoolean).toBe(false);
    expect(reset).not.toHaveBeenCalled();
    expect(res.result).toMatchObject({ reset: false, attached: [{ jobId: 'j1', branch: 'feat/x' }] });
  });

  it('still refuses without confirm when the attached list cannot be read', async() => {
    const { tool, reset, list } = worker();
    list.mockRejectedValueOnce(new Error('lock busy'));
    const res = await tool._validatedCall({ repo: 'acme/widgets' });
    expect(res.successBoolean).toBe(false);
    expect(reset).not.toHaveBeenCalled();
  });

  it('resets only with confirm:true and reports what was restored', async() => {
    const { tool, reset } = worker();
    const res = await tool._validatedCall({ repo: 'acme/widgets', confirm: true });
    expect(reset).toHaveBeenCalledWith('acme/widgets');
    expect(res.successBoolean).toBe(true);
    expect(res.result).toMatchObject({ reset: true, restored: ['b'] });
  });

  it('rejects an invalid repo without touching services', async() => {
    const { tool, reset } = worker();
    const res = await tool._validatedCall({ repo: '../../etc', confirm: true });
    expect(res.successBoolean).toBe(false);
    expect(reset).not.toHaveBeenCalled();
  });
});
