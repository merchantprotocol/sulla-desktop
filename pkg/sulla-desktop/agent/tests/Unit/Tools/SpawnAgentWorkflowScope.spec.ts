// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  productOwnerDelegationScope: vi.fn(),
  productOwnerDelegation:      vi.fn(),
  createJob:                   vi.fn(),
}));

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false }, safeStorage: {} }));
vi.mock('../../../services/AgentLaunchPauseService', () => ({
  agentLaunchPauseService: { isPaused: vi.fn(async() => false) },
}));
vi.mock('../../../services/ProductOwnerWorkflow', () => ({
  productOwnerWorkflow: {
    productOwnerDelegationScope: mocks.productOwnerDelegationScope,
    productOwnerDelegation:      mocks.productOwnerDelegation,
  },
}));
vi.mock('../../../tools/agents/jobRegistry', async(importOriginal) => {
  const actual = await importOriginal<typeof import('../../../tools/agents/jobRegistry')>();
  return { ...actual, createJob: mocks.createJob };
});
vi.mock('../../../services/AgentDefinitionService', () => ({
  agentDefinitionService: { findBySlug: vi.fn(async() => undefined) },
}));
vi.mock('../../../database/models/AgentDelegationModel', async(importOriginal) => {
  const actual = await importOriginal<typeof import('../../../database/models/AgentDelegationModel')>();
  return {
    ...actual,
    safeStartDelegation:  vi.fn(async() => undefined),
    safeRejectDelegation: vi.fn(async() => undefined),
  };
});

import { SpawnAgentWorker } from '../../../tools/agents/spawn_agent';

class SpawnTestHarness extends SpawnAgentWorker {
  name = 'spawn_agent';
  schemaDef: any = { tasks: { type: 'array', items: { type: 'any' } } };

  run(metadata: Record<string, unknown>, input: unknown) {
    this.setState({ metadata, messages: [] } as any);
    return (this as any)._validatedCall(input);
  }
}

describe('spawn_agent workflowStep fail-closed guard', () => {
  // risk: omitting agentId with workflowStep='acceptance' when workflowScope is undefined silently cleared workflowStep and routed to the caller channel (same vendor).
  it('fails closed when workflowStep is set and productOwnerDelegationScope returns undefined', async() => {
    mocks.productOwnerDelegationScope.mockResolvedValueOnce(undefined);
    const harness = new SpawnTestHarness();
    const res = await harness.run(
      { threadId: 'thread_1', wsChannel: 'sulla-desktop', agentId: 'sulla-desktop' },
      { tasks: [{ prompt: 'run acceptance checks', workflowStep: 'acceptance' }] },
    );

    expect(res.successBoolean).toBe(false);
    expect(res.responseString).toContain('Cannot route workflowStep "acceptance" without an active Product Owner workflow scope.');
    expect(mocks.productOwnerDelegation).not.toHaveBeenCalled();
    expect(mocks.createJob).not.toHaveBeenCalled();
  });

  it('fails closed when workflowStep is set and parentThreadId is missing', async() => {
    mocks.productOwnerDelegationScope.mockClear();
    const harness = new SpawnTestHarness();
    const res = await harness.run(
      { wsChannel: 'account-manager', agentId: 'account-manager' },
      { tasks: [{ prompt: 'run build', workflowStep: 'build' }] },
    );

    expect(res.successBoolean).toBe(false);
    expect(res.responseString).toContain('Cannot route workflowStep "build" without an active Product Owner workflow scope.');
    expect(mocks.productOwnerDelegationScope).not.toHaveBeenCalled();
    expect(mocks.createJob).not.toHaveBeenCalled();
  });
});
