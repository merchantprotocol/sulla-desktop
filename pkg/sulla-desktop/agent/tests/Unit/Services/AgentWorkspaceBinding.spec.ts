// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import { AgentWorkspaceBinder } from '../../../services/AgentWorkspaceBinding';
import { GUEST_CONVERSATIONS_ROOT, seedGitWorktreeIntoGuest, seedGitWorktreeIntoStableGuest } from '../../../services/GuestRuntimeTransport';

vi.mock('electron', () => ({ default: { app: { getVersion: () => 'test' } } }));

const operations = () => ({
  createEphemeral: vi.fn((jobKey: string) => Promise.resolve(`/runtime/agents/${ jobKey }-random`)),
  seedEphemeral:   vi.fn((_source: string, jobKey: string) => Promise.resolve(`/runtime/agents/${ jobKey }-seeded`)),
  prepareStableSource: vi.fn(() => Promise.resolve()),
  seedStable:      vi.fn((_source: string, stable: string) => Promise.resolve(stable)),
});

describe('legacy VM worktree seed transports (S1: only Sulla Files is a writable host mount)', () => {
  // risk: data isolation — a VM /mnt/worktrees checkout must never be cloned into
  // VM-backed conversation storage or bound into a worker; both entry points fail closed.
  it('refuses the stable conversation-workspace seed from a VM worktree', async() => {
    await expect(seedGitWorktreeIntoStableGuest('/mnt/worktrees/repo', `${ GUEST_CONVERSATIONS_ROOT }/task/workspace`, undefined, { image: 'seed-fixture' }))
      .rejects.toThrow('Legacy /mnt/worktrees seed transport is unsupported');
  });

  it('refuses the ephemeral VM workspace seed from a VM worktree', async() => {
    await expect(seedGitWorktreeIntoGuest('/mnt/worktrees/repo', 'job-1-0'))
      .rejects.toThrow('Legacy /mnt/worktrees seed transport is unsupported');
  });
});

describe('AgentWorkspaceBinder', () => {
  it('initializes an explicit seed inside the stable delegated workspace', async() => {
    // risk: every wake clones the seed into a new random workspace and loses prior edits.
    const ports = operations();
    const result = await AgentWorkspaceBinder.bind({ jobKey: 'job-1-0', source: '/mnt/worktrees/repo', stableWorkspace: '/runtime/conversations/key/workspace' }, ports);

    expect(result).toBe('/runtime/conversations/key/workspace');
    expect(ports.prepareStableSource).toHaveBeenCalledOnce();
    expect(ports.seedStable).toHaveBeenCalledWith('/mnt/worktrees/repo', '/runtime/conversations/key/workspace', undefined);
    expect(ports.seedEphemeral).not.toHaveBeenCalled();
  });

  it('reopens an unseeded stable workspace without allocating another directory', async() => {
    const ports = operations();
    expect(await AgentWorkspaceBinder.bind({ jobKey: 'job-1-0', stableWorkspace: '/runtime/conversations/key/workspace' }, ports))
      .toBe('/runtime/conversations/key/workspace');
    expect(ports.createEphemeral).not.toHaveBeenCalled();
    expect(ports.prepareStableSource).not.toHaveBeenCalled();
  });

  it('retains the legacy ephemeral behavior only for a lifecycle without a persistence key', async() => {
    const ports = operations();
    expect(await AgentWorkspaceBinder.bind({ jobKey: 'job-1-0', source: '/mnt/worktrees/repo' }, ports))
      .toBe('/runtime/agents/job-1-0-seeded');
    expect(ports.seedEphemeral).toHaveBeenCalledOnce();
    expect(ports.prepareStableSource).not.toHaveBeenCalled();
  });

  it('allocates ordinary ephemeral workspaces when stable source preparation is unavailable', async() => {
    const ports = operations();
    ports.prepareStableSource.mockRejectedValue(new Error('worktree root unavailable'));
    await expect(AgentWorkspaceBinder.bind({ jobKey: 'chat-1-0' }, ports)).resolves.toBe('/runtime/agents/chat-1-0-random');
    expect(ports.prepareStableSource).not.toHaveBeenCalled();
  });
});
