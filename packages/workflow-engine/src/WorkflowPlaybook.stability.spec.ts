// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// Story: routines render their response nodes, fail on quota banners and failed tools, and never report a
//        failed run as completed (W1–W3 engine core)
// Asked: 2026-12-28 · Source: Workflow Engine Stability BRIEF W1–W3, Opus plan review must-fix 1/3/6 · PR #4682
// Catches: response nodes emitting literal {{...}} or '' after upgrade, a deterministic response that quotes
//          "Rate limit exceeded" failing the run, quota banners stored as green agent steps, "76h50m34s" read
//          as 765034 loop iterations, garbage condition answers taking the false branch, router fail paths
//          left running, continueOnError ignored, prod:true crashing function nodes, and notify_user going
//          to the wrong category.

import { describe, expect, it } from 'vitest';

import type { WorkflowDefinition, WorkflowEdgeSerialized, WorkflowNodeSerialized, WorkflowNodeSubtype } from './definition.js';
import { ResponseNodeRenderer } from './ResponseNodeRenderer.js';
import type { WorkflowPlaybookState } from './types.js';
import { WorkflowNodeFailureHandler } from './WorkflowNodeFailureHandler.js';
import { completeSubAgent, createPlaybookState, processNextStep, resolveDecision, type PlaybookStepResult } from './WorkflowPlaybook.js';

const CATEGORY: Partial<Record<WorkflowNodeSubtype, WorkflowNodeSerialized['data']['category']>> = {
  manual: 'trigger', agent: 'agent', 'tool-call': 'agent', function: 'agent', 'orchestrator-prompt': 'agent',
  router: 'routing', condition: 'routing', loop: 'flow-control', response: 'io', 'user-input': 'io', 'desktop-notification': 'io',
};

/** Builds small workflow graphs: trigger → … with explicit edges. */
class WorkflowFixture {
  private readonly nodes: WorkflowNodeSerialized[] = [];
  private readonly edges: WorkflowEdgeSerialized[] = [];

  constructor() {
    this.node('trigger', 'manual', 'Start');
  }

  node(id: string, subtype: WorkflowNodeSubtype, label: string, config: Record<string, unknown> = {}): this {
    this.nodes.push({ id, type: 'workflow', position: { x: 0, y: 0 }, data: { subtype, category: CATEGORY[subtype] ?? 'agent', label, config } });
    return this;
  }

  edge(source: string, target: string, sourceHandle?: string, targetHandle?: string): this {
    this.edges.push({ id: `${ source }-${ target }-${ this.edges.length }`, source, target, sourceHandle, targetHandle });
    return this;
  }

  /** trigger → a → b → … */
  chain(...ids: string[]): this {
    ['trigger', ...ids].reduce((previous, next) => { this.edge(previous, next); return next });
    return this;
  }

  definition(): WorkflowDefinition {
    return { id: 'wf', name: 'Fixture', description: '', version: 1, createdAt: '2026-12-28T00:00:00.000Z', updatedAt: '2026-12-28T00:00:00.000Z', nodes: this.nodes, edges: this.edges };
  }

  start(): WorkflowPlaybookState {
    return createPlaybookState(this.definition(), '');
  }
}

function expectAction<A extends PlaybookStepResult['action']>(step: PlaybookStepResult, action: A): Extract<PlaybookStepResult, { action: A }> {
  expect(step.action).toBe(action);
  return step as Extract<PlaybookStepResult, { action: A }>;
}

/** Runs the agent node `health` with `result`, then steps to the response node. */
function atResponse(template: string, result: unknown, extra: Record<string, unknown> = {}, healthSubtype: WorkflowNodeSubtype = 'agent'): WorkflowPlaybookState {
  const playbook = new WorkflowFixture()
    .node('health', healthSubtype, 'Health', { toolName: 'exec' })
    .node('resp', 'response', 'Reply', { responseTemplate: template, ...extra })
    .chain('health', 'resp')
    .start();
  const completed = completeSubAgent(playbook, 'health', result, undefined, { fromAgent: false });
  expectAction(completed, 'node_completed');

  return expectAction(processNextStep(completed.updatedPlaybook), 'prompt_agent').updatedPlaybook;
}

const QUOTA_BANNER = '⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 76h50m34s.';

