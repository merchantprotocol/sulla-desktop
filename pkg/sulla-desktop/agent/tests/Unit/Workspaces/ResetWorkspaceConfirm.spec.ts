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
    tool.setState({ metadata: { agentId: 'coding-manager' } });
    const res = await tool._validatedCall({ repo: 'acme/widgets', confirm: true });
    expect(reset).toHaveBeenCalledWith('acme/widgets');
    expect(res.successBoolean).toBe(true);
    expect(res.result).toMatchObject({ reset: true, restored: ['b'] });
  });

  // Story: no lost work: only manager agents may confirm a reset (it stops every attached writer); anyone may preview
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md
  // Catches: a worker agent (or an unidentified caller) wiping a shared workspace
  it.each([undefined, { agentId: 'sonnet-worker' }, { wsChannel: 'codex-sol-worker' }])('refuses confirm:true from non-manager caller %j', async(metadata) => {
    const { tool, reset } = worker();
    tool.setState({ metadata });
    const res = await tool._validatedCall({ repo: 'acme/widgets', confirm: true });
    expect(res.successBoolean).toBe(false);
    expect(reset).not.toHaveBeenCalled();
  });

  it.each(['coding-manager', 'director', 'account-manager', 'project-manager'])('allows confirm:true from manager %s', async(agentId) => {
    const { tool, reset } = worker();
    tool.setState({ metadata: { agentId } });
    const res = await tool._validatedCall({ repo: 'acme/widgets', confirm: true });
    expect(res.successBoolean).toBe(true);
    expect(reset).toHaveBeenCalledTimes(1);
  });

  it('rejects an invalid repo without touching services', async() => {
    const { tool, reset } = worker();
    const res = await tool._validatedCall({ repo: '../../etc', confirm: true });
    expect(res.successBoolean).toBe(false);
    expect(reset).not.toHaveBeenCalled();
  });
});
