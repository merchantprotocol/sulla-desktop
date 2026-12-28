// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * A workflow paused on a human decision (an agent node's "needs user input"
 * hand-back, or a blocked sub-agent the orchestrator could not answer) keeps
 * that decision id in its own state and resumes only from that decision's
 * saved answer, exactly once. The next chat message is never taken as the answer.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@pkg/main/SleepPreventionService', () => ({ acquireChatActivity: vi.fn(), releaseChatActivity: vi.fn() }));
vi.mock('../../../database/models/WorkflowPendingCompletionModel', () => ({
  WorkflowPendingCompletionModel: { findPending: vi.fn(async() => []), markDrained: vi.fn(async() => undefined), saveCompletion: vi.fn(async() => undefined) },
}));
const walker = vi.hoisted(() => ({ steps: 0 }));
vi.mock('../../../workflow/WorkflowPlaybook', async(importOriginal) => {
  const actual = await importOriginal<typeof import('../../../workflow/WorkflowPlaybook')>();
  return {
    ...actual,
    // Count frontier advances; stop the walker there without running real nodes.
    processNextStep: (playbook: any) => { walker.steps++; return { action: 'waiting_for_sub_agents', blockedNodeIds: [], missingUpstream: [], updatedPlaybook: playbook } },
  };
});

import { PlaybookController } from '../../../controllers/PlaybookController';

import type { WorkflowHumanInputRequester } from '../../../workflow/WorkflowHumanInputRequester';

class FakeHumanInput {
  readonly asked: { reason: string; nodeId: string; prompt: string }[] = [];
  readonly answers = new Map<string, string>();
  async ask(request: { reason: string; nodeId: string; prompt: string }): Promise<string> {
    this.asked.push(request);
    return `decision-${ this.asked.length }`;
  }

  async answer(decisionId: string): Promise<string | undefined> { return this.answers.get(decisionId) }
}

function workflowState(extra: Record<string, unknown> = {}) {
  return {
    messages: [] as any[],
    metadata: {
      threadId: 'wf-thread', wsChannel: 'sulla-desktop',
      activeWorkflow: {
        workflowId: 'wf', executionId: '', status: 'running', // S3b (#4688) fails the run when a completion names a node missing from the definition, so the
        // fixture carries the real "research" agent node.
        definition: { nodes: [{ id: 'research', type: 'workflow', position: { x: 0, y: 0 }, data: { subtype: 'agent', category: 'agent', label: 'Research', config: {} } }], edges: [] },
        currentNodeIds: ['next'], completedNodeIds: [], nodeOutputs: {}, startedAt: 'now', ...extra,
      },
    } as any,
  };
}

function controllerWith(humanInput: FakeHumanInput) {
  const graph = { execute: vi.fn(async(state: any) => state), getEntryPoint: () => 'input_handler' };
  const controller = new PlaybookController<any>(graph as any, undefined, humanInput as unknown as WorkflowHumanInputRequester);
  const relaunch = vi.spyOn(controller as any, 'executeSubAgentWithRetry').mockImplementation(() => undefined);
  vi.spyOn(controller as any, 'emitPlaybookEvent').mockImplementation(() => undefined);
  vi.spyOn(controller as any, 'isLockedCoreRoutine').mockResolvedValue(false);
  return { controller, graph, relaunch };
}

const injected = (state: any, text: string) => state.messages.filter((message: any) => String(message.content).includes(text));