describe('W1 · response node renders deterministically', () => {
  it('renders {{health.result}} into renderedResponse and keeps respondWithAgent false', () => {
    // risk: data accuracy — the user must get the real upstream output, not a literal template.
    const pending = atResponse('Report: {{health.result}}', 'All good').pendingDecision;

    expect(pending).toMatchObject({ nodeId: 'resp', renderedResponse: 'Report: All good', respondWithAgent: false });
    expect(pending?.prompt).not.toContain('{{');
    expect(pending?.prompt).not.toContain('[Health]: All good');
  });

  it('opts into an agent-written response only when respondWithAgent is true', () => {
    // risk: cost / data accuracy — no Opus agent spawned unless the author asked.
    expect(atResponse('Report: {{health.result}}', 'All good', { respondWithAgent: true }).pendingDecision?.respondWithAgent).toBe(true);
    expect(atResponse('Report: {{health.result}}', 'All good', { respondWithAgent: 'yes' }).pendingDecision?.respondWithAgent).toBe(false);
  });

  it('passes the upstream output through for an empty template', () => {
    // risk: data accuracy
    expect(atResponse('', 'All good').pendingDecision?.renderedResponse).toBe('All good');
  });

  it('re-renders a pre-upgrade checkpoint that has no renderedResponse (never "")', () => {
    // risk: data accuracy — PLAN must-fix 6: old checkpoints must not complete with an empty reply.
    const current = atResponse('Report: {{health.result}}', 'All good');
    const legacy: WorkflowPlaybookState = { ...current, pendingDecision: { nodeId: 'resp', subtype: 'response', prompt: 'legacy prompt' } };
    const renderer = new ResponseNodeRenderer();

    expect(renderer.render(legacy, 'resp')?.renderedResponse).toBe('Report: All good');
    expect(renderer.render(legacy, 'health')).toBeUndefined();
    expect(renderer.render(legacy, 'missing')).toBeUndefined();
  });
});

describe('W3 · quota screening only on LLM-produced text', () => {
  it.each([
    ['Rate limit exceeded', 'Rate limit exceeded'],
    ['a full provider banner', QUOTA_BANNER],
  ])('a deterministic response that quotes a tool output (%s) stays green', (_name, toolOutput) => {
    // risk: data accuracy — PLAN must-fix 1: deterministic renders are never screened.
    const playbook = atResponse('Tool said: {{health.result}}', toolOutput, {}, 'tool-call');
    const rendered = playbook.pendingDecision?.renderedResponse;
    expect(rendered).toContain(toolOutput);

    const step = resolveDecision(playbook, rendered ?? '');
    expect(step.action).toBe('workflow_completed');
    expect(step.updatedPlaybook.status).toBe('completed');
  });

  it('screens an agent-written response by default (respondWithAgent:true, no options) — S4 #4690', () => {
    // risk: data accuracy — an agent's quota banner as a reply must not complete the run green.
    const playbook = atResponse('Report: {{health.result}}', 'All good', { respondWithAgent: true });
    const step = expectAction(resolveDecision(playbook, 'Individual quota reached. Resets in 76h50m34s'), 'workflow_failed');

    expect(step.updatedPlaybook.status).toBe('failed');
  });

  it('never screens a deterministic response by default even when the text is a banner — S4 #4690', () => {
    // risk: data accuracy — must-fix 1 keeps holding after the default changed.
    const playbook = atResponse('Report: {{health.result}}', 'All good');
    expect(resolveDecision(playbook, QUOTA_BANNER).action).toBe('workflow_completed');
  });

  it('an agent-written response that is a quota banner fails the run', () => {
    // risk: data accuracy
    const playbook = atResponse('Report: {{health.result}}', 'All good', { respondWithAgent: true });
    const step = expectAction(resolveDecision(playbook, 'Individual quota reached. Resets in 76h50m34s', { fromAgent: true }), 'workflow_failed');

    expect(step.updatedPlaybook.status).toBe('failed');
    expect(step.updatedPlaybook.pendingDecision).toBeUndefined();
    expect(step.error).toContain('276634s');
  });

  it('an agent step that returned a quota banner fails the run and is not recorded', () => {
    // risk: data accuracy — the banner must never become the node output.
    const playbook = new WorkflowFixture().node('health', 'agent', 'Health').node('next', 'agent', 'Next').chain('health', 'next').start();
    const step = expectAction(completeSubAgent(playbook, 'health', QUOTA_BANNER), 'workflow_failed');

    expect(step.updatedPlaybook.status).toBe('failed');
    expect(step.updatedPlaybook.completedNodeIds).not.toContain('health');
    expect(step.updatedPlaybook.nodeOutputs.health).toBeUndefined();
    expect(step.error).toContain('Node "Health" failed');
    // A later walker call must never report the failed run as completed.
    expect(processNextStep(step.updatedPlaybook).action).toBe('workflow_failed');
  });

  it('an agent report that mentions a rate limit stays green', () => {
    // risk: data accuracy — false positive guard.
    const playbook = new WorkflowFixture().node('health', 'agent', 'Health').node('next', 'agent', 'Next').chain('health', 'next').start();
    const report = 'Rate limit exceeded on /v1/orders for 3 tenants since 02:00 UTC. Top offender is tenant 42; recommend raising the bucket for the nightly batch window.';
    const step = expectAction(completeSubAgent(playbook, 'health', report), 'node_completed');

    expect(step.updatedPlaybook.nodeOutputs.health.result).toBe(report);
  });

  it('a tool-call output that is a quota banner is data, not a failure', () => {
    // risk: data accuracy — tool outputs are never screened by default.
    const playbook = new WorkflowFixture().node('scan', 'tool-call', 'Scan', { toolName: 'exec' }).node('next', 'agent', 'Next').chain('scan', 'next').start();
    expect(completeSubAgent(playbook, 'scan', 'Individual quota reached').action).toBe('node_completed');
  });

  it('a user-input answer is never screened', () => {
    // risk: data accuracy — human text is not an LLM banner.
    const playbook = new WorkflowFixture().node('ask', 'user-input', 'Ask', { promptText: 'Why?' }).chain('ask').start();
    const waiting = processNextStep(playbook);
    const pending: WorkflowPlaybookState = { ...waiting.updatedPlaybook, pendingDecision: { nodeId: 'ask', subtype: 'user-input', prompt: 'Why?' } };

    expect(resolveDecision(pending, 'Individual quota reached').action).toBe('workflow_completed');
  });
});

