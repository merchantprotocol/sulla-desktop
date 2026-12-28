// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

import { FailureMessageSanitizer } from '../../../packages/workflow-engine/src/FailureMessageSanitizer.js';
import { ToolCallFailureClassifier } from '../../../packages/workflow-engine/src/ToolCallFailureClassifier.js';
import { WorkflowNodeFailureHandler } from '../../../packages/workflow-engine/src/WorkflowNodeFailureHandler.js';
import {
  completeSubAgent,
  failWorkflow,
  processNextStep,
  resolveDecision,
  type CompleteSubAgentOptions,
  type PlaybookStepResult,
} from '../../../packages/workflow-engine/src/WorkflowPlaybook.js';
import type { WorkflowPlaybookState } from '../../../packages/workflow-engine/src/types.js';

import { AgentStepFailed } from './AgentJobOutcomeExtractor.js';
import { config } from './config.js';
import { agentOccurrence, consumeAgentOccurrence } from './agentInvocation.js';
import { ChildRunWaiter } from './childRunWaiter.js';
import { WorkflowAdmissionNotifier } from './WorkflowAdmissionNotifier.js';
import { closeDb, pool } from './db.js';
import { closeEvents, emitEvent } from './events.js';
import { OnDemandRuntimeLauncher } from './runtime.js';
import { StandaloneResponsePolicy, type StandaloneResponseDecision } from './StandaloneResponsePolicy.js';
import { DesktopAgentLauncher, WorkflowToolClient } from './toolClient.js';

interface RunnerStepOutcome {
  playbook: WorkflowPlaybookState;
  exit?:    boolean;
}

interface CompleteNodeOptions {
  threadId?:      string;
  consumedAgent?: boolean;
  completion?:    CompleteSubAgentOptions;
}

/**
 * Drives one leased workflow execution to a terminal or suspended state.
 *
 * Failure semantics (PLAN W1–W4):
 * - Every failing node (tool call, function, agent, parallel agents, decision
 *   prompt, orchestrator prompt) emits `node_failed` and settles the run
 *   `failed`, except tool-call / function nodes with `continueOnError: true`,
 *   which complete with the failure text and `failed: true` and continue.
 * - `completeSubAgent` / `resolveDecision` returning `workflow_failed` (e.g. a
 *   provider quota banner in an agent's answer) fails the run.
 * - Only LLM-produced text is quota-screened; deterministic response renders
 *   and tool/function outputs never are.
 */
class WorkflowRunner {
  private static readonly LLM_SUBTYPES: ReadonlySet<string> = new Set(['agent', 'orchestrator-prompt']);

  constructor(
    private readonly executionId: string,
    private readonly runToken: string,
    private readonly ownerId: string,
    private readonly managerUrl: string,
    private readonly tools: WorkflowToolClient,
    private readonly agents: DesktopAgentLauncher,
    private readonly runtimes: OnDemandRuntimeLauncher,
    private readonly childRunWaiter: ChildRunWaiter,
    private readonly responses: StandaloneResponsePolicy = new StandaloneResponsePolicy(),
    private readonly nodeFailures: WorkflowNodeFailureHandler = new WorkflowNodeFailureHandler(),
    private readonly classifier: ToolCallFailureClassifier = new ToolCallFailureClassifier(),
    private readonly sanitizer: FailureMessageSanitizer = new FailureMessageSanitizer(500),
  ) {}