describe('PlaybookController — hand-back waits on its own decision', () => {
  beforeEach(() => { walker.steps = 0 });

  it('stays paused on a chat message and resumes once from the saved answer', async() => {
    // risk: data accuracy — an unrelated chat message must not be taken as the answer, and the answer must be applied once.
    const humanInput = new FakeHumanInput();
    const { controller } = controllerWith(humanInput);
    const state = workflowState({ humanInputWait: { decisionId: 'hand-back-1', reason: 'needs-user-input', nodeId: 'research', nodeLabel: 'Research' } });
    state.messages.push({ role: 'user', content: 'unrelated chat while paused' });

    await controller.processWorkflowPlaybook(state);
    expect(walker.steps).toBe(0);
    expect(state.metadata.waitingForUser).toBe(true);
    expect(state.metadata.activeWorkflow.humanInputWait?.decisionId).toBe('hand-back-1');
    expect(controller.waitsOnHumanDecision(state, '', 'hand-back-1')).toBe(false);

    humanInput.answers.set('hand-back-1', 'Use the EU region');
    await controller.processWorkflowPlaybook(state);
    expect(walker.steps).toBe(1);
    expect(state.metadata.activeWorkflow.humanInputWait).toBeUndefined();
    expect(injected(state, 'Use the EU region')).toHaveLength(1);

    await controller.processWorkflowPlaybook(state);
    expect(injected(state, 'Use the EU region')).toHaveLength(1);
  });

  it('persists the hand-back decision id in workflow state when the node asks', async() => {
    // risk: data accuracy — the pause must survive in workflow state, not only in a pause message.
    const humanInput = new FakeHumanInput();
    const { controller } = controllerWith(humanInput);
    const state = workflowState();
    (controller as any).pendingCompletions.push({ nodeId: 'research', nodeLabel: 'Research', output: '<AGENT_DONE>Which region?\nNeeds user input: yes</AGENT_DONE>' });
    vi.spyOn(controller as any, 'saveCheckpoint').mockResolvedValue(undefined);

    await controller.processWorkflowPlaybook(state);
    expect(humanInput.asked).toHaveLength(1);
    expect(humanInput.asked[0].reason).toBe('needs-user-input');
    expect(state.metadata.activeWorkflow.humanInputWait).toMatchObject({ decisionId: 'decision-1', reason: 'needs-user-input', nodeId: 'research' });
    expect(walker.steps).toBe(0);

    // Re-entry before the answer neither asks again nor advances.
    await controller.processWorkflowPlaybook(state);
    expect(humanInput.asked).toHaveLength(1);
    expect(walker.steps).toBe(0);
  });
});

describe('PlaybookController — blocked sub-agent waits on its own decision', () => {
  beforeEach(() => { walker.steps = 0 });

  it('asks once, saves the escalation with the decision, and re-launches once from its answer', async() => {
    // risk: data accuracy — the sub-agent must be re-launched with this decision's answer, once, never with the next chat message.
    const humanInput = new FakeHumanInput();
    const { controller, relaunch } = controllerWith(humanInput);
    const state = workflowState();
    (controller as any).pendingEscalations.push({
      nodeId: 'deploy', nodeLabel: 'Deploy', agentId: 'worker', prompt: 'Deploy the site', config: { a: 1 }, question: 'Which domain?', orchestratorAttempted: true,
    });

    await controller.processWorkflowPlaybook(state);
    expect(humanInput.asked.map(request => request.reason)).toEqual(['agent-blocked']);
    expect(state.metadata.activeWorkflow.humanInputWait).toMatchObject({
      decisionId: 'decision-1', reason: 'agent-blocked', nodeId: 'deploy', escalation: { agentId: 'worker', prompt: 'Deploy the site', question: 'Which domain?' },
    });
    expect((controller as any).pendingEscalations).toHaveLength(0);

    state.messages.push({ role: 'user', content: 'example.org (just chatting, not the answer)' });
    await controller.processWorkflowPlaybook(state);
    expect(relaunch).not.toHaveBeenCalled();
    expect(humanInput.asked).toHaveLength(1);

    humanInput.answers.set('decision-1', 'sulla.example');
    await Promise.all([controller.processWorkflowPlaybook(state), controller.processWorkflowPlaybook(state)]);
    await controller.processWorkflowPlaybook(state);
    expect(relaunch).toHaveBeenCalledTimes(1);
    expect(relaunch.mock.calls[0][1]).toBe('deploy');
    expect(relaunch.mock.calls[0][3]).toContain('sulla.example');
    expect(relaunch.mock.calls[0][3]).not.toContain('just chatting');
  });
});

describe('PlaybookController — resume trigger', () => {
  it('resumes only the execution waiting on that exact decision, and only until it is consumed', async() => {
    // risk: data accuracy — a settle event for another decision or execution must not move this workflow.
    const humanInput = new FakeHumanInput();
    const { controller } = controllerWith(humanInput);
    const state = workflowState({ executionId: 'exec-1', humanInputWait: { decisionId: 'd-1', reason: 'needs-user-input', nodeId: 'n', nodeLabel: 'N' } });
    const process = vi.spyOn(controller, 'processWorkflowPlaybook').mockResolvedValue(state);

    expect(controller.resumeFromHumanDecision(state, 'exec-2', 'd-1')).toBe(false);
    expect(controller.resumeFromHumanDecision(state, 'exec-1', 'd-other')).toBe(false);
    expect(controller.resumeFromHumanDecision(state, 'exec-1', 'd-1')).toBe(true);
    await new Promise(resolve => setImmediate(resolve));
    expect(process).toHaveBeenCalledTimes(1);

    delete state.metadata.activeWorkflow.humanInputWait;
    expect(controller.resumeFromHumanDecision(state, 'exec-1', 'd-1')).toBe(false);
  });
});