describe('W3 · decisions parse strictly', () => {
  function atCondition(): WorkflowPlaybookState {
    const playbook = new WorkflowFixture()
      .node('cond', 'condition', 'Has news', { rules: [{ field: 'x', operator: 'eq', value: 'y' }] })
      .node('yes', 'agent', 'Yes').node('no', 'agent', 'No')
      .chain('cond').edge('cond', 'yes', 'condition-true').edge('cond', 'no', 'condition-false')
      .start();
    return expectAction(processNextStep(playbook), 'prompt_agent').updatedPlaybook;
  }

  it('follows condition-false on a clear "false"', () => {
    // risk: data accuracy
    const step = expectAction(resolveDecision(atCondition(), 'false'), 'node_completed');
    expect(step.updatedPlaybook.currentNodeIds).toEqual(['no']);
  });

  it.each([
    ['an apology', 'I cannot evaluate that'],
    ['a quota banner', QUOTA_BANNER],
  ])('fails the run instead of taking the false branch on %s', (_name, answer) => {
    // risk: data accuracy — an unclear answer used to silently mean false.
    const step = expectAction(resolveDecision(atCondition(), answer), 'workflow_failed');
    expect(step.updatedPlaybook.status).toBe('failed');
    expect(step.updatedPlaybook.pendingDecision).toBeUndefined();
  });

  it('fails a loop LLM stop condition answered "maybe"', () => {
    // risk: data accuracy
    const playbook = new WorkflowFixture().node('loop', 'loop', 'Loop').node('body', 'agent', 'Body').chain('loop').edge('loop', 'body', 'loop-start').start();
    const pending: WorkflowPlaybookState = {
      ...playbook,
      loopState:       { loop: { currentIteration: 1, threadId: 't', accumulatedConversation: [], iterationResults: [], bodyNodeIds: ['body'], bodyStartNodeIds: ['body'] } },
      pendingDecision: { nodeId: 'loop', subtype: 'loop' as WorkflowNodeSubtype, prompt: 'stop?' },
    };

    expect(resolveDecision(pending, 'maybe').action).toBe('workflow_failed');
  });

  function atAskLoop(): WorkflowPlaybookState {
    const playbook = new WorkflowFixture()
      .node('loop', 'loop', 'Batches', { loopMode: 'ask-orchestrator' })
      .node('body', 'agent', 'Body').node('after', 'agent', 'After')
      .chain('loop').edge('loop', 'body', 'loop-start').edge('body', 'loop', undefined, 'loop-back').edge('loop', 'after', 'loop-exit')
      .start();
    const step = expectAction(processNextStep(playbook), 'prompt_agent');
    expect(step.updatedPlaybook.pendingDecision?.subtype).toBe('loop-ask-orchestrator');
    return step.updatedPlaybook;
  }

  it('runs the orchestrator-chosen iteration count', () => {
    // risk: data accuracy
    const step = resolveDecision(atAskLoop(), '3');
    expect(step.updatedPlaybook.loopState?.loop.resolvedMaxIterations).toBe(3);
    expect(step.updatedPlaybook.status).toBe('running');
  });

  it.each(['76h50m34s', 'Resets in 76h50m34s'])('fails on "%s" and never loops 765034 times', answer => {
    // risk: cost / availability — a quota reset duration must not become an iteration count.
    const step = expectAction(resolveDecision(atAskLoop(), answer), 'workflow_failed');
    expect(step.updatedPlaybook.loopState?.loop.resolvedMaxIterations).toBeUndefined();
    expect(step.updatedPlaybook.status).toBe('failed');
  });

  it('skips the loop body on "0"', () => {
    // risk: data accuracy
    const step = resolveDecision(atAskLoop(), '0');
    expect(step.action).toBe('node_completed');
    expect(JSON.stringify(step.updatedPlaybook.nodeOutputs.loop.result)).toContain('orchestrator_zero_iterations');
  });
});