  async run(): Promise<void> {
    if (!config.databaseUrl) throw new Error('SULLA_DATABASE_URL is required');
    if (!this.executionId || !this.runToken) throw new Error('SULLA_EXECUTION_ID and SULLA_RUN_TOKEN are required');
    const executionId = this.executionId;
    const ownerId = this.ownerId;
    const leaseToken = crypto.randomUUID();
    const leased = await pool.query(
      `UPDATE workflow_executions
         SET owner_id=$2, lease_token=$3, leased_at=NOW(), heartbeat_at=NOW(),
             lease_expires_at=NOW()+INTERVAL '60 seconds', status='running', updated_at=NOW()
       WHERE execution_id=$1 AND status IN ('running','suspended')
         AND (owner_id IS NULL OR lease_expires_at IS NULL OR lease_expires_at <= NOW())
       RETURNING *`,
      [executionId, ownerId, leaseToken],
    );
    if (!leased.rowCount) throw new Error(`Execution ${ executionId } is already owned or terminal`);
    let playbook = leased.rows[0].playbook_state as WorkflowPlaybookState;
    if (!playbook) throw new Error(`Execution ${ executionId } has no persisted playbook state`);
    const admissionNotifier = new WorkflowAdmissionNotifier(this.managerUrl, this.runToken);
    const heartbeat = setInterval(() => void pool.query(
      `UPDATE workflow_executions SET heartbeat_at=NOW(), lease_expires_at=NOW()+INTERVAL '60 seconds'
       WHERE execution_id=$1 AND owner_id=$2 AND lease_token=$3`,
      [executionId, ownerId, leaseToken],
    ), 20_000);
    heartbeat.unref();
    try {
      for (let iteration = 0; iteration < 10_000; iteration++) {
        await this.assertExecutionActive(leaseToken);
        const outcome = await this.executeStep(playbook, processNextStep(playbook), admissionNotifier);
        playbook = outcome.playbook;
        if (outcome.exit) return;
      }
      throw new Error('Workflow exceeded 10,000 runner steps');
    } catch (error) {
      const message = this.sanitizer.sanitize(error instanceof Error ? error.message : String(error)) || 'Unknown error';
      const failure = failWorkflow(playbook, message);
      await this.executeStep(playbook, failure, admissionNotifier);
      throw error;
    } finally {
      clearInterval(heartbeat);
    }
  }

  private node(playbook: WorkflowPlaybookState, nodeId: string): any {
    return playbook.definition.nodes.find(candidate => candidate.id === nodeId);
  }

  private label(playbook: WorkflowPlaybookState, nodeId: string): string {
    return this.node(playbook, nodeId)?.data?.label ?? nodeId;
  }

  private outputText(value: unknown): string {
    if (typeof value === 'string') return value;
    return JSON.stringify(value);
  }

  private isLlmNode(playbook: WorkflowPlaybookState, nodeId: string): boolean {
    return WorkflowRunner.LLM_SUBTYPES.has(this.node(playbook, nodeId)?.data?.subtype);
  }

  private async persistState(playbook: WorkflowPlaybookState): Promise<void> {
    await pool.query(
      `UPDATE workflow_executions SET playbook_state=$2::jsonb, updated_at=NOW()
       WHERE execution_id=$1 AND owner_id=$3`,
      [this.executionId, JSON.stringify(playbook), this.ownerId],
    );
  }

  private async checkpoint(playbook: WorkflowPlaybookState, nodeId: string, result: unknown): Promise<void> {
    const current = this.node(playbook, nodeId);
    await pool.query(
      `INSERT INTO workflow_checkpoints
         (execution_id, workflow_id, workflow_name, node_id, node_label, node_subtype,
          sequence, playbook_state, node_output)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb)`,
      [this.executionId, playbook.workflowId, playbook.definition.name, nodeId,
        current?.data?.label ?? nodeId, current?.data?.subtype ?? 'unknown',
        Object.keys(playbook.nodeOutputs ?? {}).length, JSON.stringify(playbook), JSON.stringify(result ?? null)],
    );
    await this.persistState(playbook);
  }

  /** Complete `nodeId` with `result` through the engine and apply what it decided. */
  private async completeNode(playbook: WorkflowPlaybookState, nodeId: string, result: unknown, notifier: WorkflowAdmissionNotifier, options: CompleteNodeOptions = {}): Promise<RunnerStepOutcome> {
    const completed = completeSubAgent(playbook, nodeId, result, options.threadId, options.completion);
    return this.applyCompletion(playbook, nodeId, completed, result, notifier, options.consumedAgent ?? false);
  }

  /**
   * Apply a completeSubAgent / resolveDecision / failure-handler result for
   * `nodeId`: `workflow_failed` fails the node and the run; anything else is a
   * completed node (possibly `failed: true` under continueOnError).
   */
  private async applyCompletion(
    playbook: WorkflowPlaybookState,
    nodeId: string,
    completed: PlaybookStepResult,
    output: unknown,
    notifier: WorkflowAdmissionNotifier,
    consumedAgent: boolean,
  ): Promise<RunnerStepOutcome> {
    if (completed.action === 'workflow_failed') {
      const failed = consumedAgent ? consumeAgentOccurrence(completed.updatedPlaybook, nodeId) : completed.updatedPlaybook;
      return this.failNode(playbook, nodeId, completed.error, notifier, failed);
    }
    const next = consumedAgent ? consumeAgentOccurrence(completed.updatedPlaybook, nodeId) : completed.updatedPlaybook;
    const failedOutput = next.nodeOutputs?.[nodeId]?.failed === true;
    await emitEvent(this.executionId, next.workflowId, 'node_completed', {
      nodeLabel: this.label(next, nodeId),
      output,
      ...(failedOutput ? { failed: true } : {}),
    }, nodeId);
    await this.checkpoint(next, nodeId, output);
    return { playbook: next };
  }

  /** Emit `node_failed` for `nodeId` and settle the run `failed`. */
  private async failNode(
    playbook: WorkflowPlaybookState,
    nodeId: string,
    error: string,
    notifier: WorkflowAdmissionNotifier,
    failedPlaybook?: WorkflowPlaybookState,
  ): Promise<RunnerStepOutcome> {
    const failed = failedPlaybook ?? failWorkflow({ ...playbook, pendingDecision: undefined }, error).updatedPlaybook;
    await emitEvent(this.executionId, playbook.workflowId, 'node_failed', { nodeLabel: this.label(playbook, nodeId), error }, nodeId);
    await this.settle(failed, 'failed', notifier, error);
    return { playbook: failed, exit: true };
  }

  /** Tool-call / function failure: continue with `failed: true` under continueOnError, else fail the run. */
  private async failToolOrFunction(playbook: WorkflowPlaybookState, nodeId: string, failure: unknown, notifier: WorkflowAdmissionNotifier): Promise<RunnerStepOutcome> {
    const handled = this.nodeFailures.handle(playbook, nodeId, failure);
    if (handled.action === 'workflow_failed') return this.failNode(playbook, nodeId, handled.error, notifier, handled.updatedPlaybook);
    return this.applyCompletion(playbook, nodeId, handled, handled.updatedPlaybook.nodeOutputs?.[nodeId]?.result, notifier, false);
  }

  /** Failure text for an agent step that threw (S3a AgentStepFailed / AgentStepQuotaExhausted carry their own). */
  private stepFailureMessage(playbook: WorkflowPlaybookState, nodeId: string, error: unknown): string {
    if (error instanceof AgentStepFailed) return this.sanitizer.sanitize(error.message);
    const detail = this.sanitizer.sanitize(error instanceof Error ? error.message : String(error)) || 'Unknown error';
    return `Node "${ this.label(playbook, nodeId) }" failed: ${ detail }`;
  }

  private async callAgent(playbook: WorkflowPlaybookState, nodeId: string, agentId: string, prompt: string, notifier: WorkflowAdmissionNotifier, emitStarted = true): Promise<RunnerStepOutcome> {
    const label = this.label(playbook, nodeId);
    if (emitStarted) await emitEvent(this.executionId, playbook.workflowId, 'node_started', { nodeLabel: label }, nodeId);
    let result: { output: unknown; threadId?: string };
    try {
      result = await this.agents.run(agentId || 'sulla-desktop', prompt, label, nodeId, agentOccurrence(playbook, nodeId));
    } catch (error) {
      return this.failNode(playbook, nodeId, this.stepFailureMessage(playbook, nodeId, error), notifier);
    }
    return this.completeNode(playbook, nodeId, result.output, notifier, {
      threadId:      result.threadId,
      consumedAgent: true,
      completion:    { fromAgent: this.isLlmNode(playbook, nodeId) },
    });
  }