describe('W3 · router fail paths end the run', () => {
  function atRouter(): WorkflowPlaybookState {
    const playbook = new WorkflowFixture()
      .node('route', 'router', 'Route', { routes: [{ label: 'Billing', description: 'invoices and payments' }, { label: 'Support', description: 'bugs and outages' }] })
      .node('a', 'agent', 'A').node('b', 'agent', 'B')
      .chain('route').edge('route', 'a', 'route-0').edge('route', 'b', 'route-1')
      .start();
    return expectAction(processNextStep(playbook), 'prompt_agent').updatedPlaybook;
  }

  it('fails with status failed after a retry with zero route overlap', () => {
    // risk: availability — this path used to leave the run "running" forever.
    const retry = expectAction(resolveDecision(atRouter(), 'xyzzy'), 'prompt_agent');
    const step = expectAction(resolveDecision(retry.updatedPlaybook, 'qwerty'), 'workflow_failed');

    expect(step.updatedPlaybook.status).toBe('failed');
    expect(step.updatedPlaybook.pendingDecision).toBeUndefined();
  });

  it('fails when the pending router decision has no routes', () => {
    // risk: availability
    const playbook = atRouter();
    const noRoutes: WorkflowPlaybookState = { ...playbook, pendingDecision: { ...playbook.pendingDecision!, routes: [] } };
    const step = expectAction(resolveDecision(noRoutes, 'Billing'), 'workflow_failed');

    expect(step.updatedPlaybook.status).toBe('failed');
    expect(step.updatedPlaybook.pendingDecision).toBeUndefined();
  });
});

describe('W2 · tool-call and function nodes', () => {
  it('keeps function input prod:true a boolean while resolving templates', () => {
    // risk: data accuracy — handleFunctionNode used to crash on boolean inputs.
    const playbook = new WorkflowFixture()
      .node('health', 'agent', 'Health')
      .node('fn', 'function', 'Collect', { functionRef: 'collect', inputs: { prod: true, src: '{{health.result}}' } })
      .chain('health', 'fn').start();
    const after = expectAction(completeSubAgent(playbook, 'health', 'All good'), 'node_completed');
    const step = expectAction(processNextStep(after.updatedPlaybook), 'execute_function');

    expect(step.inputs).toEqual({ prod: true, src: 'All good' });
  });

  it('targets notify/notify_user from a desktop-notification node', () => {
    // risk: permissions — a bare notify_user minted a meta/* capability that Desktop refused.
    const playbook = new WorkflowFixture().node('note', 'desktop-notification', 'Notify', { toolName: 'notify_user', defaults: { title: 'Hi' } }).chain('note').start();

    expect(expectAction(processNextStep(playbook), 'execute_tool_call').toolName).toBe('notify/notify_user');
  });

  function toolRun(continueOnError?: boolean): WorkflowPlaybookState {
    return new WorkflowFixture()
      .node('scan', 'tool-call', 'Scan repo', { toolName: 'exec', ...(continueOnError === undefined ? {} : { continueOnError }) })
      .node('next', 'agent', 'Next')
      .chain('scan', 'next').start();
  }

  it.each([undefined, false])('fails the run when continueOnError is %s', flag => {
    // risk: data accuracy — a failed tool must not be checkpointed as success.
    const step = expectAction(
      new WorkflowNodeFailureHandler().handle(toolRun(flag), 'scan', { success: false, result: 'Command failed with exit code 2' }),
      'workflow_failed',
    );

    expect(step.error).toBe('Node "Scan repo" failed: Command failed with exit code 2');
    expect(step.updatedPlaybook.status).toBe('failed');
    expect(step.updatedPlaybook.completedNodeIds).not.toContain('scan');
  });

  it('continues with a failed:true output when continueOnError is on', () => {
    // risk: data accuracy — the run continues but downstream can see the failure.
    const step = expectAction(new WorkflowNodeFailureHandler().handle(toolRun(true), 'scan', new Error('boom')), 'node_completed');

    expect(step.updatedPlaybook.nodeOutputs.scan).toMatchObject({ failed: true, result: 'Failed: boom' });
    expect(step.updatedPlaybook.currentNodeIds).toEqual(['next']);
    expect(step.updatedPlaybook.status).toBe('running');
  });

  it('redacts secrets in the failure error', () => {
    // risk: privacy
    const step = new WorkflowNodeFailureHandler().handle(toolRun(), 'scan', new Error('auth failed token=abc123secret'));
    expect(step.action === 'workflow_failed' && step.error).not.toContain('abc123secret');
  });
});