  private async startChild(workflowId: string, payload: unknown): Promise<{ executionId: string }> {
    const response = await fetch(`${ this.managerUrl }/v1/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ this.runToken }` },
      body: JSON.stringify({ workflowId, message: this.outputText(payload), parentExecutionId: this.executionId }),
    });
    const json: any = await response.json();
    if (!response.ok) throw new Error(json.error ?? `Could not start child workflow (${ response.status })`);
    return json;
  }

  private async suspend(playbook: WorkflowPlaybookState, kind: string, payload: unknown, notifier: WorkflowAdmissionNotifier, resumeAt?: Date): Promise<void> {
    await pool.query(
      `UPDATE workflow_executions
         SET status='suspended', playbook_state=$2::jsonb, wait_kind=$3, wait_payload=$4::jsonb,
             resume_at=$5, owner_id=NULL, lease_token=NULL, lease_expires_at=NULL, runner_id=NULL, updated_at=NOW()
       WHERE execution_id=$1 AND owner_id=$6`,
      [this.executionId, JSON.stringify(playbook), kind, JSON.stringify(payload ?? null), resumeAt?.toISOString() ?? null, this.ownerId],
    );
    await emitEvent(this.executionId, playbook.workflowId, 'workflow_waiting', { waitKind: kind, resumeAt: resumeAt?.toISOString(), payload });
    await notifier.notifyStatusChange();
  }

  private async settle(playbook: WorkflowPlaybookState, status: 'completed' | 'failed', notifier: WorkflowAdmissionNotifier, error?: string): Promise<void> {
    await pool.query(
      `UPDATE workflow_executions
         SET status=$2, playbook_state=$3::jsonb, error=$4, completed_at=NOW(), terminal_at=NOW(),
             owner_id=NULL, lease_token=NULL, lease_expires_at=NULL, runner_id=NULL, updated_at=NOW()
       WHERE execution_id=$1 AND owner_id=$5`,
      [this.executionId, status, JSON.stringify(playbook), error ?? null, this.ownerId],
    );
    await emitEvent(this.executionId, playbook.workflowId, status === 'completed' ? 'workflow_completed' : 'workflow_failed', error ? { error } : {});
    await notifier.notifyStatusChange();
  }

  private async assertExecutionActive(leaseToken: string): Promise<void> {
    const active = await pool.query(
      `SELECT 1 FROM workflow_executions
        WHERE execution_id=$1 AND status='running' AND owner_id=$2 AND lease_token=$3
          AND NOT EXISTS (
            SELECT 1 FROM workflows
             WHERE workflows.id=workflow_executions.workflow_id AND workflows.status='archive'
          )`,
      [this.executionId, this.ownerId, leaseToken],
    );
    if (!active.rowCount) throw new Error(`Execution ${ this.executionId } is no longer active`);
  }

  /** Answer a pending decision (router / condition / loop / response / …). */
  private async promptDecision(playbook: WorkflowPlaybookState, step: Extract<PlaybookStepResult, { action: 'prompt_agent' }>, notifier: WorkflowAdmissionNotifier): Promise<RunnerStepOutcome> {
    const pendingNodeId = step.updatedPlaybook.pendingDecision?.nodeId;
    if (!pendingNodeId) throw new Error('Prompt action has no pending decision node');
    await emitEvent(this.executionId, playbook.workflowId, 'node_started', { nodeLabel: this.label(playbook, pendingNodeId) }, pendingNodeId);

    let response: StandaloneResponseDecision;
    try {
      response = this.responses.decide(step.updatedPlaybook);
    } catch (error) {
      return this.failNode(step.updatedPlaybook, pendingNodeId, `Node "${ this.label(playbook, pendingNodeId) }" failed: ${ this.sanitizer.sanitize(error instanceof Error ? error.message : String(error)) }`, notifier);
    }

    if (response.mode === 'deterministic') {
      // Standalone response node: its rendered text IS the output. No Agent, no quota screening.
      const resolved = resolveDecision(step.updatedPlaybook, response.text, { fromAgent: false });
      return this.applyCompletion(step.updatedPlaybook, pendingNodeId, resolved, response.text, notifier, false);
    }

    // Pending decisions must survive a restart before their Agent completes.
    await this.persistState(step.updatedPlaybook);
    let result: { output: unknown; threadId?: string };
    try {
      result = await this.agents.run('sulla-desktop', step.prompt, `workflow-${ pendingNodeId }`, pendingNodeId, agentOccurrence(step.updatedPlaybook, pendingNodeId));
    } catch (error) {
      return this.failNode(step.updatedPlaybook, pendingNodeId, this.stepFailureMessage(step.updatedPlaybook, pendingNodeId, error), notifier);
    }
    const resolved = resolveDecision(step.updatedPlaybook, this.outputText(result.output), { fromAgent: true });
    return this.applyCompletion(step.updatedPlaybook, pendingNodeId, resolved, result.output, notifier, true);
  }

  private async executeStep(playbook: WorkflowPlaybookState, step: PlaybookStepResult, notifier: WorkflowAdmissionNotifier): Promise<RunnerStepOutcome> {
    switch (step.action) {
    case 'node_completed': {
      await emitEvent(this.executionId, playbook.workflowId, 'node_started', { nodeLabel: this.label(playbook, step.nodeId) }, step.nodeId);
      await emitEvent(this.executionId, step.updatedPlaybook.workflowId, 'node_completed', { nodeLabel: this.label(step.updatedPlaybook, step.nodeId), output: step.result }, step.nodeId);
      await this.checkpoint(step.updatedPlaybook, step.nodeId, step.result);
      return { playbook: step.updatedPlaybook };
    }
    case 'execute_tool_call': {
      await emitEvent(this.executionId, playbook.workflowId, 'node_started', { nodeLabel: this.label(playbook, step.nodeId), toolName: step.toolName }, step.nodeId);
      let result: unknown;
      try {
        // WorkflowToolClient resolves the canonical target and throws on every failure shape.
        result = await this.tools.call(step.toolName, step.params);
      } catch (error) {
        return this.failToolOrFunction(playbook, step.nodeId, error, notifier);
      }
      return this.completeNode(playbook, step.nodeId, result, notifier, { completion: { fromAgent: false } });
    }
    case 'execute_function': {
      await emitEvent(this.executionId, playbook.workflowId, 'node_started', { nodeLabel: this.label(playbook, step.nodeId), functionRef: step.functionRef }, step.nodeId);
      let result: unknown;
      try {
        result = await this.runtimes.run(step.functionRef, step.inputs);
      } catch (error) {
        return this.failToolOrFunction(playbook, step.nodeId, error, notifier);
      }
      if (this.classifier.isFailure(result)) return this.failToolOrFunction(playbook, step.nodeId, result, notifier);
      return this.completeNode(playbook, step.nodeId, result, notifier, { completion: { fromAgent: false } });
    }
    case 'spawn_sub_agent':
      return this.callAgent(playbook, step.nodeId, step.agentId, step.prompt, notifier);
    case 'spawn_parallel_agents': {
      for (const item of step.nodes) {
        await emitEvent(this.executionId, playbook.workflowId, 'node_started', { nodeLabel: this.label(playbook, item.nodeId) }, item.nodeId);
      }
      const settled = await Promise.allSettled(step.nodes.map(item => this.agents.run(item.agentId, item.prompt, this.label(playbook, item.nodeId), item.nodeId, agentOccurrence(playbook, item.nodeId))));
      const rejected = settled
        .map((outcome, index) => ({ outcome, nodeId: step.nodes[index].nodeId }))
        .filter((entry): entry is { outcome: PromiseRejectedResult; nodeId: string } => entry.outcome.status === 'rejected');
      if (rejected.length > 0) {
        const messages = rejected.map(entry => this.stepFailureMessage(playbook, entry.nodeId, entry.outcome.reason));
        for (let index = 1; index < rejected.length; index++) {
          await emitEvent(this.executionId, playbook.workflowId, 'node_failed', { nodeLabel: this.label(playbook, rejected[index].nodeId), error: messages[index] }, rejected[index].nodeId);
        }
        return this.failNode(playbook, rejected[0].nodeId, messages.join('; '), notifier);
      }
      let next = playbook;
      for (let index = 0; index < step.nodes.length; index++) {
        const outcome = settled[index] as PromiseFulfilledResult<{ output: unknown; threadId?: string }>;
        const nodeId = step.nodes[index].nodeId;
        const applied = await this.completeNode(next, nodeId, outcome.value.output, notifier, {
          threadId:      outcome.value.threadId,
          consumedAgent: true,
          completion:    { fromAgent: this.isLlmNode(next, nodeId) },
        });
        if (applied.exit) return applied;
        next = applied.playbook;
      }
      return { playbook: next };
    }
    case 'prompt_agent':
      return this.promptDecision(playbook, step, notifier);
    case 'prompt_orchestrator':
      return this.callAgent(playbook, step.nodeId, 'sulla-desktop', step.prompt, notifier);
    case 'spawn_sub_workflow': {
      await emitEvent(this.executionId, playbook.workflowId, 'node_started', { nodeLabel: this.label(playbook, step.nodeId) }, step.nodeId);
      let childResult: unknown;
      try {
        const child = await this.startChild(step.workflowId, step.payload);
        childResult = await this.childRunWaiter.waitForChild(child.executionId);
      } catch (error) {
        return this.failNode(playbook, step.nodeId, this.stepFailureMessage(playbook, step.nodeId, error), notifier);
      }
      return this.completeNode(playbook, step.nodeId, childResult, notifier);
    }
    case 'transfer_workflow': {
      const child = await this.startChild(step.targetWorkflowId, step.payload);
      const next = await this.completeNode(playbook, step.nodeId, { transferredTo: child.executionId }, notifier);
      if (next.exit) return next;
      await this.settle(next.playbook, 'completed', notifier);
      return { playbook: next.playbook, exit: true };
    }
    case 'wait': {
      await emitEvent(this.executionId, playbook.workflowId, 'node_started', { nodeLabel: this.label(playbook, step.nodeId) }, step.nodeId);
      const resumeAt = new Date(Date.now() + Math.max(0, step.durationMs));
      const next = completeSubAgent(playbook, step.nodeId, `Wait completed at ${ resumeAt.toISOString() }`).updatedPlaybook;
      await this.checkpoint(next, step.nodeId, { resumeAt: resumeAt.toISOString() });
      await this.suspend(next, 'timer', { nodeId: step.nodeId }, notifier, resumeAt);
      return { playbook: next, exit: true };
    }
    case 'await_user_input':
      await emitEvent(this.executionId, playbook.workflowId, 'node_started', { nodeLabel: this.label(playbook, step.nodeId) }, step.nodeId);
      await emitEvent(this.executionId, playbook.workflowId, 'node_waiting', { promptText: step.promptText }, step.nodeId);
      await this.suspend(step.updatedPlaybook, 'user-input', { nodeId: step.nodeId, promptText: step.promptText }, notifier);
      return { playbook: step.updatedPlaybook, exit: true };
    case 'workflow_completed':
      await this.settle(step.updatedPlaybook, 'completed', notifier);
      return { playbook: step.updatedPlaybook, exit: true };
    case 'workflow_failed':
      await this.settle(step.updatedPlaybook, 'failed', notifier, step.error);
      return { playbook: step.updatedPlaybook, exit: true };
    case 'waiting_for_sub_agents':
      throw new Error(`Workflow frontier is blocked on nodes: ${ step.missingUpstream.join(', ') }`);
    default:
      throw new Error(`Unsupported workflow action: ${ (step as any).action }`);
    }
  }
}

const runToken = process.env.SULLA_RUN_TOKEN ?? '';
const tools = new WorkflowToolClient(runToken, config.managerUrl);
const runner = new WorkflowRunner(
  process.env.SULLA_EXECUTION_ID ?? '',
  runToken,
  `runner-${ process.pid }-${ crypto.randomBytes(4).toString('hex') }`,
  config.managerUrl,
  tools,
  new DesktopAgentLauncher(tools),
  new OnDemandRuntimeLauncher(),
  new ChildRunWaiter(fetch, config.managerUrl, runToken, delay),
);

void runner.run()
  .catch(error => {
    console.error('[workflow-runner] fatal:', error);
    process.exitCode = 1;
  })
  .finally(async() => {
    await closeEvents();
    await closeDb();
  });
