// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { workflowTerminalResult } from '../services/WorkflowTerminalResult';
import { AgentJobLivenessPolicy } from '../services/AgentJobLivenessPolicy';
import { SubAgentToolHold } from '../services/SubAgentToolHold';
import { agentContainerOwnerStamp } from '../services/AgentContainerOwnership';
/**
 * PlaybookController — workflow/playbook orchestration extracted from Graph.ts.
 *
 * Coordinates the walker loop that processes workflow DAG nodes:
 * prompt_orchestrator, spawn_sub_agent, spawn_parallel_agents, etc.
 *
 * Holds all pending sub-agent state (completions, failures, escalations)
 * and emits WebSocket events for the canvas and chat UI.
 *
 * Delegates back to Graph.execute() when the agent loop needs to re-enter
 * (e.g. for decision prompts, workflow completion summaries).
 */

import * as fsSync from 'fs';
import * as osUtil from 'os';
import * as pathUtil from 'path';
import { randomUUID } from 'node:crypto';

// Sub-agent durability. The legacy `SULLA_SUB_AGENT_TIMEOUT_MS` was a flat
// wall-clock kill — it killed agents that were actively producing tokens
// and tool calls just because they'd been running a while. That's wrong:
// research/scraping/LLM-heavy work can legitimately take 10+ minutes and
// we own the graph, so we know when the agent is actually idle.
//
// New model: watchdog the *activity* signal (`state.metadata.
// lastActivityMs`, bumped on every LLM token, tool call, and thinking
// event). If the agent goes silent for `INACTIVITY_MS`, don't kill it —
// inject a "[bump]" user message to nudge it forward and reset the
// clock. If it ignores bumps `MAX_BUMPS` times, THEN fail. There is no
// absolute runtime cap: a sub-agent that keeps making progress runs as
// long as its task needs.
const SUB_AGENT_INACTIVITY_MS = parseInt(
  process.env.SULLA_SUB_AGENT_INACTIVITY_MS || '120000', 10, // 2 min silence → bump
);
const SUB_AGENT_MAX_BUMPS = parseInt(
  process.env.SULLA_SUB_AGENT_MAX_BUMPS || '3', 10, // 3 unanswered bumps → fail
);
const SUB_AGENT_WATCHDOG_INTERVAL_MS = 5000;

// Parent-turn reentry watchdog for the spawn_sub_agent walker branch (see
// raceWithParentTurnTimeout below). A single orchestrator formulation /
// delegation-announce / evaluate turn is one LLM turn, not a whole
// sub-agent task, so it should complete in well under this cap — a stall
// here means the call is genuinely wedged (provider hang, stuck tool),
// not "still working." Unlike the sub-agent watchdog above, this is a
// plain hard timeout with no activity-bump nudging: those reentries
// reuse the persistent orchestrator `state`, and injecting synthetic
// "[bump]" user turns into that live conversation would pollute it in a
// way a throwaway sub-state doesn't risk.
const ORCHESTRATOR_REENTRY_MAX_MS = parseInt(
  process.env.SULLA_ORCHESTRATOR_REENTRY_MAX_MS || '300000', 10, // 5 min hard cap
);

import { isAbortSignal, throwIfAborted } from '../services/AbortService';
import { LiveWriterRegistry } from '../services/LiveWriterRegistry';
import { RunActivity } from '../services/RunActivity';
import { isSingletonWorkflow, workflowConcurrencyLimit } from '../workflow/workflowConcurrency';
import { WorkflowLeaseHeartbeat, WorkflowLeaseLostError } from '../workflow/WorkflowLeaseHeartbeat';
import { getConversationLogger } from '../services/ConversationLogger';
import { getWebSocketClientService } from '../services/WebSocketClientService';
import { ConversationThreadStore } from '../database/models/ConversationThreadStore';
import {
  processNextStep,
  resolveDecision,
  completeSubAgent,
  createPlaybookState,
  failWorkflow,
  type PlaybookStepResult,
} from '../workflow/WorkflowPlaybook';
import { detectAgentNodeError } from '../workflow/agentNodeError';
import { CanonicalToolTargetResolver } from '../../../../packages/runtime-protocol/src/CanonicalToolTargetResolver.js';
import { ToolCallFailureClassifier } from '../../../../packages/workflow-engine/src/ToolCallFailureClassifier.js';
import { WorkflowNodeFailureHandler } from '../../../../packages/workflow-engine/src/WorkflowNodeFailureHandler.js';
import { WorkflowQuotaError, WorkflowQuotaErrorDetector } from '../../../../packages/workflow-engine/src/WorkflowQuotaErrorDetector.js';
import { WorkflowHumanInputRequester, type WorkflowHumanInputReason } from '../workflow/WorkflowHumanInputRequester';
import {
  inheritSubAgentToolPolicy,
  lockedCoreBlockedError,
  resolveAgentTaskForDispatch,
} from '../workflow/lockedCoreRoutineExecution';

import type { BaseThreadState } from '../nodes/Graph';
import type { WorkflowPlaybookState, PlaybookNodeOutput, WorkflowHumanInputWait } from '../workflow/types';
import { shouldWakeWorkflowConversation } from '../workflow/workflowContinuation';
import { hostPort, loopbackOrigin } from '@pkg/utils/instance';

// ============================================================================
// PLAYBOOK DEBUG LOGGER
// ============================================================================

const PLAYBOOK_LOG_PATH = pathUtil.join(osUtil.homedir(), 'sulla', 'logs', 'playbook-debug.log');

function playbookLog(tag: string, data: Record<string, unknown> = {}): void {
  try {
    const ts = new Date().toISOString();
    const line = JSON.stringify({ ts, tag, ...data });
    fsSync.appendFileSync(PLAYBOOK_LOG_PATH, line + '\n');
  } catch {
    // swallow — logging must never break execution
  }
}

// ============================================================================
// HELPER TYPES & FUNCTIONS
// ============================================================================

interface ParsedHandBack {
  summary:        string;
  artifact:       string;
  needsUserInput: boolean;
  rawOutput:      string;
}

function parseHandBack(output: string): ParsedHandBack {
  const raw = typeof output === 'string' ? output : JSON.stringify(output);
  const agentDoneMatch = /<AGENT_DONE>([\s\S]*?)<\/AGENT_DONE>/i.exec(raw);

  if (!agentDoneMatch) {
    return {
      summary:        raw.substring(0, 500),
      artifact:       'none',
      needsUserInput: false,
      rawOutput:      raw,
    };
  }

  const doneBlock = agentDoneMatch[1].trim();
  const needsInputMatch = /Needs user input:\s*(yes|no)/i.exec(doneBlock);
  const needsUserInput = needsInputMatch ? /^yes$/i.test(needsInputMatch[1]) : false;
  const summary = doneBlock
    .replace(/Needs user input:\s*(yes|no)/i, '')
    .trim()
    .substring(0, 500) || '';

  return {
    summary,
    artifact:       'none',
    needsUserInput,
    rawOutput:      raw,
  };
}

interface ParsedPrompt {
  agentId: string | null;
  label:   string | null;
  content: string;
}

function parsePromptTags(text: string): ParsedPrompt[] {
  const tagRegex = /<PROMPT([^>]*)>([\s\S]*?)<\/PROMPT>/gi;
  const prompts: ParsedPrompt[] = [];
  let match;

  while ((match = tagRegex.exec(text)) !== null) {
    const attrs = match[1] || '';
    const content = (match[2] || '').trim();
    const agentIdMatch = /agentId="([^"]*)"/.exec(attrs);
    const labelMatch = /label="([^"]*)"/.exec(attrs);

    if (content) {
      prompts.push({
        agentId: agentIdMatch?.[1] || null,
        label:   labelMatch?.[1] || null,
        content,
      });
    }
  }

  return prompts;
}

// ============================================================================
// GRAPH INTERFACE
// ============================================================================

/**
 * Minimal interface that PlaybookController needs from Graph.
 * Avoids circular imports by not importing Graph directly.
 */
export interface PlaybookGraphInterface<TState> {
  execute(state: TState, entryPointNodeId?: string, options?: {
    maxIterations: number;
    _isPlaybookReentry?: boolean;
    runAbort?: { readonly signal: AbortSignal | undefined };
  }): Promise<TState>;
  getEntryPoint(): string | null;
  getNode(nodeId: string): any;
}

// ============================================================================
// PLAYBOOK CONTROLLER
// ============================================================================

/**
 * Carries a tool / function result that ToolCallFailureClassifier flagged out
 * of the try block, so the failure policy sees the structured result (exit
 * code, stderr) instead of a flattened string.
 */
class WorkflowToolResultFailure extends Error {
  constructor(readonly result: unknown) {
    super('Workflow tool or function reported failure');
    this.name = 'WorkflowToolResultFailure';
  }
}

export class PlaybookController<TState = any> {
  private readonly graph: PlaybookGraphInterface<TState>;

  // ── Sub-agent tracking state ──
  private pendingSubAgents = new Map<string, {
    nodeId:    string;
    nodeLabel: string;
    agentId:   string;
    startedAt: number;
  }>();

  private pendingCompletions: {
    nodeId:    string;
    nodeLabel: string;
    output:    unknown;
    threadId?: string;
  }[] = [];

  private pendingFailures: {
    nodeId:    string;
    nodeLabel: string;
    error:     string;
  }[] = [];

  private pendingEscalations: {
    nodeId:                 string;
    nodeLabel:              string;
    agentId:                string;
    prompt:                 string;
    config:                 Record<string, unknown>;
    question:               string;
    threadId?:              string;
    orchestratorAttempted?: boolean;
  }[] = [];

  private workflowLeases = new Map<string, WorkflowLeaseHeartbeat>();

  private isProcessingPlaybook = false;
  private _continuationQueued = false;
  /** A human decision this workflow waits on was answered while the walker was busy. */
  private humanDecisionResumeQueued = false;
  /** Decisions whose answer a re-entry is reading right now; a concurrent re-entry stays paused instead of applying it twice. */
  private readonly consumingDecisions = new Set<string>();

  private isWorkflowLive(state: TState, executionId: string): boolean {
    const active = (state as any).metadata?.activeWorkflow;
    return active?.status === 'running' && active.executionId === executionId;
  }

  constructor(graph: PlaybookGraphInterface<TState>, private readonly agentJobLivenessPolicy = new AgentJobLivenessPolicy(),
    private readonly humanInput = new WorkflowHumanInputRequester(),
    private readonly toolTargets = new CanonicalToolTargetResolver(),
    private readonly toolFailures = new ToolCallFailureClassifier(),
    private readonly nodeFailures = new WorkflowNodeFailureHandler(toolFailures),
    private readonly quotaErrors = new WorkflowQuotaErrorDetector()) {
    this.graph = graph;
  }

  /**
   * Instantiate the tool a workflow tool-call node names (PLAN must-fix 4).
   * Bare (`notify_user`), qualified (`notify/notify_user`) and registry-key
   * qualified (`browser/browser_wait`) names resolve through
   * CanonicalToolTargetResolver to the manifest category, then the registry's
   * category-scoped lookup. Names the generated catalog does not know (tools
   * registered at runtime) fall back to the exact registry key.
   */
  private async createWorkflowTool(toolName: string): Promise<any> {
    const { toolRegistry } = await import('../tools/registry');
    const resolution = this.toolTargets.tryResolve(toolName);
    if (resolution.ok) {
      const { category, registryKey, tool } = resolution.target;
      const inCategory = await toolRegistry.createToolForCategory(category, registryKey).catch(() => null) ??
        await toolRegistry.createToolForCategory(category, tool).catch(() => null);
      if (inCategory) return inCategory;
      if (toolRegistry.isRegistered(registryKey)) return toolRegistry.createTool(registryKey);
    }
    if (toolRegistry.isRegistered(toolName)) return toolRegistry.createTool(toolName);

    throw new Error(resolution.ok
      ? `Tool ${ resolution.target.scope } is not registered in this Desktop`
      : resolution.error.message);
  }

  /**
   * Fail the active workflow (and any parent workflows on the nested stack)
   * with `error`. Shared by the walker's `workflow_failed` step and every node
   * whose completion the engine turned into `workflow_failed`.
   */
  private async failActiveWorkflow(state: TState, failedPlaybook: WorkflowPlaybookState, error: string): Promise<TState> {
    const meta = (state as any).metadata;
    let failed: WorkflowPlaybookState = { ...failedPlaybook, status: 'failed', error };
    meta.activeWorkflow = failed;
    if (!(meta.workflowStack?.length > 0)) console.error(`[PlaybookController] Workflow failed: ${ error }`);
    this.emitPlaybookEvent(state, 'workflow_failed', { error });

    // Unwind every nested level (as the walker-crash handler does): settle each
    // sub-workflow failed with the same error, fail the parent node that ran it,
    // then release the root. Popping one level would strand a grandparent.
    while (meta.workflowStack?.length > 0) {
      const parent = meta.workflowStack.pop()!;
      console.error(`[PlaybookController] Sub-workflow failed: ${ error }, propagating to parent node "${ parent.nodeId }"`);
      await this.settlePlaybookExecution(failed, 'failed', error);
      this.emitPlaybookEvent(state, 'node_failed', { nodeId: parent.nodeId, error });

      failed = { ...parent.playbook, status: 'failed', error };
      meta.activeWorkflow = failed;
      this.emitPlaybookEvent(state, 'workflow_failed', { error });
    }

    return await this.releaseWorkflow(state, failed, 'failed', error);
  }

  /**
   * Quota/error-banner screen of an agent's raw answer, run before anything
   * (e.g. an orchestrator evaluation) is appended that would hide the banner
   * from the detector's size/shape limits. Returns the engine's failure step,
   * or undefined when the answer is not a banner.
   */
  private screenRawAgentOutput(playbook: WorkflowPlaybookState, nodeId: string, nodeLabel: string, output: unknown): PlaybookStepResult | undefined {
    const quota = this.quotaErrors.detect(output);
    if (!quota) return undefined;

    return failWorkflow({ ...playbook, pendingDecision: undefined }, new WorkflowQuotaError(nodeLabel, quota, nodeId).message);
  }

  /**
   * When the engine turned a node's completion into `workflow_failed` (quota
   * banner in an agent answer, missing node, …), emit node_failed and fail the
   * run; returns undefined when the step did not fail.
   */
  private async failIfStepFailed(state: TState, step: PlaybookStepResult, nodeId: string, nodeLabel: string): Promise<TState | undefined> {
    if (step.action !== 'workflow_failed') return undefined;
    this.emitPlaybookEvent(state, 'node_failed', { nodeId, nodeLabel, error: step.error });

    return await this.failActiveWorkflow(state, step.updatedPlaybook, step.error);
  }

  /**
   * Tool-call / function failure, matching the sulla-workflows runner: with
   * `continueOnError: true` the node completes with the failure text and
   * `failed: true` and the walk continues (returns undefined, or the released
   * state when that was the last node); otherwise the node and run fail.
   */
  private async applyToolOrFunctionFailure(
    state: TState,
    nodeId: string,
    nodeLabel: string,
    subtype: 'tool-call' | 'function',
    failure: unknown,
  ): Promise<TState | undefined> {
    const meta = (state as any).metadata;
    const handled = this.nodeFailures.handle(meta.activeWorkflow, nodeId, failure);
    if (handled.action === 'workflow_failed') return await this.failIfStepFailed(state, handled, nodeId, nodeLabel);

    meta.activeWorkflow = handled.updatedPlaybook;
    const output = handled.updatedPlaybook.nodeOutputs?.[nodeId]?.result;
    this.emitPlaybookEvent(state, 'node_completed', { nodeId, nodeLabel, output, failed: true });
    this.emitEdgeActivations(state, handled.updatedPlaybook.definition, nodeId, 'outgoing');
    await this.saveCheckpoint(handled.updatedPlaybook, nodeId, nodeLabel, subtype, output);
    this.injectWorkflowMessage(state, `[Workflow ${ subtype === 'tool-call' ? 'Tool Call' : 'Function' } Failed (continueOnError): ${ nodeLabel }]\n${ String(output ?? '') }`, true);

    if (handled.action === 'workflow_completed') {
      this.emitPlaybookEvent(state, 'workflow_completed', {});
      return await this.releaseWorkflow(state, handled.updatedPlaybook, 'completed');
    }

    return undefined;
  }

  /** Ask the human through the one decision funnel: a Decide row and a chat card with the same id. */
  private askHuman(state: TState, reason: WorkflowHumanInputReason, nodeId: string, nodeLabel: string, prompt: string): Promise<string> {
    const meta = (state as any).metadata ?? {};
    return this.humanInput.ask({
      conversationId: String(meta.threadId || ''),
      channel:        String(meta.wsChannel || 'sulla-desktop'),
      reason, nodeId, nodeLabel, prompt,
      executionId:    meta.activeWorkflow?.executionId,
    });
  }

  /** Save the decision this workflow now waits on in its own state, so only that decision's answer resumes it. */
  private awaitHuman(state: TState, wait: WorkflowHumanInputWait): void {
    const active = (state as any).metadata?.activeWorkflow;
    if (active) active.humanInputWait = wait;
    (state as any).metadata.waitingForUser = true;
  }

  /** True when this running workflow execution is paused on exactly this human decision. */
  waitsOnHumanDecision(state: TState, executionId: string, decisionId: string): boolean {
    const active: WorkflowPlaybookState | undefined = (state as any).metadata?.activeWorkflow;
    if (!executionId || !decisionId || active?.status !== 'running' || active.executionId !== executionId) return false;
    return active.pendingDecision?.humanDecisionId === decisionId || active.humanInputWait?.decisionId === decisionId;
  }

  /**
   * Resume a workflow paused on a human decision once that decision is
   * answered (in chat or on Decide). No chat message is sent: the walker
   * re-enters and reads the decision's saved answer. Returns false when this
   * execution is not waiting on that decision; a repeat call after the
   * answer was consumed is therefore a no-op.
   */
  resumeFromHumanDecision(state: TState, executionId: string, decisionId: string): boolean {
    if (!this.waitsOnHumanDecision(state, executionId, decisionId)) return false;
    const runAbort = this.captureRunAbort(state);
    if (runAbort.signal?.aborted) return false;
    if (this.isProcessingPlaybook) {
      this.humanDecisionResumeQueued = true;
      this._continuationQueued = true;
      return true;
    }
    setImmediate(() => {
      if (runAbort.signal?.aborted) return;
      if (this.isProcessingPlaybook) {
        this.humanDecisionResumeQueued = true;
        this._continuationQueued = true;
        return;
      }
      this.processWorkflowPlaybook(state, runAbort).catch(error => console.error('[PlaybookController] Resume from human decision failed:', error));
    });
    return true;
  }

  /**
   * Consume the answer of the decision a hand-back or blocked sub-agent paused
   * on. 'waiting' keeps the workflow paused (another chat message is not the
   * answer); 'resumed' means the answer was applied exactly once.
   */
  private async consumeHumanInputWait(state: TState, signal: AbortSignal | undefined): Promise<'none' | 'waiting' | 'resumed'> {
    const active: WorkflowPlaybookState | undefined = (state as any).metadata?.activeWorkflow;
    const wait = active?.humanInputWait;
    if (!active || !wait) return 'none';
    if (this.consumingDecisions.has(wait.decisionId)) return 'waiting';
    this.consumingDecisions.add(wait.decisionId);
    let answer: string | undefined;
    try { answer = await this.humanInput.answer(wait.decisionId) } finally { this.consumingDecisions.delete(wait.decisionId) }
    throwIfAborted(signal);
    if (answer === undefined) return 'waiting';
    if (active.humanInputWait?.decisionId !== wait.decisionId) return 'waiting';
    // Clear before acting, so a second re-entry can never apply the same answer again.
    delete active.humanInputWait;
    (state as any).metadata.waitingForUser = false;
    if (wait.reason === 'agent-blocked' && wait.escalation) {
      const esc = wait.escalation;
      for (let index = this.pendingEscalations.length - 1; index >= 0; index--) {
        if (this.pendingEscalations[index].nodeId === wait.nodeId) this.pendingEscalations.splice(index, 1);
      }
      const augmentedPrompt = `${ esc.prompt }\n\n[User provided the following input]\n${ answer }`;
      console.log(`[PlaybookController] User answered blocked agent "${ wait.nodeLabel }" (decision ${ wait.decisionId }) — re-launching with the answer`);
      this.pendingSubAgents.set(wait.nodeId, { nodeId: wait.nodeId, nodeLabel: wait.nodeLabel, agentId: esc.agentId, startedAt: Date.now() });
      this.executeSubAgentWithRetry(state, wait.nodeId, esc.agentId, augmentedPrompt, esc.config, wait.nodeLabel, 3);
      this.emitPlaybookEvent(state, 'node_started', { nodeId: wait.nodeId, nodeLabel: wait.nodeLabel, prompt: augmentedPrompt });
      this.injectWorkflowMessage(state, `[Workflow: The user answered blocked sub-agent "${ wait.nodeLabel }" (decision ${ wait.decisionId })]\n${ answer }\n\nThe sub-agent has been re-launched with this answer.`, true);
    } else {
      this.injectWorkflowMessage(state, `[Workflow: The user answered "${ wait.nodeLabel }" (decision ${ wait.decisionId })]\n${ answer }`, true);
    }
    return 'resumed';
  }

  private async ensureWorkflowLease(state: TState, playbook: WorkflowPlaybookState): Promise<void> {
    if (!playbook.executionId) return;
    const existing = this.workflowLeases.get(playbook.executionId);
    if (existing) {
      await existing.assertOwned();
      return;
    }
    const { WorkflowExecutionModel } = await import('../database/models/WorkflowExecutionModel');
    const ownerId = `runtime-${ process.pid }`;
    const token = randomUUID();
    const lease = await WorkflowExecutionModel.acquireLease(playbook.executionId, ownerId, 60000, token);
    if (!lease) throw new WorkflowLeaseLostError(`Workflow lease unavailable for ${ playbook.executionId }`);
    const heartbeat = new WorkflowLeaseHeartbeat(async() => {
      const renewed = await WorkflowExecutionModel.renewHeartbeat(playbook.executionId, ownerId, token, 60000);
      return renewed !== null;
    }, (error) => {
      const meta = (state as any).metadata;
      const active = meta?.activeWorkflow;
      const ownsActiveChain = active?.executionId === playbook.executionId ||
        meta?.workflowStack?.some((entry: any) => entry.playbook?.executionId === playbook.executionId);
      if (!ownsActiveChain) return;
      if (active?.status === 'running') {
        active.status = 'failed';
        active.error = error.message;
      }
      this.pendingSubAgents.clear();
      this.pendingCompletions.length = 0;
      this.pendingFailures.length = 0;
      this.pendingEscalations.length = 0;
      this._continuationQueued = false;
      meta?.options?.abort?.abort?.();
    });
    this.workflowLeases.set(playbook.executionId, heartbeat);
    heartbeat.start();
  }

  private async assertWorkflowOwned(executionId: string): Promise<void> {
    const heartbeat = this.workflowLeases.get(executionId);
    if (!heartbeat) throw new WorkflowLeaseLostError(`Workflow lease unavailable for ${ executionId }`);
    await heartbeat.assertOwned();
  }

  private stopWorkflowLease(executionId: string): void {
    this.workflowLeases.get(executionId)?.stop();
    this.workflowLeases.delete(executionId);
  }

  private async admitNestedWorkflow(
    definition: WorkflowPlaybookState['definition'], payload: unknown, parentExecutionId: string,
  ): Promise<WorkflowPlaybookState> {
    const playbook = createPlaybookState(definition, payload);
    const maxConcurrentRuns = workflowConcurrencyLimit(definition);
    const { WorkflowExecutionModel } = await import('../database/models/WorkflowExecutionModel');
    await WorkflowExecutionModel.admit({
      executionId: playbook.executionId,
      workflowId: definition.id,
      workflowName: definition.name,
      workflowSlug: (definition as any).slug ?? definition.id,
      autoRestart: maxConcurrentRuns > 1 && (definition as any).auto_restart !== false,
      triggerInput: typeof payload === 'string' ? payload : JSON.stringify(payload ?? null),
      parentExecutionId,
    }, { maxConcurrentRuns });
    return playbook;
  }

  private async settlePlaybookExecution(
    playbook: WorkflowPlaybookState,
    outcome: 'completed' | 'failed',
    error?: string,
  ): Promise<boolean> {
    if (this.workflowLeases.has(playbook.executionId)) await this.assertWorkflowOwned(playbook.executionId);
    this.stopWorkflowLease(playbook.executionId);
    const { WorkflowExecutionModel } = await import('../database/models/WorkflowExecutionModel');
    return Boolean(await WorkflowExecutionModel.settle(playbook.executionId, outcome, error));
  }

  // ─── Public API ─────────────────────────────────────────────────

  private captureRunAbort(state: TState): { readonly signal: AbortSignal | undefined } {
    const abort = (state as any).metadata?.options?.abort;
    return { signal: isAbortSignal(abort) ? abort : abort?.signal };
  }

  async processWorkflowPlaybook(state: TState, runAbort = this.captureRunAbort(state)): Promise<TState> {
    const { signal } = runAbort;
    throwIfAborted(signal);
    this.isProcessingPlaybook = true;

    // Scope the workflow routing metadata for the entire playbook walk.
    // BaseNode.wsChatMessage emits `node_thinking` events whenever these
    // are set, so every orchestrator LLM turn inside the loop surfaces
    // its prose into the live stream (attributed to whichever step is
    // currently running). It also gates the subconscious middleware to
    // skip during workflow runs. Saved + restored so returning to
    // non-workflow conversation flow doesn't leave these stamped.
    const prevWorkflowNodeId = (state as any).metadata?.workflowNodeId;
    const prevWorkflowParentChannel = (state as any).metadata?.workflowParentChannel;
    (state as any).metadata.workflowParentChannel = (state as any).metadata?.wsChannel || 'sulla-desktop';

    try {
      const result = await this._processWorkflowPlaybookInner(state, signal);
      throwIfAborted(signal);
      return result;
    } catch (error) {
      throwIfAborted(signal);
      if (!(error instanceof WorkflowLeaseLostError)) throw error;
      const active = (state as any).metadata?.activeWorkflow;
      if (active?.status === 'running') {
        active.status = 'failed';
        active.error = error.message;
      }
      console.warn('[PlaybookController] Stopped after losing durable workflow ownership:', error.message);
      return state;
    } finally {
      const active = (state as any).metadata?.activeWorkflow;
      if (active && active.status !== 'running') {
        this.stopWorkflowLease(active.executionId);
      }
      (state as any).metadata.workflowNodeId = prevWorkflowNodeId;
      (state as any).metadata.workflowParentChannel = prevWorkflowParentChannel;
      this.isProcessingPlaybook = false;

      if (this._continuationQueued) {
        this._continuationQueued = false;
        const resumeQueued = this.humanDecisionResumeQueued;
        this.humanDecisionResumeQueued = false;
        const hasUndrained = resumeQueued || this.pendingCompletions.length > 0 || this.pendingFailures.length > 0 || this.pendingEscalations.length > 0;
        if (hasUndrained && !signal?.aborted) {
          console.log('[PlaybookController] Draining queued continuation after processWorkflowPlaybook unlock');
          setImmediate(async() => {
            if (signal?.aborted) return;
            try {
              await this.processWorkflowPlaybook(state, runAbort);
            } catch (err) {
              console.error('[PlaybookController] Queued continuation failed:', err);
            }
          });
        }
      }
    }
  }

  // ─── Inner Walker ───────────────────────────────────────────────

  private async _processWorkflowPlaybookInner(state: TState, signal: AbortSignal | undefined): Promise<TState> {
    // Reentry belongs to this walk even if a new graph turn has replaced metadata.options.abort.
    const reenterGraph = () => {
      throwIfAborted(signal);
      return this.graph.execute(state, this.graph.getEntryPoint() || undefined, {
        maxIterations: 1000000,
        _isPlaybookReentry: true,
        runAbort: { signal },
      });
    };
    const meta = (state as any).metadata;
    const playbook: WorkflowPlaybookState | undefined = meta?.activeWorkflow;

    console.log(`[PlaybookController] processWorkflowPlaybook called — status=${ playbook?.status }, frontier=[${ playbook?.currentNodeIds?.join(', ') || '' }], completed=${ playbook?.completedNodeIds?.length ?? 0 }, defNodes=${ playbook?.definition?.nodes?.length ?? 0 }, defEdges=${ playbook?.definition?.edges?.length ?? 0 }`);

    if (playbook?.status !== 'running') {
      console.log(`[PlaybookController] Skipping — playbook status is '${ playbook?.status }', not 'running'`);
      return state;
    }

    // Renew independently of frontier progress: a single node may take minutes.
    // Ownership is local to this controller, never inherited from a checkpoint.
    await this.ensureWorkflowLease(state, playbook);
    throwIfAborted(signal);

    // External stop/pause request via `sulla meta/stop_workflow` or
    // `sulla meta/pause_workflow`. Cooperative — we read Redis flags
    // keyed by executionId and honor them on each frontier tick.
    if (playbook.executionId) {
      try {
        const { redisClient } = await import('../database/RedisClient');
        const { stopKey }  = await import('../tools/workflow/stop_workflow');
        const { pauseKey } = await import('../tools/workflow/pause_workflow');

        const stopReason = await redisClient.get(stopKey(playbook.executionId));
        throwIfAborted(signal);
        if (stopReason) {
          console.log(`[PlaybookController] External stop requested for ${ playbook.executionId }: ${ stopReason }`);
          playbookLog('external_stop', { reason: stopReason, workflowId: playbook.workflowId, executionId: playbook.executionId });
          this.emitPlaybookEvent(state, 'workflow_aborted', { reason: stopReason });
          this.pendingSubAgents.clear();
          await redisClient.del(stopKey(playbook.executionId));
          state = await this.releaseWorkflow(state, playbook, 'failed', `Stopped by user: ${ stopReason }`);
          return state;
        }

        const pauseReason = await redisClient.get(pauseKey(playbook.executionId));
        throwIfAborted(signal);
        if (pauseReason) {
          console.log(`[PlaybookController] External pause requested for ${ playbook.executionId }: ${ pauseReason }`);
          playbookLog('external_pause', { reason: pauseReason, workflowId: playbook.workflowId, executionId: playbook.executionId });
          this.emitPlaybookEvent(state, 'workflow_paused', { reason: pauseReason });
          // Do NOT release — just return without advancing the frontier.
          // The next frontier tick will re-check and, once resume_workflow
          // clears the flag, the walker resumes. In-flight work continues.
          return state;
        }
      } catch (err) {
        throwIfAborted(signal);
        // Redis flakiness shouldn't crash the workflow — just log and continue.
        console.warn('[PlaybookController] external stop/pause check failed:', err);
      }
    }

    // ── A hand-back or blocked sub-agent waits on its own decision ──
    // Only that decision's saved answer resumes the workflow; any other chat turn leaves it paused.
    const inputWait = await this.consumeHumanInputWait(state, signal);
    throwIfAborted(signal);
    if (inputWait === 'waiting') {
      (state as any).metadata.waitingForUser = true;
      return state;
    }

    // ── Drain persisted completions/failures/escalations from DB ──
    try {
      const { WorkflowPendingCompletionModel } = await import('../database/models/WorkflowPendingCompletionModel');
      const persistedRecords = await WorkflowPendingCompletionModel.findPending(playbook.executionId);
      throwIfAborted(signal);

      for (const record of persistedRecords) {
        const attrs = record.attributes;
        const alreadyInMemory = (kind: string) => {
          if (kind === 'completion') return this.pendingCompletions.some(c => c.nodeId === attrs.node_id);
          if (kind === 'failure') return this.pendingFailures.some(f => f.nodeId === attrs.node_id);
          if (kind === 'escalation') return this.pendingEscalations.some(e => e.nodeId === attrs.node_id);
          return false;
        };

        const alreadyCompleted = playbook.completedNodeIds.includes(attrs.node_id!);

        if (!alreadyInMemory(attrs.kind!) && !alreadyCompleted) {
          if (attrs.kind === 'completion') {
            this.pendingCompletions.push({ nodeId: attrs.node_id!, nodeLabel: attrs.node_label!, output: attrs.output, threadId: attrs.thread_id ?? undefined });
            console.log(`[PlaybookController] Restored persisted completion for "${ attrs.node_label }" from DB`);
          } else if (attrs.kind === 'failure') {
            this.pendingFailures.push({ nodeId: attrs.node_id!, nodeLabel: attrs.node_label!, error: attrs.error || 'Unknown error' });
            console.log(`[PlaybookController] Restored persisted failure for "${ attrs.node_label }" from DB`);
          } else if (attrs.kind === 'escalation' && attrs.escalation) {
            const esc = attrs.escalation as Record<string, any>;
            this.pendingEscalations.push({
              nodeId:    attrs.node_id!,
              nodeLabel: attrs.node_label!,
              agentId:   esc.agentId || '',
              prompt:    esc.prompt || '',
              config:    esc.config || {},
              question:  esc.question || '',
              threadId:  attrs.thread_id ?? undefined,
            });
            console.log(`[PlaybookController] Restored persisted escalation for "${ attrs.node_label }" from DB`);
          }
        }

        await WorkflowPendingCompletionModel.markDrained(attrs.id!);
      }
    } catch (err) {
      console.warn('[PlaybookController] Failed to drain persisted completions from DB:', err);
    }

    throwIfAborted(signal);

    // ── Reset canvas and replay completed nodes ──
    if (!(playbook as any)._workflowStartedEmitted) {
      this.emitPlaybookEvent(state, 'workflow_started', { workflowId: playbook.workflowId });
      (playbook as any)._workflowStartedEmitted = true;
    }

    for (const [nodeId, output] of Object.entries(playbook.nodeOutputs ?? {})) {
      this.emitPlaybookEvent(state, 'node_completed', {
        nodeId,
        nodeLabel: output.label,
        output:    output.result,
      });
      this.emitEdgeActivations(state, playbook.definition, nodeId, 'outgoing');
    }

    // If there's a pending decision, resolve it
    if (playbook.pendingDecision) {
      const msgs = (state as any).messages;
      const pendingSubtype = playbook.pendingDecision.subtype;

      let resolveContent: string | undefined;

      if (pendingSubtype === 'user-input' && playbook.pendingDecision.humanDecisionId) {
        // The node resumes only from its own decision's saved answer (chat card or Decide), and only once.
        const inputDecisionId = playbook.pendingDecision.humanDecisionId;
        if (this.consumingDecisions.has(inputDecisionId)) return state;
        this.consumingDecisions.add(inputDecisionId);
        try { resolveContent = await this.humanInput.answer(inputDecisionId) } finally { this.consumingDecisions.delete(inputDecisionId) }
        throwIfAborted(signal);
        if (meta.activeWorkflow?.pendingDecision?.humanDecisionId !== inputDecisionId) return state;
      } else if (pendingSubtype === 'user-input') {
        // Checkpoints saved before user-input nodes asked through a decision.
        const lastUser = [...msgs].reverse().find((m: any) => m.role === 'user' && !m.content?.startsWith?.('[Workflow]'));
        resolveContent = lastUser?.content ? String(lastUser.content) : undefined;
      } else {
        const lastAssistant = [...msgs].reverse().find((m: any) => m.role === 'assistant');
        resolveContent = lastAssistant?.content ? String(lastAssistant.content) : undefined;
      }

      if (resolveContent) {
        const pendNodeId = playbook.pendingDecision.nodeId;
        // A human answer (user-input) is never quota-screened; an orchestrator answer is.
        const resolved = resolveDecision(playbook, resolveContent, { fromAgent: pendingSubtype !== 'user-input' });
        meta.activeWorkflow = resolved.updatedPlaybook;

        const pendNodeLabel = this.getPlaybookNodeLabel(playbook, pendNodeId);
        const pendNodeSubtype = this.getPlaybookNodeSubtype(playbook, pendNodeId);
        const pendFailed = await this.failIfStepFailed(state, resolved, pendNodeId, pendNodeLabel);
        if (pendFailed) return pendFailed;
        this.emitPlaybookEvent(state, 'node_completed', {
          nodeId:    pendNodeId,
          nodeLabel: pendNodeLabel,
          output:    resolveContent,
        });
        this.emitEdgeActivations(state, playbook.definition, pendNodeId, 'outgoing');
        await this.saveCheckpoint(resolved.updatedPlaybook, pendNodeId, pendNodeLabel, pendNodeSubtype, resolveContent);

        if (resolved.action === 'workflow_completed' || resolved.action === 'workflow_failed') {
          this.emitPlaybookEvent(state, resolved.action, {});
          const outcome = resolved.action === 'workflow_completed' ? 'completed' : 'failed';
          state = await this.releaseWorkflow(state, resolved.updatedPlaybook, outcome);
          return state;
        }
      } else {
        return state;
      }
    }

    // ── Drain pending sub-agent completions ──
    while (this.pendingCompletions.length > 0) {
      throwIfAborted(signal);
      const completion = this.pendingCompletions.shift()!;
      const pendingEntry = this.pendingSubAgents.get(completion.nodeId);
      this.pendingSubAgents.delete(completion.nodeId);
      const completionLabel = completion.nodeLabel;
      const resultText = typeof completion.output === 'string' ? completion.output : JSON.stringify(completion.output);

      console.log(`[PlaybookController] Draining pending completion for "${ completionLabel }" (node: ${ completion.nodeId })`);

      // Phase 3: Orchestrator evaluates with success criteria (single-agent)
      const pendingSuccessCriteria = (pendingEntry as any)?.successCriteria || '';
      let finalOutput = completion.output;

      const contractMatch = /<completion-contract>([\s\S]*?)<\/completion-contract>/.exec(resultText);
      const contractContent = contractMatch ? contractMatch[1].trim() : null;

      if (pendingSuccessCriteria.trim()) {
        // Screen the raw agent answer now: once the evaluation is appended the
        // combined text exceeds the banner detector's limits (silent green).
        const rawScreen = this.screenRawAgentOutput(meta.activeWorkflow, completion.nodeId, completionLabel, completion.output);
        const rawFailed = rawScreen && await this.failIfStepFailed(state, rawScreen, completion.nodeId, completionLabel);
        if (rawFailed) return rawFailed;

        const evalMsg = `[Sub-agent Complete: ${ completionLabel }]\n\n` +
          (contractContent
            ? `Completion contract response:\n${ contractContent }\n\nFull output:\n${ resultText }\n\n`
            : `Sub-agent output:\n${ resultText }\n\n`) +
          `Evaluate the sub-agent's response against the following success criteria:\n${ pendingSuccessCriteria }\n\n` +
          `If the response meets all criteria, respond with APPROVED and a brief summary of what was delivered.\n` +
          `If it fails any criteria, respond with NEEDS_REVISION and explain what fell short.`;

        this.injectWorkflowMessage(state, evalMsg);
        state = await reenterGraph();

        const evalResponse = (state as any).messages?.[(state as any).messages.length - 1];
        const evalText = typeof evalResponse?.content === 'string' ? evalResponse.content : '';
        finalOutput = `${ resultText }\n\n[Orchestrator Evaluation — automated internal quality-check note generated by this workflow's own orchestrator, not a message from a person or another party]\n${ evalText }`;
      }

      const completed = completeSubAgent(meta.activeWorkflow, completion.nodeId, finalOutput, completion.threadId, { fromAgent: true });
      meta.activeWorkflow = completed.updatedPlaybook;
      const completionFailed = await this.failIfStepFailed(state, completed, completion.nodeId, completionLabel);
      if (completionFailed) return completionFailed;

      const finalResultText = typeof finalOutput === 'string' ? finalOutput : JSON.stringify(finalOutput);
      this.emitPlaybookEvent(state, 'node_completed', { nodeId: completion.nodeId, nodeLabel: completionLabel, output: finalResultText, threadId: completion.threadId });
      this.emitEdgeActivations(state, meta.activeWorkflow.definition, completion.nodeId, 'outgoing');
      await this.saveCheckpoint(completed.updatedPlaybook, completion.nodeId, completionLabel, 'agent', finalResultText);

      if (!pendingSuccessCriteria.trim()) {
        const handBack = parseHandBack(resultText);
        const resultMsg = `[Workflow Node Complete: ${ completionLabel }]\nSummary: ${ handBack.summary }\nNeeds user input: ${ handBack.needsUserInput ? 'yes' : 'no' }`;
        this.injectWorkflowMessage(state, resultMsg, !handBack.needsUserInput);
      }

      const handBack = parseHandBack(resultText);

      if (handBack.needsUserInput) {
        console.log(`[PlaybookController] Node "${ completionLabel }" needs user input — pausing workflow`);
        this.emitPlaybookEvent(state, 'workflow_paused', { nodeId: completion.nodeId, nodeLabel: completionLabel, reason: 'needs_user_input', summary: handBack.summary });

        if (this.pendingCompletions.length > 0) {
          const execId = meta.activeWorkflow?.executionId;
          if (execId) {
            try {
              const { WorkflowPendingCompletionModel } = await import('../database/models/WorkflowPendingCompletionModel');
              for (const remaining of this.pendingCompletions) {
                await WorkflowPendingCompletionModel.saveCompletion({ executionId: execId, nodeId: remaining.nodeId, nodeLabel: remaining.nodeLabel, output: remaining.output, threadId: remaining.threadId });
              }
              console.log(`[PlaybookController] Persisted ${ this.pendingCompletions.length } undrained completions before needsUserInput pause`);
            } catch (e) { console.warn('[PlaybookController] Failed to persist undrained completions:', e) }
          }
        }

        const handBackDecisionId = await this.askHuman(state, 'needs-user-input', completion.nodeId, completionLabel, handBack.summary);
        throwIfAborted(signal);
        this.awaitHuman(state, { decisionId: handBackDecisionId, reason: 'needs-user-input', nodeId: completion.nodeId, nodeLabel: completionLabel });
        const pauseMsg = `[Workflow Paused: "${ completionLabel }" needs user input]\n` +
          `${ handBack.summary }\n\n` +
          `The workflow is paused. The question is saved as decision ${ handBackDecisionId } in this chat and in Decide. ` +
          `Do not repeat or re-ask it; the workflow resumes from that decision's answer.`;
        this.injectWorkflowMessage(state, pauseMsg);

        return state;
      }

      if (completed.action === 'workflow_completed') {
        this.emitPlaybookEvent(state, 'workflow_completed', {});
        state = await this.releaseWorkflow(state, completed.updatedPlaybook, 'completed');
        return state;
      }
    }

    // ── Drain pending sub-agent failures ──
    while (this.pendingFailures.length > 0) {
      throwIfAborted(signal);
      const failure = this.pendingFailures.shift()!;
      this.pendingSubAgents.delete(failure.nodeId);

      console.error(`[PlaybookController] Draining pending failure for "${ failure.nodeLabel }" (node: ${ failure.nodeId }): ${ failure.error }`);

      this.emitPlaybookEvent(state, 'node_failed', { nodeId: failure.nodeId, nodeLabel: failure.nodeLabel, error: failure.error });

      const escalationMsg = `[Workflow Node Failed: ${ failure.nodeLabel }]\n` +
        `The sub-agent "${ failure.nodeLabel }" failed.\n` +
        `Error: ${ failure.error }\n\n` +
        `If this failure is unrecoverable and the workflow cannot continue, you may abort it by responding with:\n` +
        `<ABORT_WORKFLOW>Reason the workflow cannot continue</ABORT_WORKFLOW>\n\n` +
        `Otherwise, tell the user what happened and ask what they'd like to do.`;
      this.injectWorkflowMessage(state, escalationMsg);
    }

    // ── Drain pending sub-agent escalations ──
    if (this.pendingEscalations.length > 0) {
      const esc = this.pendingEscalations[0];
      const msgs = (state as any).messages;

      // Locked core routines run unattended and their baked task text is the
      // trusted execution contract. A blocked child cannot be resolved by a
      // human chat turn, so leaving it in the normal escalation path creates a
      // permanently-running scheduled execution. Fail closed and let the
      // routine health surfaces report the exact blocker instead.
      const blockedCoreError = lockedCoreBlockedError(
        await this.isLockedCoreRoutine(playbook.workflowId),
        esc.nodeLabel,
        esc.question,
      );

      if (blockedCoreError) {
        const error = blockedCoreError;

        this.pendingEscalations.shift();
        this.pendingSubAgents.delete(esc.nodeId);
        playbookLog('core_routine_agent_blocked', {
          workflowId: playbook.workflowId,
          executionId: playbook.executionId,
          nodeId:       esc.nodeId,
          label:        esc.nodeLabel,
          errorPreview: error.slice(0, 500),
        });
        this.emitPlaybookEvent(state, 'node_failed', { nodeId: esc.nodeId, nodeLabel: esc.nodeLabel, error });
        const failedPlaybook = { ...playbook, status: 'failed' as const, error };

        this.emitPlaybookEvent(state, 'workflow_failed', { error });
        state = await this.releaseWorkflow(state, failedPlaybook, 'failed', error);
        return state;
      }

      if (!esc.orchestratorAttempted) {
        console.log(`[PlaybookController] Sub-agent "${ esc.nodeLabel }" blocked — asking orchestrator to answer: ${ esc.question.slice(0, 200) }`);

        esc.orchestratorAttempted = true;

        const orchestratorPrompt =
          `[Workflow: Sub-agent "${ esc.nodeLabel }" has a question]\n` +
          `The sub-agent is blocked and needs an answer before it can continue.\n\n` +
          `Sub-agent's question:\n${ esc.question }\n\n` +
          `You are the orchestrator. Based on the workflow context and conversation history, ` +
          `decide if YOU can answer this question or if it must go to the user.\n\n` +
          `Respond with exactly ONE of these XML blocks:\n\n` +
          `If you CAN answer:\n` +
          `<SUB_AGENT_ANSWER>Your answer here</SUB_AGENT_ANSWER>\n\n` +
          `If you CANNOT answer (needs human judgment, credentials, or info you don't have):\n` +
          `<SUB_AGENT_ESCALATE>Brief explanation of what the user needs to decide</SUB_AGENT_ESCALATE>\n\n` +
          `If the workflow is stuck and cannot continue (repeated failures, unrecoverable errors):\n` +
          `<ABORT_WORKFLOW>Reason the workflow cannot continue</ABORT_WORKFLOW>\n\n` +
          `Do NOT use send_notification_to_human — reply directly with one of the XML blocks above.`;

        this.injectWorkflowMessage(state, orchestratorPrompt);
        (state as any).metadata._muteWsChat = true;
        state = await reenterGraph();
        (state as any).metadata._muteWsChat = false;

        const lastAssistant = [...msgs].reverse().find((m: any) => m.role === 'assistant');
        const response = lastAssistant?.content ? String(lastAssistant.content) : '';

        const abortEscState = await this.handleAbortIfSignalled(state, response);
        if (abortEscState) return abortEscState;

        const answerMatch = /<SUB_AGENT_ANSWER>([\s\S]*?)<\/SUB_AGENT_ANSWER>/i.exec(response);
        const escalateMatch = /<SUB_AGENT_ESCALATE>([\s\S]*?)<\/SUB_AGENT_ESCALATE>/i.exec(response);

        if (answerMatch && !escalateMatch) {
          const orchestratorAnswer = answerMatch[1].trim();
          this.pendingEscalations.shift();
          const augmentedPrompt = `${ esc.prompt }\n\n[The orchestrating agent provided the following answer to your question]\n${ orchestratorAnswer }`;
          const maxRetries = 3;

          console.log(`[PlaybookController] Orchestrator answered blocked agent "${ esc.nodeLabel }" — re-launching with answer: ${ orchestratorAnswer.slice(0, 200) }`);

          this.pendingSubAgents.set(esc.nodeId, {
            nodeId:    esc.nodeId,
            nodeLabel: esc.nodeLabel,
            agentId:   esc.agentId,
            startedAt: Date.now(),
          });

          this.executeSubAgentWithRetry(state, esc.nodeId, esc.agentId, augmentedPrompt, esc.config, esc.nodeLabel, maxRetries);
          this.emitPlaybookEvent(state, 'node_started', { nodeId: esc.nodeId, nodeLabel: esc.nodeLabel, prompt: augmentedPrompt });

          const narrateMsg = `[Workflow: Answered sub-agent "${ esc.nodeLabel }"]\n` +
            `The sub-agent asked: ${ esc.question.slice(0, 300) }\n` +
            `I answered: ${ orchestratorAnswer.slice(0, 300) }\n\n` +
            `The sub-agent has been re-launched and is continuing its work.`;
          this.injectWorkflowMessage(state, narrateMsg);
          state = await reenterGraph();
          return state;
        }

        console.log(`[PlaybookController] Orchestrator escalated blocked agent "${ esc.nodeLabel }" to user`);
      }

      // Phase 2: Escalate to the human through one decision. Only that decision's saved
      // answer re-launches the sub-agent (consumeHumanInputWait); the next chat message never does.
      console.log(`[PlaybookController] Sub-agent "${ esc.nodeLabel }" blocked — pausing workflow for user input: ${ esc.question.slice(0, 200) }`);

      this.emitPlaybookEvent(state, 'workflow_paused', {
        nodeId:    esc.nodeId,
        nodeLabel: esc.nodeLabel,
        reason:    'agent_blocked',
        summary:   esc.question.slice(0, 500),
      });

      const blockedDecisionId = await this.askHuman(state, 'agent-blocked', esc.nodeId, esc.nodeLabel, esc.question);
      throwIfAborted(signal);
      this.pendingEscalations.shift();
      this.awaitHuman(state, {
        decisionId: blockedDecisionId, reason: 'agent-blocked', nodeId: esc.nodeId, nodeLabel: esc.nodeLabel,
        escalation: { agentId: esc.agentId, prompt: esc.prompt, config: esc.config, question: esc.question },
      });
      const pauseMsg = `[Workflow Paused: Sub-agent "${ esc.nodeLabel }" is blocked and needs user input]\n` +
        `${ esc.question }\n\n` +
        `The orchestrator could not answer this question. It is saved as decision ${ blockedDecisionId } in this chat and in Decide. ` +
        `Do not repeat or re-ask it. The workflow is paused until the user answers.`;

      this.injectWorkflowMessage(state, pauseMsg);
      return state;
    }

    // ── Inject pending sub-agent status ──
    if (this.pendingSubAgents.size > 0) {
      const now = Date.now();
      const lines = [...this.pendingSubAgents.values()].map(sa => {
        const elapsed = Math.round((now - sa.startedAt) / 1000);
        const mins = Math.floor(elapsed / 60);
        const secs = elapsed % 60;
        const duration = mins > 0 ? `${ mins }m ${ secs }s` : `${ secs }s`;
        return `- "${ sa.nodeLabel }" (node: ${ sa.nodeId }) — running for ${ duration }`;
      });

      const statusBlock = `[Active Workflow Sub-Agents]\n${ lines.join('\n') }\n\n` +
        `These agents are working in the background as part of the active workflow.\n` +
        `Do not duplicate their work. You can tell the user about their progress or help with other things.\n\n` +
        `If the workflow is stuck in an unrecoverable state, you may abort it by responding with:\n` +
        `<ABORT_WORKFLOW>Reason the workflow cannot continue</ABORT_WORKFLOW>`;
      this.injectWorkflowMessage(state, statusBlock, true);
    }

    // Process steps until we need the agent or workflow completes
    console.log(`[PlaybookController] Entering walker loop`);
    playbookLog('walker_loop_enter', {
      playbookStatus: meta.activeWorkflow?.status,
      workflowSlug:   meta.activeWorkflow?.definition?.id,
      cycleComplete:  (state as any).metadata.cycleComplete,
      waitingForUser: (state as any).metadata.waitingForUser,
    });
    const continueProcessing = true;
    try {
      while (continueProcessing) {
        throwIfAborted(signal);
        const currentPlaybook: WorkflowPlaybookState = meta.activeWorkflow;
        if (currentPlaybook?.status !== 'running') {
          playbookLog('walker_loop_break', { reason: 'playbook_not_running', status: currentPlaybook?.status });
          break;
        }

        await this.ensureWorkflowLease(state, currentPlaybook);
        throwIfAborted(signal);
        const step: PlaybookStepResult = processNextStep(currentPlaybook);
        meta.activeWorkflow = step.updatedPlaybook;

        // Stamp the current step's nodeId on the state so any graph.execute
        // call inside this iteration attributes orchestrator thoughts to
        // that specific node in the live stream. Previous iterations may
        // have stamped a different node; overwriting each turn keeps the
        // attribution fresh as the playbook walks.
        const stepNodeId = (step as any).nodeId;
        if (stepNodeId) (state as any).metadata.workflowNodeId = stepNodeId;

        playbookLog('walker_step', {
          action:         step.action,
          nodeId:         (step as any).nodeId || 'n/a',
          playbookStatus: step.updatedPlaybook?.status,
          prompt:         (step as any).prompt ? String((step as any).prompt).slice(0, 200) : undefined,
        });
        console.log(`[PlaybookController] Step action=${ step.action }, nodeId=${ (step as any).nodeId || 'n/a' }, playbookStatus=${ step.updatedPlaybook?.status }`);

        switch (step.action) {
        case 'prompt_orchestrator': {
          const opNodeId = step.nodeId;
          const opLabel = this.getPlaybookNodeLabel(currentPlaybook, opNodeId);

          playbookLog('orchestrator_prompt_start', {
            nodeId:         opNodeId,
            label:          opLabel,
            promptLength:   step.prompt?.length,
            promptPreview:  String(step.prompt).slice(0, 200),
            cycleComplete:  (state as any).metadata.cycleComplete,
            waitingForUser: (state as any).metadata.waitingForUser,
            iterations:     (state as any).metadata.iterations,
            messageCount:   (state as any).messages?.length,
          });

          this.emitEdgeActivations(state, currentPlaybook.definition, opNodeId, 'incoming');
          this.emitPlaybookEvent(state, 'node_started', { nodeId: opNodeId, nodeLabel: opLabel, prompt: step.prompt });

          this.injectWorkflowMessage(state, step.prompt);
          // workflowNodeId/workflowParentChannel are already scoped at the
          // top of processWorkflowPlaybook + stamped per loop iteration.
          state = await reenterGraph();

          let opMsgs = (state as any).messages;
          let opLastAssistant = [...opMsgs].reverse().find((m: any) => m.role === 'assistant');
          let opResult: string | any = opLastAssistant?.content ?? '';

          playbookLog('orchestrator_prompt_raw_response', {
            nodeId:        opNodeId,
            label:         opLabel,
            resultType:    typeof opResult,
            isArray:       Array.isArray(opResult),
            contentBlocks: Array.isArray(opResult) ? opResult.map((b: any) => ({ type: b.type, textLen: b.type === 'text' ? b.text?.length : undefined })) : undefined,
            stringLen:     typeof opResult === 'string' ? opResult.length : undefined,
            cycleComplete: (state as any).metadata.cycleComplete,
            iterations:    (state as any).metadata.iterations,
            messageCount:  (state as any).messages?.length,
          });

          const isToolUseOnly = Array.isArray(opResult) &&
          opResult.length > 0 &&
          opResult.every((block: any) => block.type === 'tool_use');
          const opText = Array.isArray(opResult)
            ? opResult.filter((b: any) => b.type === 'text').map((b: any) => b.text).join('\n').trim()
            : String(opResult).trim();

          const abortState = await this.handleAbortIfSignalled(state, opText || String(opResult));
          if (abortState) return abortState;

          if (isToolUseOnly || opText.length < 10) {
            playbookLog('orchestrator_prompt_retry', {
              nodeId:      opNodeId,
              label:       opLabel,
              reason:      isToolUseOnly ? 'tool_use_only' : 'text_too_short',
              textLength:  opText.length,
              textPreview: opText.slice(0, 100),
            });
            console.warn(`[PlaybookController] Orchestrator prompt "${ opLabel }" exited without valid text output — re-prompting`);
            this.injectWorkflowMessage(state,
              `[Workflow: Missing Required Output — "${ opLabel }"]\n\n` +
            `You ended your turn without providing the text output that this workflow node requires. ` +
            `The downstream nodes cannot proceed without it.\n\n` +
            `Original instructions:\n${ step.prompt }\n\n` +
            `You MUST produce a substantive text response now. This is the output that will be ` +
            `passed to the next step in the workflow. Do not end your turn until you have provided it.`);

            // Scoping already set at the playbook level + per loop iteration.
            state = await reenterGraph();

            opMsgs = (state as any).messages;
            opLastAssistant = [...opMsgs].reverse().find((m: any) => m.role === 'assistant');
            opResult = opLastAssistant?.content ?? '';

            playbookLog('orchestrator_prompt_retry_result', {
              nodeId:     opNodeId,
              label:      opLabel,
              resultType: typeof opResult,
              isArray:    Array.isArray(opResult),
              textLen:    Array.isArray(opResult)
                ? opResult.filter((b: any) => b.type === 'text').map((b: any) => b.text).join('').length
                : String(opResult).length,
            });
          }

          // An agent-error surface (provider 402/401, timeout, …) is the node's
          // failure report, not its output — fail the node and the run so
          // routine_run_history and the digest don't record green (#570 lane).
          const opFinalText = Array.isArray(opResult)
            ? opResult.filter((b: any) => b.type === 'text').map((b: any) => b.text).join('\n').trim()
            : String(opResult).trim();
          const opAgentError = detectAgentNodeError(opLastAssistant, opFinalText);

          if (opAgentError) {
            playbookLog('orchestrator_prompt_agent_error', {
              nodeId:       opNodeId,
              label:        opLabel,
              errorPreview: opAgentError.slice(0, 300),
            });
            console.error(`[PlaybookController] Agent error in orchestrator prompt "${ opLabel }" — failing workflow: ${ opAgentError.slice(0, 200) }`);
            this.emitPlaybookEvent(state, 'node_failed', { nodeId: opNodeId, nodeLabel: opLabel, error: opAgentError });
            const opFailedPlaybook = { ...meta.activeWorkflow, status: 'failed', error: opAgentError };
            this.emitPlaybookEvent(state, 'workflow_failed', { error: opAgentError });
            state = await this.releaseWorkflow(state, opFailedPlaybook, 'failed', opAgentError);
            return state;
          }

          playbookLog('orchestrator_prompt_complete', {
            nodeId:        opNodeId,
            label:         opLabel,
            outputType:    typeof opResult,
            outputLength:  typeof opResult === 'string' ? opResult.length : JSON.stringify(opResult).length,
            outputPreview: (typeof opResult === 'string' ? opResult : JSON.stringify(opResult)).slice(0, 300),
          });

          const opCompleted = completeSubAgent(meta.activeWorkflow, opNodeId, opResult, undefined, { fromAgent: true });
          meta.activeWorkflow = opCompleted.updatedPlaybook;
          const opFailed = await this.failIfStepFailed(state, opCompleted, opNodeId, opLabel);
          if (opFailed) return opFailed;

          this.emitPlaybookEvent(state, 'node_completed', { nodeId: opNodeId, nodeLabel: opLabel, output: opResult });
          this.emitEdgeActivations(state, currentPlaybook.definition, opNodeId, 'outgoing');
          await this.saveCheckpoint(opCompleted.updatedPlaybook, opNodeId, opLabel, 'orchestrator-prompt', opResult);

          if (opCompleted.action === 'workflow_completed') {
            this.emitPlaybookEvent(state, 'workflow_completed', {});
            state = await this.releaseWorkflow(state, opCompleted.updatedPlaybook, 'completed');
            return state;
          }
          break;
        }

        case 'prompt_agent': {
          playbookLog('prompt_agent_start', {
            nodeId:        step.updatedPlaybook.pendingDecision?.nodeId,
            promptLength:  step.prompt?.length,
            promptPreview: String(step.prompt).slice(0, 200),
          });
          const decisionNodeId = step.updatedPlaybook.pendingDecision?.nodeId;
          if (decisionNodeId) {
            this.emitEdgeActivations(state, step.updatedPlaybook.definition, decisionNodeId, 'incoming');
            this.emitPlaybookEvent(state, 'node_started', {
              nodeId:    decisionNodeId,
              nodeLabel: this.getPlaybookNodeLabel(step.updatedPlaybook, decisionNodeId),
              prompt:    step.prompt,
            });
          }
          this.injectWorkflowMessage(state, step.prompt);
          state = await reenterGraph();

          const pendingPlaybook: WorkflowPlaybookState | undefined = meta.activeWorkflow;
          if (pendingPlaybook?.pendingDecision) {
            const msgs = (state as any).messages;
            const lastAssistant = [...msgs].reverse().find((m: any) => m.role === 'assistant');
            if (lastAssistant?.content) {
              const abortAgentState = await this.handleAbortIfSignalled(state, String(lastAssistant.content));
              if (abortAgentState) return abortAgentState;

              // Don't let an agent-error surface resolve a decision branch —
              // fail the node and the run instead.
              const decisionAgentError = detectAgentNodeError(lastAssistant, String(lastAssistant.content).trim());

              if (decisionAgentError) {
                const failNodeId = pendingPlaybook.pendingDecision?.nodeId;
                const failNodeLabel = failNodeId ? this.getPlaybookNodeLabel(pendingPlaybook, failNodeId) : 'decision';

                playbookLog('prompt_agent_agent_error', {
                  nodeId:       failNodeId,
                  label:        failNodeLabel,
                  errorPreview: decisionAgentError.slice(0, 300),
                });
                console.error(`[PlaybookController] Agent error in decision node "${ failNodeLabel }" — failing workflow: ${ decisionAgentError.slice(0, 200) }`);
                this.emitPlaybookEvent(state, 'node_failed', { nodeId: failNodeId, nodeLabel: failNodeLabel, error: decisionAgentError });
                const decisionFailedPlaybook = { ...meta.activeWorkflow, status: 'failed', error: decisionAgentError };
                this.emitPlaybookEvent(state, 'workflow_failed', { error: decisionAgentError });
                state = await this.releaseWorkflow(state, decisionFailedPlaybook, 'failed', decisionAgentError);
                return state;
              }

              const resolvedNodeId = pendingPlaybook.pendingDecision?.nodeId;
              // The orchestrator wrote this answer, so it is quota/error-banner screened.
              const resolved = resolveDecision(pendingPlaybook, String(lastAssistant.content), { fromAgent: true });
              meta.activeWorkflow = resolved.updatedPlaybook;
              if (resolved.action === 'workflow_failed') {
                const failedNodeId = resolvedNodeId ?? 'decision';
                return (await this.failIfStepFailed(state, resolved, failedNodeId, resolvedNodeId ? this.getPlaybookNodeLabel(pendingPlaybook, resolvedNodeId) : 'decision'))!;
              }
              if (resolvedNodeId) {
                const rNodeLabel = this.getPlaybookNodeLabel(pendingPlaybook, resolvedNodeId);
                const rNodeSubtype = this.getPlaybookNodeSubtype(pendingPlaybook, resolvedNodeId);
                this.emitPlaybookEvent(state, 'node_completed', {
                  nodeId:    resolvedNodeId,
                  nodeLabel: rNodeLabel,
                  output:    lastAssistant.content,
                });
                this.emitEdgeActivations(state, pendingPlaybook.definition, resolvedNodeId, 'outgoing');
                await this.saveCheckpoint(resolved.updatedPlaybook, resolvedNodeId, rNodeLabel, rNodeSubtype, lastAssistant.content);
              }
              if (resolved.action === 'workflow_completed' || resolved.action === 'workflow_failed') {
                this.emitPlaybookEvent(state, resolved.action, {});
                const outcome = resolved.action === 'workflow_completed' ? 'completed' : 'failed';
                state = await this.releaseWorkflow(state, resolved.updatedPlaybook, outcome);
                return state;
              }
              break;
            }
          }
          return state;
        }

        case 'spawn_sub_agent': {
          const subNodeLabel = this.getPlaybookNodeLabel(currentPlaybook, step.nodeId);
          const isIntegrationCall = step.agentId === '__integration_call__';
          playbookLog('spawn_sub_agent', {
            nodeId:        step.nodeId,
            label:         subNodeLabel,
            agentId:       step.agentId,
            isIntegrationCall,
            promptLength:  step.prompt?.length,
            promptPreview: String(step.prompt).slice(0, 200),
          });

          this.emitEdgeActivations(state, currentPlaybook.definition, step.nodeId, 'incoming');
          this.emitPlaybookEvent(state, 'node_started', { nodeId: step.nodeId, nodeLabel: subNodeLabel, prompt: step.prompt });

          if (isIntegrationCall) {
            const preCallDesc = (step.config.preCallDescription as string) || '';
            const toolInfo = `Integration: ${ step.config.integrationSlug || 'unknown' }\nEndpoint: ${ step.config.endpointName || 'unknown' }`;
            const paramSummary = Object.entries((step.config.defaults as Record<string, string>) || {})
              .map(([k, v]) => `  ${ k }: ${ v }`)
              .join('\n');

            const validatePrompt = `[Workflow Tool Call: ${ subNodeLabel }]\n${ toolInfo }\n${ paramSummary ? `\nParameters:\n${ paramSummary }` : '' }\n${ preCallDesc ? `\nDescription: ${ preCallDesc }` : '' }\n\nValidate these parameters. The tool will execute after your review.`;
            this.injectWorkflowMessage(state, validatePrompt);
            state = await this.raceWithParentTurnTimeout(
              `Integration call "${ subNodeLabel }" — parameter validation`,
              reenterGraph,
            );

            try {
              const result = await this.executeSubAgent(state, step.nodeId, step.agentId, step.prompt, step.config);
              throwIfAborted(signal);
              const resultText = typeof result.output === 'string' ? result.output : JSON.stringify(result.output);

              this.injectWorkflowMessage(state, `[Tool Call Result: ${ subNodeLabel }]\n${ resultText }`, true);

              const completed = completeSubAgent(meta.activeWorkflow, step.nodeId, result.output, result.threadId, { fromAgent: false });
              meta.activeWorkflow = completed.updatedPlaybook;
              const integrationFailed = await this.failIfStepFailed(state, completed, step.nodeId, subNodeLabel);
              if (integrationFailed) return integrationFailed;

              this.emitPlaybookEvent(state, 'node_completed', { nodeId: step.nodeId, nodeLabel: subNodeLabel, output: resultText });
              this.emitEdgeActivations(state, currentPlaybook.definition, step.nodeId, 'outgoing');
              await this.saveCheckpoint(completed.updatedPlaybook, step.nodeId, subNodeLabel, 'integration-call', resultText);

              if (completed.action === 'workflow_completed') {
                this.emitPlaybookEvent(state, 'workflow_completed', {});
                state = await this.releaseWorkflow(state, completed.updatedPlaybook, 'completed');
                return state;
              }
            } catch (err: any) {
              if (err?.name === 'AbortError') throw err;
              throwIfAborted(signal);
              console.error(`[PlaybookController] Tool call failed:`, err);
              this.emitPlaybookEvent(state, 'node_failed', { nodeId: step.nodeId, nodeLabel: subNodeLabel, error: err.message || String(err) });
              const failedPlaybook = { ...meta.activeWorkflow, status: 'failed', error: err.message || String(err) };
              this.emitPlaybookEvent(state, 'workflow_failed', { error: err.message || String(err) });
              state = await this.releaseWorkflow(state, failedPlaybook, 'failed', err.message || String(err));
              return state;
            }
          } else {
          // Agent Node: orchestrator-mediated deployment
            const agentName = (step.config.agentName as string) || step.agentId || 'default';
            const additionalPrompt = (step.config.additionalPrompt as string) || '';
            const completionContract = (step.config.completionContract as string) || '';
            const successCriteria = (step.config.successCriteria as string) || '';

            // Phase 1: Ask the orchestrator to formulate the sub-agent's
            // message for ordinary workflows. Locked core routines are baked,
            // hashed task definitions; sending their trusted instructions
            // through another LLM turn can silently replace the task (including
            // with a refusal). Execute that configured task verbatim instead.
            const isLockedCoreRoutine = await this.isLockedCoreRoutine(currentPlaybook.workflowId);
            throwIfAborted(signal);
            let orchestratorResponse = '';

            if (!isLockedCoreRoutine) {
              let formationMsg = `[Workflow: Deploying Agent — ${ subNodeLabel }]\n` +
              `Agent type: ${ agentName }\n\n`;

              if (step.prompt.trim()) {
                formationMsg += `Here are your instructions for deploying this sub-agent:\n${ step.prompt }\n\n`;
              }

              formationMsg += `Formulate the complete task message that will be sent to this sub-agent. Be specific about:\n` +
              `1. What the sub-agent needs to accomplish\n` +
              `2. What completion contract to follow — describe the exact format and content for its final deliverable\n\n`;

              if (completionContract.trim()) {
                formationMsg += `The workflow expects this completion structure:\n${ completionContract }\n\n`;
              }

              formationMsg += `The sub-agent's final response MUST be wrapped in <completion-contract> XML tags.\n` +
              `Include these requirements in your message to the sub-agent.\n\n` +
              `## Delegation\n` +
              `You may delegate work to multiple agents by wrapping each task in a <PROMPT> tag.\n` +
              `Each <PROMPT> spawns one agent in parallel. Attributes:\n` +
              `  agentId="name" (optional — defaults to "${ agentName }")\n` +
              `  label="description" (optional — names the result for downstream reference)\n\n` +
              `Example:\n` +
              `<PROMPT agentId="observer" label="Financial">Watch for financial signals...</PROMPT>\n` +
              `<PROMPT agentId="observer" label="Emotional">Watch for emotional patterns...</PROMPT>\n\n` +
              `If you don't use <PROMPT> tags, your entire response is sent as a single task to the configured agent.\n\n` +
              `Respond with the message(s) to send to the sub-agent(s).`;

              this.injectWorkflowMessage(state, formationMsg);
              (state as any).metadata._muteWsChat = true;
              state = await this.raceWithParentTurnTimeout(
                `Agent dispatch "${ subNodeLabel }" — formulate sub-agent task`,
                reenterGraph,
              );
              (state as any).metadata._muteWsChat = false;

              const lastMsg = (state as any).messages?.[(state as any).messages.length - 1];

              orchestratorResponse = typeof lastMsg?.content === 'string' ? lastMsg.content : '';

              const abortFormState = await this.handleAbortIfSignalled(state, orchestratorResponse);
              if (abortFormState) return abortFormState;
            } else {
              orchestratorResponse = resolveAgentTaskForDispatch(true, step.prompt, '');
              playbookLog('core_routine_task_direct', {
                workflowId: currentPlaybook.workflowId,
                executionId: currentPlaybook.executionId,
                nodeId:       step.nodeId,
                label:        subNodeLabel,
                promptLength: orchestratorResponse.length,
              });
            }

            const parsedPrompts = parsePromptTags(orchestratorResponse);
            const singleAgentOnly = step.config.maxAgents === 1;
            if (singleAgentOnly && parsedPrompts.length > 1) {
              const error = 'Agent node maxAgents: 1 forbids parallel prompt dispatch.';
              return await this.releaseWorkflow(state, { ...meta.activeWorkflow, status: 'failed', error }, 'failed', error);
            }
            const cleanedMessage = singleAgentOnly && parsedPrompts.length === 1
              ? parsedPrompts[0].content
              : orchestratorResponse
              .replace(/<PROMPT[^>]*>[\s\S]*?<\/PROMPT>/gi, '')
              .replace(/SPAWN_COUNT:\s*\d+\s*/gi, '')
              .trim();

            const contractWrapper = `\nIMPORTANT: When you have completed your task, you MUST wrap your final deliverable in <completion-contract> XML tags:\n` +
            `<completion-contract>\nYour final response here\n</completion-contract>`;

            // Phase 2: Launch sub-agent(s)
            if (parsedPrompts.length > 0 && !singleAgentOnly) {
            // Batch delegation
              const cappedPrompts = parsedPrompts.slice(0, 10);
              console.log(`[PlaybookController] Orchestrator delegated ${ cappedPrompts.length } prompts for "${ subNodeLabel }"`);
              this.emitPlaybookEvent(state, 'node_parallel_spawn', { nodeId: step.nodeId, nodeLabel: subNodeLabel, count: cappedPrompts.length });

              const delegationSummary = cappedPrompts.map((pp, i) =>
                `  ${ i + 1 }. [${ pp.label || `prompt-${ i }` }] (agent: ${ pp.agentId || agentName })`,
              ).join('\n');
              this.injectWorkflowMessage(state, `[Workflow: Agent Delegation — ${ subNodeLabel }]\nSpawning ${ cappedPrompts.length } agents in parallel:\n${ delegationSummary }\n\nAll agents are launching now.`);
              state = await this.raceWithParentTurnTimeout(
                `Agent dispatch "${ subNodeLabel }" — delegation announcement`,
                reenterGraph,
              );

              const parallelPromises = cappedPrompts.map((pp, i) => {
                const promptParts: string[] = [];
                if (additionalPrompt.trim()) promptParts.push(additionalPrompt);
                promptParts.push(pp.content);
                promptParts.push(contractWrapper);
                const fullPrompt = promptParts.join('\n\n');
                const effectiveAgentId = pp.agentId || step.agentId;
                const instanceId = `${ step.nodeId }-prompt-${ i }`;

                return this.executeSubAgent(state, instanceId, effectiveAgentId, fullPrompt, step.config)
                  .then(result => ({ index: i, label: pp.label || `prompt-${ i }`, result, error: null as string | null }))
                  .catch((err: any) => ({ index: i, label: pp.label || `prompt-${ i }`, result: null as { output: unknown; threadId?: string; contractStatus: 'done' | 'blocked' | 'no_contract' } | null, error: err.message || String(err) }));
              });

              const results = await Promise.allSettled(parallelPromises);
              throwIfAborted(signal);

              const successes: { index: number; label: string; resultText: string; threadId?: string }[] = [];
              const failures: { index: number; label: string; error: string }[] = [];

              for (const outcome of results) {
                if (outcome.status === 'fulfilled') {
                  const { index, label, result, error } = outcome.value;
                  if (error || !result) {
                    failures.push({ index, label, error: error || 'Unknown error' });
                  } else if (result.contractStatus === 'no_contract') {
                    failures.push({ index, label, error: 'Sub-graph died without completion contract' });
                  } else if (result.contractStatus === 'blocked') {
                    const resultText = typeof result.output === 'string' ? result.output : JSON.stringify(result.output);
                    failures.push({ index, label, error: `Blocked: ${ resultText.slice(0, 200) }` });
                  } else {
                    const resultText = typeof result.output === 'string' ? result.output : JSON.stringify(result.output);
                    successes.push({ index, label, resultText, threadId: result.threadId });
                  }
                } else {
                  failures.push({ index: -1, label: 'unknown', error: outcome.reason?.message || String(outcome.reason) });
                }
              }

              console.log(`[PlaybookController] Delegation "${ subNodeLabel }": ${ successes.length }/${ cappedPrompts.length } succeeded, ${ failures.length } failed`);

              if (successes.length === 0) {
                const errSummary = failures.map(f => `${ f.label }: ${ f.error }`).join('; ');
                this.emitPlaybookEvent(state, 'node_failed', { nodeId: step.nodeId, nodeLabel: subNodeLabel, error: errSummary });

                const escalationMsg = `[Workflow Node Failed: ${ subNodeLabel }]\n` +
                `All ${ cappedPrompts.length } delegated agents failed.\n` +
                `Errors: ${ errSummary }\n\n` +
                `The workflow "${ currentPlaybook.definition?.name }" is paused. Ask the user what to do.`;

                this.injectWorkflowMessage(state, escalationMsg);
                state = await this.raceWithParentTurnTimeout(
                  `Agent dispatch "${ subNodeLabel }" — all-delegates-failed escalation`,
                  reenterGraph,
                );
                return state;
              }

              const batchOutput = {
                strategy: 'delegation',
                merged:   successes.map(s => ({
                  nodeId: `${ step.nodeId }-prompt-${ s.index }`,
                  label:  s.label,
                  result: s.resultText,
                })),
              };

              const failureNote = failures.length > 0
                ? `\n\n(${ failures.length }/${ cappedPrompts.length } agents failed: ${ failures.map(f => `${ f.label }: ${ f.error.slice(0, 100) }`).join('; ') })`
                : '';

              // Phase 3: Orchestrator evaluates with success criteria (batch)
              const batchSummaryText = successes.map(s => {
                const handBack = parseHandBack(s.resultText);
                return `[${ s.label }] ${ handBack.summary || s.resultText.slice(0, 500) }`;
              }).join('\n\n');

              const finalOutput: unknown = batchOutput;
              if (successCriteria.trim()) {
                const evalMsg = `[Sub-agents Complete: ${ subNodeLabel } — ${ successes.length }/${ cappedPrompts.length } agents]\n\n` +
                `${ batchSummaryText }${ failureNote }\n\n` +
                `Evaluate the results against the following success criteria:\n${ successCriteria }\n\n` +
                `If the results meet all criteria, respond with APPROVED and a brief summary.\n` +
                `If they fail any criteria, respond with NEEDS_REVISION and explain what fell short.`;

                this.injectWorkflowMessage(state, evalMsg);
                state = await this.raceWithParentTurnTimeout(
                  `Agent dispatch "${ subNodeLabel }" — evaluate delegated results`,
                  reenterGraph,
                );
              } else {
                const resultMsg = `[Workflow Node Complete: ${ subNodeLabel } — ${ successes.length }/${ cappedPrompts.length } agents]\n${ batchSummaryText }${ failureNote }`;
                this.injectWorkflowMessage(state, resultMsg, true);
              }

              const firstThread = successes[0]?.threadId;
              const completed = completeSubAgent(meta.activeWorkflow, step.nodeId, finalOutput, firstThread, { fromAgent: true });
              meta.activeWorkflow = completed.updatedPlaybook;
              const batchFailed = await this.failIfStepFailed(state, completed, step.nodeId, subNodeLabel);
              if (batchFailed) return batchFailed;

              this.emitPlaybookEvent(state, 'node_completed', { nodeId: step.nodeId, nodeLabel: subNodeLabel, output: JSON.stringify(finalOutput), instanceCount: cappedPrompts.length, succeeded: successes.length, failed: failures.length });
              this.emitEdgeActivations(state, currentPlaybook.definition, step.nodeId, 'outgoing');
              await this.saveCheckpoint(completed.updatedPlaybook, step.nodeId, subNodeLabel, 'agent', JSON.stringify(finalOutput));

              if (completed.action === 'workflow_completed') {
                this.emitPlaybookEvent(state, 'workflow_completed', {});
                state = await this.releaseWorkflow(state, completed.updatedPlaybook, 'completed');
                return state;
              }
            } else {
            // Single agent: no <PROMPT> tags — existing non-blocking path
              const subAgentPromptParts: string[] = [];
              if (additionalPrompt.trim()) {
                subAgentPromptParts.push(additionalPrompt);
              }
              subAgentPromptParts.push(cleanedMessage);
              subAgentPromptParts.push(contractWrapper);

              const subAgentPrompt = subAgentPromptParts.join('\n\n');
              // A timeout does not prove the underlying worker stopped. A
              // singleton must retain admission instead of launching a retry.
              const maxRetries = isSingletonWorkflow(currentPlaybook.definition) ? 1 : 3;
              const nodeId = step.nodeId;
              const agentId = step.agentId;

              console.log(`[PlaybookController] Launching sub-agent "${ subNodeLabel }" (agent: ${ agentId }) non-blocking`);

              this.pendingSubAgents.set(nodeId, {
                nodeId,
                nodeLabel: subNodeLabel,
                agentId,
                startedAt: Date.now(),
              });

              const pending = this.pendingSubAgents.get(nodeId)!;
              (pending as any).successCriteria = successCriteria;
              (pending as any).completionContract = completionContract;

              this.executeSubAgentWithRetry(state, nodeId, agentId, subAgentPrompt, step.config, subNodeLabel, maxRetries);

              const narrateMsg = `[Workflow: Sub-agent "${ subNodeLabel }" launched]\n` +
              `Agent type: ${ agentName }\n` +
              `Task: ${ cleanedMessage.slice(0, 300) }${ cleanedMessage.length > 300 ? '...' : '' }\n\n` +
              `The sub-agent is now running in the background. Tell the user what you just launched ` +
              `and what it will do. You can continue helping the user while it works.`;

              this.injectWorkflowMessage(state, narrateMsg);
              state = await reenterGraph();

              return state;
            }
          }
          break;
        }

        case 'spawn_parallel_agents': {
          const parallelNodes = step.nodes.slice(0, 10);
          if (step.nodes.length > 10) {
            console.warn(`[PlaybookController] spawn_parallel_agents: capped at 10 nodes (${step.nodes.length} requested)`);
          }
          const nodeLabels = parallelNodes.map(n => this.getPlaybookNodeLabel(currentPlaybook, n.nodeId));

          for (let i = 0; i < parallelNodes.length; i++) {
            const pn = parallelNodes[i];
            this.emitEdgeActivations(state, currentPlaybook.definition, pn.nodeId, 'incoming');
            this.emitPlaybookEvent(state, 'node_started', { nodeId: pn.nodeId, nodeLabel: nodeLabels[i], prompt: pn.prompt });
          }

          const batchSummary = parallelNodes.map((pn, i) => {
            const isIntegrationCall = pn.agentId === '__integration_call__';
            return `  ${ i + 1 }. [${ nodeLabels[i] }] (${ isIntegrationCall ? 'integration-call' : `agent: ${ pn.config.agentName || pn.agentId || 'default' }` })`;
          }).join('\n');
          this.injectWorkflowMessage(state, `[Workflow: Parallel Execution]\nThe following ${ parallelNodes.length } nodes will execute concurrently:\n${ batchSummary }\n\nAll branches are launching now.`);
          state = await reenterGraph();

          const parallelPromises = parallelNodes.map(async(pn, i) => {
            const result = await this.executeSubAgent(state, pn.nodeId, pn.agentId, pn.prompt, pn.config);
            return { nodeId: pn.nodeId, label: nodeLabels[i], result, config: pn.config, agentId: pn.agentId };
          });

          const settled = await Promise.allSettled(parallelPromises);
          throwIfAborted(signal);

          const successes: { nodeId: string; label: string; resultText: string; threadId?: string }[] = [];
          const failures: { nodeId: string; label: string; error: string }[] = [];

          for (const outcome of settled) {
            if (outcome.status === 'fulfilled') {
              const { nodeId: nId, label, result } = outcome.value;

              if (result.contractStatus === 'no_contract') {
                console.warn(`[PlaybookController] Parallel node "${ label }" returned without contract — graph died mid-execution`);
                this.emitPlaybookEvent(state, 'node_failed', { nodeId: nId, nodeLabel: label, error: 'Sub-graph died without completion contract' });
                failures.push({ nodeId: nId, label, error: 'Sub-graph died without completion contract' });
                continue;
              }

              if (result.contractStatus === 'blocked') {
                const blockText = typeof result.output === 'string' ? result.output : 'Unknown blocker';
                const pnMatch = parallelNodes.find(p => p.nodeId === nId);
                console.log(`[PlaybookController] Parallel node "${ label }" blocked — pushing to escalations`);
                this.pendingEscalations.push({
                  nodeId:    nId,
                  nodeLabel: label,
                  agentId:   pnMatch?.agentId || '',
                  prompt:    pnMatch?.prompt || '',
                  config:    pnMatch?.config || {},
                  question:  blockText.slice(0, 500),
                  threadId:  result.threadId,
                });
                continue;
              }

              const resultText = typeof result.output === 'string' ? result.output : JSON.stringify(result.output);

              const nodeIsLlm = ['agent', 'orchestrator-prompt'].includes(this.getPlaybookNodeSubtype(currentPlaybook, nId));
              const completed = completeSubAgent(meta.activeWorkflow, nId, result.output, result.threadId, { fromAgent: nodeIsLlm });
              meta.activeWorkflow = completed.updatedPlaybook;
              const parallelFailed = await this.failIfStepFailed(state, completed, nId, label);
              if (parallelFailed) return parallelFailed;

              this.emitPlaybookEvent(state, 'node_completed', { nodeId: nId, nodeLabel: label, output: resultText, threadId: result.threadId });
              this.emitEdgeActivations(state, currentPlaybook.definition, nId, 'outgoing');
              const nodeSubtype = this.getPlaybookNodeSubtype(currentPlaybook, nId);
              await this.saveCheckpoint(completed.updatedPlaybook, nId, label, nodeSubtype, resultText);

              successes.push({ nodeId: nId, label, resultText, threadId: result.threadId });
            } else {
              const pn = parallelNodes[settled.indexOf(outcome)];
              const label = this.getPlaybookNodeLabel(currentPlaybook, pn.nodeId);
              const errMsg = outcome.reason?.message || String(outcome.reason);

              this.emitPlaybookEvent(state, 'node_failed', { nodeId: pn.nodeId, nodeLabel: label, error: errMsg });
              failures.push({ nodeId: pn.nodeId, label, error: errMsg });
            }
          }

          if (successes.length === 0 && failures.length > 0) {
            const errSummary = failures.map(f => `${ f.label }: ${ f.error }`).join('; ');
            const failedPlaybook = { ...meta.activeWorkflow, status: 'failed' as const, error: `All parallel branches failed: ${ errSummary }` };
            this.emitPlaybookEvent(state, 'workflow_failed', { error: failedPlaybook.error });
            state = await this.releaseWorkflow(state, failedPlaybook, 'failed', failedPlaybook.error);
            return state;
          }

          const resultsSummary = [
            ...successes.map(s => `  [${ s.label }]: completed`),
            ...failures.map(f => `  [${ f.label }]: FAILED — ${ f.error }`),
          ].join('\n');
          this.injectWorkflowMessage(state, `[Workflow: Parallel Execution Complete]\n${ successes.length }/${ parallelNodes.length } branches succeeded.\n${ resultsSummary }\n\nReview and continue.`, failures.length === 0);
          if (failures.length > 0) {
            state = await reenterGraph();
          }

          if (meta.activeWorkflow?.status === 'completed') {
            this.emitPlaybookEvent(state, 'workflow_completed', {});
            state = await this.releaseWorkflow(state, meta.activeWorkflow, 'completed');
            return state;
          }

          break;
        }

        case 'execute_tool_call': {
          const toolNodeLabel = this.getPlaybookNodeLabel(currentPlaybook, step.nodeId);
          this.emitEdgeActivations(state, currentPlaybook.definition, step.nodeId, 'incoming');
          this.emitPlaybookEvent(state, 'node_started', { nodeId: step.nodeId, nodeLabel: toolNodeLabel });

          let toolFailure: { readonly cause: unknown } | undefined;
          try {
            const tool = await this.createWorkflowTool(step.toolName);
            throwIfAborted(signal);
            const toolActionId = randomUUID();
            RunActivity.recordActionForMetadata((state as any).metadata, 'tool_start', step.toolName, toolActionId);
            const toolResult = await tool.invoke(step.params, state as unknown as BaseThreadState).finally(() => {
              RunActivity.recordActionForMetadata((state as any).metadata, 'tool_end', step.toolName, toolActionId);
            });

            throwIfAborted(signal);
            // Same failure shapes as the sulla-workflows runner: success/ok false,
            // non-zero exit code, bare error payload, `Command failed with exit code N`.
            if (this.toolFailures.isFailure(toolResult)) throw new WorkflowToolResultFailure(toolResult);
            const resultText = toolResult?.result || 'Tool completed successfully';

            const completed = completeSubAgent(meta.activeWorkflow, step.nodeId, resultText, undefined, { fromAgent: false });
            meta.activeWorkflow = completed.updatedPlaybook;
            const toolStepFailed = await this.failIfStepFailed(state, completed, step.nodeId, toolNodeLabel);
            if (toolStepFailed) return toolStepFailed;

            this.emitPlaybookEvent(state, 'node_completed', { nodeId: step.nodeId, nodeLabel: toolNodeLabel, output: resultText });
            this.emitEdgeActivations(state, currentPlaybook.definition, step.nodeId, 'outgoing');
            await this.saveCheckpoint(completed.updatedPlaybook, step.nodeId, toolNodeLabel, 'tool-call', resultText);

            const toolCallMsg = `[Workflow Tool Call: ${ toolNodeLabel }]\n` +
            `Tool: ${ step.toolName }\n` +
            `Parameters: ${ JSON.stringify(step.params) }\n\n` +
            `Result:\n${ resultText }`;
            this.injectWorkflowMessage(state, toolCallMsg, true);

            if (completed.action === 'workflow_completed') {
              this.emitPlaybookEvent(state, 'workflow_completed', {});
              state = await this.releaseWorkflow(state, completed.updatedPlaybook, 'completed');
              return state;
            }
          } catch (err: any) {
            if (err?.name === 'AbortError') throw err;
            throwIfAborted(signal);
            console.error(`[PlaybookController] Native tool call failed:`, err);
            toolFailure = { cause: err instanceof WorkflowToolResultFailure ? err.result : err };
          }

          if (toolFailure !== undefined) {
            const released = await this.applyToolOrFunctionFailure(state, step.nodeId, toolNodeLabel, 'tool-call', toolFailure.cause);
            if (released) return released;
          }

          break;
        }

        case 'execute_function': {
          const fnNodeLabel = this.getPlaybookNodeLabel(currentPlaybook, step.nodeId);
          this.emitEdgeActivations(state, currentPlaybook.definition, step.nodeId, 'incoming');
          this.emitPlaybookEvent(state, 'node_started', { nodeId: step.nodeId, nodeLabel: fnNodeLabel });

          // Default timeout 60s; allow override like "30s" / "2m" / "90".
          function parseTimeoutMs(value: string | null): number {
            if (!value) return 60_000;
            const trimmed = String(value).trim();
            const match = /^(\d+)(ms|s|m|h)?$/i.exec(trimmed);
            if (!match) return 60_000;
            const num = Number(match[1]);
            const unit = (match[2] || 's').toLowerCase();
            const mul = unit === 'ms' ? 1 : unit === 's' ? 1000 : unit === 'm' ? 60_000 : 3_600_000;
            return num * mul;
          }

          const RUNTIME_URLS: Record<string, string> = {
            python: loopbackOrigin('http', 30118),
            shell:  loopbackOrigin('http', 30119),
            node:   loopbackOrigin('http', 30120),
          };
          const SECRETS_HOST_URL = `http://host.sulla.internal:${ hostPort(30121) }`;

          // SECURITY: `refs` lives only in this local const + the capability
          // service's in-memory map. It is NEVER passed to saveCheckpoint /
          // emit* / console / injectWorkflowMessage / completeSubAgent
          // results, and no account property VALUES are cached on this side
          // at all — only references (integrationId, accountId, property).
          // The runtime fetches plaintexts just-in-time via /secrets/fetch.
          let functionFailure: { readonly cause: unknown } | undefined;
          let mintedToken: string | null = null;
          let browserInvocation: import('@pkg/agent/services/FunctionBrowserInvocation').FunctionBrowserInvocation | null = null;
          let materializedFunctionDir: string | null = null;
          let materializedRuntimePath: string | null = null;
          let functionRuntimeBaseUrl: string | null = null;
          const invocationId = `fn-${ step.nodeId }-${ Date.now() }-${
            Math.random().toString(36).slice(2, 8) }`;
          let runtime = '';

          try {
            const { getSecretsCapabilityService } = await import(
              '@pkg/agent/services/SecretsCapabilityService');
            const { getIntegrationService } = await import(
              '@pkg/agent/services/IntegrationService');

            const { FunctionDefinitionModel } = await import('@pkg/agent/database/models/MarketplaceArtifactModel');
            const { materializeStoredFunctionInGuest } = await import('../tools/function/guestFunctionMaterialization');
            const storedFunction = await FunctionDefinitionModel.findBySlug(step.functionRef);
            if (!storedFunction) throw new Error(`Function not found in Postgres: ${ step.functionRef }`);
            const materialized = await materializeStoredFunctionInGuest(storedFunction);
            materializedFunctionDir = materialized.guestDir;
            materializedRuntimePath = materialized.runtimePath;
            const manifest: any = storedFunction.manifest || {};
            runtime = manifest?.spec?.runtime || '';
            const baseUrl = RUNTIME_URLS[runtime];
            functionRuntimeBaseUrl = baseUrl;
            if (!baseUrl) {
              throw new Error(`Unknown runtime "${ runtime }" for function "${ step.functionRef }"`);
            }

            // ── Read declared integrations from function.yaml ──
            //   spec.integrations: [{ slug, env: { ENV_NAME: property_name } }]
            const declaredIntegrationsRaw = Array.isArray(manifest?.spec?.integrations)
              ? manifest.spec.integrations
              : [];
            const declaredIntegrations: Array<{ slug: string; env: Record<string, string> }> =
              declaredIntegrationsRaw
                .filter((i: any) => i && typeof i.slug === 'string')
                .map((i: any) => ({
                  slug: i.slug as string,
                  env:  (i.env && typeof i.env === 'object')
                    ? Object.fromEntries(
                      Object.entries(i.env).filter(([, v]) => typeof v === 'string') as [string, string][],
                    )
                    : {},
                }));

            const integrationAccounts = step.integrationAccounts || {};
            const integrationService = getIntegrationService();

            // ── Resolve each integration to a concrete accountId ──
            // User-bound or orchestrator-picked. No account property VALUES
            // are resolved here — only accountIds.
            const resolved: Record<string, string> = {}; // slug → accountId

            for (const intg of declaredIntegrations) {
              const bound = Object.prototype.hasOwnProperty.call(integrationAccounts, intg.slug)
                ? integrationAccounts[intg.slug]
                : undefined;

              let accountId: string | null = bound ?? null;

              if (accountId == null) {
                // ── Orchestrator-pick flow ──
                const accounts = await integrationService.getAccounts(intg.slug);

                if (accounts.length === 0) {
                  throw new Error(
                    `Function ${ step.functionRef } needs a ${ intg.slug } account but none are configured`,
                  );
                }

                const defaultAcct = accounts.find(a => a.active);
                if (accounts.length === 1 && defaultAcct) {
                  // Trivial pick — no prompt needed.
                  accountId = defaultAcct.account_id;
                  console.log(
                    `[PlaybookController] Orchestrator pick trivial for ${ intg.slug }: ` +
                    `single account, no prompt sent (invocation=${ invocationId } node=${ step.nodeId } fn=${ step.functionRef })`,
                  );
                } else {
                  // Build a prompt and ask the orchestrator. Mirror the
                  // existing inline inject + graph.execute + lastAssistant
                  // pattern used for sub-agent escalations.
                  const buildPickPrompt = (retry: boolean): string => {
                    const header = retry
                      ? `Your last reply didn't match any of the listed account_ids. Try again.\n\n`
                      : '';
                    const list = accounts
                      .map(a => `  - \`${ a.account_id }\` — ${ a.label }`)
                      .join('\n');
                    return (
                      `${ header }Function \`${ step.functionRef }\` needs a \`${ intg.slug }\` account. Pick one of:\n` +
                      `${ list }\n\n` +
                      `Respond with only the account_id.`
                    );
                  };

                  const readAccountPick = (): string | null => {
                    const msgs = (state as any).messages;
                    if (!Array.isArray(msgs)) return null;
                    const lastAssistant = [...msgs].reverse().find((m: any) => m.role === 'assistant');
                    const raw = lastAssistant?.content ? String(lastAssistant.content) : '';
                    const candidate = raw.trim();
                    if (!candidate) return null;
                    // Exact match first.
                    const exact = accounts.find(a => a.account_id === candidate);
                    if (exact) return exact.account_id;
                    // Then allow "account_id" appearing as a whole token in the reply.
                    const hit = accounts.find(a =>
                      new RegExp(`(^|[^A-Za-z0-9_-])${ a.account_id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') }([^A-Za-z0-9_-]|$)`).test(candidate),
                    );
                    return hit ? hit.account_id : null;
                  };

                  // Attempt 1
                  this.injectWorkflowMessage(state, buildPickPrompt(false));
                  (state as any).metadata._muteWsChat = true;
                  state = await reenterGraph();
                  (state as any).metadata._muteWsChat = false;

                  let picked = readAccountPick();

                  // One retry on unrecognized response
                  if (!picked) {
                    this.injectWorkflowMessage(state, buildPickPrompt(true));
                    (state as any).metadata._muteWsChat = true;
                    state = await reenterGraph();
                    (state as any).metadata._muteWsChat = false;
                    picked = readAccountPick();
                  }

                  if (!picked) {
                    throw new Error(
                      `Function ${ step.functionRef } needs a ${ intg.slug } account but orchestrator did not pick a recognized account_id`,
                    );
                  }

                  accountId = picked;
                }
              } else {
                // User-bound accountId — verify it exists.
                // (Orchestrator override of an already-picked account is
                // explicitly DEFERRED to a future enhancement; for v1 we
                // always respect the user's pick.)
                const accounts = await integrationService.getAccounts(intg.slug);
                const exists = accounts.some(a => a.account_id === accountId);
                if (!exists) {
                  throw new Error(
                    `Function ${ step.functionRef } references a ${ intg.slug } account that is not configured`,
                  );
                }
              }

              resolved[intg.slug] = accountId;
            }

            // ── Build refs map for the capability service ──
            // refs: Record<ENV_NAME, { integrationId, accountId, property }>
            // DO NOT log / checkpoint / inject this.
            const refs: Record<string, { integrationId: string; accountId: string; property: string }> = {};
            for (const intg of declaredIntegrations) {
              const accountId = resolved[intg.slug];
              for (const [envName, property] of Object.entries(intg.env)) {
                refs[envName] = {
                  integrationId: intg.slug,
                  accountId,
                  property,
                };
              }
            }

            // Mint the capability token only if at least one env is declared.
            let secretsToken: string | null = null;
            let secretsHostUrl: string | null = null;
            if (Object.keys(refs).length > 0) {
              const svc = getSecretsCapabilityService();
              const minted = svc.mint({
                invocationId,
                agentId: String((state as any)?.metadata?.agentId || (state as any)?.metadata?.wsChannel || 'sulla'),
                refs,
                ttlMs: 60_000,
              });
              mintedToken = minted.token;
              secretsToken = minted.token;
              secretsHostUrl = SECRETS_HOST_URL;
            }

            const timeoutMs = parseTimeoutMs(step.timeoutOverride);
            const { FunctionBrowserInvocation } = await import('@pkg/agent/services/FunctionBrowserInvocation');
            const { functionBrowserCompositionRoot } = await import('@pkg/agent/services/FunctionBrowserCompositionRoot');
            browserInvocation = new FunctionBrowserInvocation(invocationId, manifest, timeoutMs, functionBrowserCompositionRoot.capabilities);
            const browserEnv = await browserInvocation.environment();
            const ac = new AbortController();
            const timer = setTimeout(() => ac.abort(), timeoutMs);

            console.log(
              `[PlaybookController] Function invoke: ` +
              `invocation=${ invocationId } node=${ step.nodeId } fn=${ step.functionRef } runtime=${ runtime }`,
            );

            // The runtime container starts on first use and stops when idle;
            // hold it from load through invoke.
            const { acquireFunctionRuntime } = await import('@pkg/backend/onDemandServices');
            let releaseRuntime: () => void = () => undefined;
            let resp: Response;
            try {
              releaseRuntime = await acquireFunctionRuntime(runtime);
              const loadResponse = await fetch(`${ baseUrl }/load`, {
                method:  'POST',
                headers: { 'Content-Type': 'application/json' },
                body:    JSON.stringify({
                  name:    step.functionRef,
                  version: 'HEAD',
                  ...(materializedRuntimePath ? { path: materializedRuntimePath } : {}),
                }),
              });
              if (!loadResponse.ok) throw new Error(`Function load failed: HTTP ${ loadResponse.status }`);

              resp = await fetch(`${ baseUrl }/invoke`, {
                method:  'POST',
                headers: { 'Content-Type': 'application/json' },
                body:    JSON.stringify({
                  name:           step.functionRef,
                  version:        'HEAD',
                  inputs:         step.inputs,
                  secretsToken,
                  secretsHostUrl,
                  ...(Object.keys(browserEnv).length > 0 ? { env: browserEnv } : {}),
                }),
                signal: ac.signal,
              });
            } finally {
              clearTimeout(timer);
              releaseRuntime();
            }

            if (!resp.ok) {
              let detail = `HTTP ${ resp.status }`;
              try {
                const body: any = await resp.json();
                if (body && typeof body.detail === 'string') detail = body.detail;
              } catch { /* non-JSON body — keep status string */ }
              // The runtime is responsible for scrubbing its own error
              // strings before returning them. We don't cache any secret
              // values here, so there is nothing to re-scrub on our side.
              throw new Error(detail);
            }

            const payload: any = await resp.json();
            throwIfAborted(signal);
            const outputs = payload?.outputs ?? {};
            const durationMs = Number(payload?.duration_ms) || 0;

            const result = { outputs, durationMs };
            if (this.toolFailures.isFailure(result)) throw new WorkflowToolResultFailure(result);

            const completed = completeSubAgent(meta.activeWorkflow, step.nodeId, result, undefined, { fromAgent: false });
            meta.activeWorkflow = completed.updatedPlaybook;
            const fnStepFailed = await this.failIfStepFailed(state, completed, step.nodeId, fnNodeLabel);
            if (fnStepFailed) return fnStepFailed;

            const resultText = JSON.stringify(result);
            this.emitPlaybookEvent(state, 'node_completed', { nodeId: step.nodeId, nodeLabel: fnNodeLabel, output: resultText });
            this.emitEdgeActivations(state, currentPlaybook.definition, step.nodeId, 'outgoing');
            // NOTE: checkpoint carries only inputs + outputs. No token,
            // no refs, no secretsHostUrl, no resolved accountIds.
            await this.saveCheckpoint(completed.updatedPlaybook, step.nodeId, fnNodeLabel, 'function', resultText);

            const fnMsg = `[Workflow Function: ${ fnNodeLabel }]\n` +
              `Function: ${ step.functionRef } (${ runtime })\n` +
              `Inputs: ${ JSON.stringify(step.inputs) }\n` +
              `Duration: ${ durationMs }ms\n\n` +
              `Outputs:\n${ JSON.stringify(outputs) }`;
            this.injectWorkflowMessage(state, fnMsg, true);

            if (completed.action === 'workflow_completed') {
              this.emitPlaybookEvent(state, 'workflow_completed', {});
              state = await this.releaseWorkflow(state, completed.updatedPlaybook, 'completed');
              return state;
            }
          } catch (err: any) {
            throwIfAborted(signal);
            const errMsg = err?.name === 'AbortError'
              ? `Function call timed out`
              : (err?.message || String(err));
            console.error(
              `[PlaybookController] Function call failed: ` +
              `invocation=${ invocationId } node=${ step.nodeId } fn=${ step.functionRef } — ${ errMsg }`,
            );

            functionFailure = { cause: err instanceof WorkflowToolResultFailure ? err.result : new Error(errMsg) };
          } finally {
            if (browserInvocation) {
              try { await browserInvocation.close() } catch { /* expiry sweep is the fallback */ }
              browserInvocation = null;
            }
            // Always invalidate the capability token — whether invoke
            // succeeded, failed, or threw — so it can't be replayed.
            if (mintedToken) {
              try {
                const { getSecretsCapabilityService } = await import(
                  '@pkg/agent/services/SecretsCapabilityService');
                getSecretsCapabilityService().invalidate(mintedToken);
              } catch {
                // best-effort — service sweep will clean up on TTL anyway
              }
              mintedToken = null;
            }
            if (materializedRuntimePath && functionRuntimeBaseUrl) {
              try {
                await fetch(`${ functionRuntimeBaseUrl }/unload`, {
                  method:  'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body:    JSON.stringify({ name: step.functionRef, version: 'HEAD' }),
                });
              } catch { /* runtime restart also clears loaded state */ }
            }
            if (materializedFunctionDir) {
              try {
                const { removeGuestFunctionMaterialization } = await import('../tools/function/guestFunctionMaterialization');

                await removeGuestFunctionMaterialization(materializedFunctionDir);
              } catch { /* next guest cache sweep can remove it */ }
              materializedFunctionDir = null;
            }
          }

          if (functionFailure !== undefined) {
            const released = await this.applyToolOrFunctionFailure(state, step.nodeId, fnNodeLabel, 'function', functionFailure.cause);
            if (released) return released;
          }

          break;
        }

        case 'spawn_sub_workflow': {
          const subWfLabel = this.getPlaybookNodeLabel(currentPlaybook, step.nodeId);
          let admittedChild: WorkflowPlaybookState | null = null;
          playbookLog('spawn_sub_workflow', {
            nodeId:         step.nodeId,
            label:          subWfLabel,
            workflowId:     step.workflowId,
            agentId:        step.agentId,
            payloadPreview: step.payload ? String(step.payload).slice(0, 200) : undefined,
          });
          this.emitEdgeActivations(state, currentPlaybook.definition, step.nodeId, 'incoming');
          this.emitPlaybookEvent(state, 'node_started', { nodeId: step.nodeId, nodeLabel: subWfLabel });

          try {
            const { getWorkflowRegistry } = await import('@pkg/agent/workflow/WorkflowRegistry');
            const subRegistry = getWorkflowRegistry();
            const subDefinition = await subRegistry.loadWorkflow(step.workflowId);

            if (!subDefinition) {
              throw new Error(`Sub-workflow not found: ${ step.workflowId }`);
            }
            admittedChild = await this.admitNestedWorkflow(subDefinition, step.payload, currentPlaybook.executionId);

            if (step.agentId) {
              console.log(`[PlaybookController] Delegating sub-workflow "${ subWfLabel }" to agent "${ step.agentId }"`);

              const { GraphRegistry } = await import('../services/GraphRegistry');
              const threadId = `workflow-subwf-${ step.nodeId }-${ Date.now() }`;
              const { graph: subGraph, state: subState } = await GraphRegistry.getOrCreateAgentGraph(step.agentId, threadId) as {
                graph: any;
                state: any;
              };

              const subPlaybook = admittedChild;
              subState.metadata.activeWorkflow = subPlaybook;
              subState.metadata.isSubAgent = true;
              // Runs in-process inside the parent's container on purpose; let the ownership guard accept it.
              agentContainerOwnerStamp.stamp(subState.metadata, (state as any).metadata);
              // Workflow-node agents do real work — primary model chain, not
              // the subconscious observer slot.
              subState.metadata.modelSlot = 'primary';

              const parentChannel = (state as any).metadata?.wsChannel || 'sulla-desktop';
              subState.metadata.workflowNodeId = step.nodeId;
              subState.metadata.workflowParentChannel = parentChannel;

              const basePrompt = `You are orchestrating the workflow "${ subDefinition.name }". ` +
              `Process it step by step using your persona, tools, and judgment. ` +
              `The workflow has been loaded into your active playbook.`;
              const fullPrompt = step.orchestratorPrompt
                ? `${ basePrompt }\n\nAdditional instructions from the parent workflow:\n${ step.orchestratorPrompt }`
                : basePrompt;
              subState.messages.push({ role: 'user', content: fullPrompt });

              // Unlike the single agent-node path (executeSubAgent), this
              // delegated-sub-workflow dispatch previously awaited
              // subGraph.execute() with no timeout at all — a hang here
              // (e.g. the sub-workflow's own first node never starting)
              // froze the parent workflow_executions row forever with no
              // failure signal. Same watchdog treatment as executeSubAgent.
              const finalSubState: any = await this.raceWithSubAgentWatchdog(
                subState,
                `Sub-workflow "${ subWfLabel }" (agent "${ step.agentId }")`,
                () => subGraph.execute(subState),
              );

              const subOutputs = Object.values(finalSubState.metadata?.activeWorkflow?.nodeOutputs ?? {}) as Array<{ result?: unknown }>;
              const lastOutput = subOutputs[subOutputs.length - 1];
              const terminalOutputs = finalSubState.metadata?.lastCompletedWorkflow?.nodeResults ?? [];
              const terminalOutput = terminalOutputs[terminalOutputs.length - 1];
              const subResult = lastOutput?.result ?? terminalOutput?.result ?? null;

              const completed = completeSubAgent(meta.activeWorkflow, step.nodeId, subResult, threadId);
              meta.activeWorkflow = completed.updatedPlaybook;

              this.emitPlaybookEvent(state, 'node_completed', { nodeId: step.nodeId, nodeLabel: subWfLabel, output: subResult });
              this.emitEdgeActivations(state, currentPlaybook.definition, step.nodeId, 'outgoing');
              await this.saveCheckpoint(completed.updatedPlaybook, step.nodeId, subWfLabel, 'sub-workflow', subResult);

              const resultText = typeof subResult === 'string' ? subResult : JSON.stringify(subResult);
              this.injectWorkflowMessage(state, `[Sub-workflow Complete: ${ subWfLabel }]\nOrchestrated by agent "${ step.agentId }"\nResult: ${ (resultText || '').substring(0, 500) }${ (resultText || '').length > 500 ? '...' : '' }`);

              if (completed.action === 'workflow_completed') {
                this.emitPlaybookEvent(state, 'workflow_completed', {});
                state = await this.releaseWorkflow(state, completed.updatedPlaybook, 'completed');
                return state;
              }
            } else {
              const parentPlaybook = meta.activeWorkflow;
              if (!meta.workflowStack) meta.workflowStack = [];
              meta.workflowStack.push({ playbook: parentPlaybook, nodeId: step.nodeId });

              const subPlaybook = admittedChild;
              meta.activeWorkflow = subPlaybook;
            }
            break;
          } catch (err: any) {
            if (admittedChild) await this.settlePlaybookExecution(admittedChild, 'failed', err.message || String(err));
            console.error(`[PlaybookController] Sub-workflow failed to load:`, err);
            this.emitPlaybookEvent(state, 'node_failed', { nodeId: step.nodeId, nodeLabel: subWfLabel, error: err.message || String(err) });
            const failedPlaybook = { ...meta.activeWorkflow, status: 'failed', error: err.message || String(err) };
            this.emitPlaybookEvent(state, 'workflow_failed', { error: err.message || String(err) });
            state = await this.releaseWorkflow(state, failedPlaybook, 'failed', err.message || String(err));
            return state;
          }
        }

        case 'transfer_workflow': {
          const transferLabel = this.getPlaybookNodeLabel(currentPlaybook, step.nodeId);
          let admittedTarget: WorkflowPlaybookState | null = null;
          console.log(`[PlaybookController] Transfer to workflow "${ step.targetWorkflowId }" from node "${ step.nodeId }"`);

          this.emitEdgeActivations(state, currentPlaybook.definition, step.nodeId, 'incoming');
          this.emitPlaybookEvent(state, 'node_started', { nodeId: step.nodeId, nodeLabel: transferLabel });

          try {
            const { getWorkflowRegistry: getTransferRegistry } = await import('@pkg/agent/workflow/WorkflowRegistry');
            const transferRegistry = getTransferRegistry();
            const targetDefinition = await transferRegistry.loadWorkflow(step.targetWorkflowId);

            if (!targetDefinition) {
              throw new Error(`Transfer target workflow not found: ${ step.targetWorkflowId }`);
            }
            admittedTarget = await this.admitNestedWorkflow(targetDefinition, step.payload, currentPlaybook.executionId);

            this.emitPlaybookEvent(state, 'node_completed', { nodeId: step.nodeId, nodeLabel: transferLabel, output: { transferred: step.targetWorkflowId } });
            await this.saveCheckpoint(step.updatedPlaybook, step.nodeId, transferLabel, 'transfer', { transferred: step.targetWorkflowId });

            const outgoingPlaybook = meta.activeWorkflow as WorkflowPlaybookState;
            const nodeSummaries = Object.values(outgoingPlaybook.nodeOutputs ?? {}).map((output: PlaybookNodeOutput) => ({
              nodeId:   output.nodeId,
              label:    output.label,
              subtype:  output.subtype,
              category: output.category,
              result:   typeof output.result === 'string' ? output.result : JSON.stringify(output.result),
              threadId: output.threadId,
            }));

            meta.lastCompletedWorkflow = {
              workflowId:    outgoingPlaybook.workflowId,
              workflowName:  outgoingPlaybook.definition.name,
              executionId:   outgoingPlaybook.executionId,
              outcome:       'completed',
              startedAt:     outgoingPlaybook.startedAt,
              completedAt:   new Date().toISOString(),
              nodeResults:   nodeSummaries,
              transferredTo: step.targetWorkflowId,
            };

            this.emitPlaybookEvent(state, 'workflow_completed', {});

            const outgoingSettled = await this.settlePlaybookExecution(outgoingPlaybook, 'completed');
            if (!outgoingSettled) throw new Error(`Workflow ${ outgoingPlaybook.executionId } lost terminal settlement ownership during transfer.`);

            const targetPlaybook = admittedTarget;
            meta.activeWorkflow = targetPlaybook;

            console.log(`[PlaybookController] Transferred to "${ targetDefinition.name }" (${ targetPlaybook.executionId })`);

            this.injectWorkflowMessage(state, `[Workflow Transfer] The workflow "${ outgoingPlaybook.definition.name }" has handed off to "${ targetDefinition.name }". The new workflow is now active.`);

            break;
          } catch (err: any) {
            if (admittedTarget && meta.activeWorkflow?.executionId !== admittedTarget.executionId) {
              await this.settlePlaybookExecution(admittedTarget, 'failed', err.message || String(err));
            }
            console.error(`[PlaybookController] Transfer failed:`, err);
            this.emitPlaybookEvent(state, 'node_failed', { nodeId: step.nodeId, nodeLabel: transferLabel, error: err.message || String(err) });
            const failedPlaybook = { ...meta.activeWorkflow, status: 'failed', error: err.message || String(err) };
            this.emitPlaybookEvent(state, 'workflow_failed', { error: err.message || String(err) });
            state = await this.releaseWorkflow(state, failedPlaybook, 'failed', err.message || String(err));
            return state;
          }
        }

        case 'node_completed': {
          const mechLabel = this.getPlaybookNodeLabel(currentPlaybook, step.nodeId);
          this.emitEdgeActivations(state, currentPlaybook.definition, step.nodeId, 'incoming');
          this.emitPlaybookEvent(state, 'node_started', { nodeId: step.nodeId, nodeLabel: mechLabel });
          this.emitPlaybookEvent(state, 'node_completed', { nodeId: step.nodeId, nodeLabel: mechLabel, output: step.result });
          this.emitEdgeActivations(state, currentPlaybook.definition, step.nodeId, 'outgoing');
          await this.saveCheckpoint(step.updatedPlaybook, step.nodeId, mechLabel, this.getPlaybookNodeSubtype(currentPlaybook, step.nodeId), step.result);
          break;
        }

        case 'wait': {
          const waitLabel = this.getPlaybookNodeLabel(currentPlaybook, step.nodeId);
          this.emitEdgeActivations(state, currentPlaybook.definition, step.nodeId, 'incoming');
          this.emitPlaybookEvent(state, 'node_started', { nodeId: step.nodeId, nodeLabel: waitLabel });

          await new Promise<void>((resolve, reject) => {
            const onAbort = () => {
              clearTimeout(timer);
              reject(new DOMException('Workflow wait aborted', 'AbortError'));
            };
            const timer = setTimeout(() => {
              signal?.removeEventListener('abort', onAbort);
              resolve();
            }, step.durationMs);
            if (signal?.aborted) onAbort();
            else signal?.addEventListener('abort', onAbort, { once: true });
          });
          throwIfAborted(signal);

          const waitNode = meta.activeWorkflow.definition.nodes.find((n: any) => n.id === step.nodeId);
          if (waitNode) {
            const completed = completeSubAgent(meta.activeWorkflow, step.nodeId, `Waited ${ step.durationMs }ms`);
            meta.activeWorkflow = completed.updatedPlaybook;
          }
          this.emitPlaybookEvent(state, 'node_completed', { nodeId: step.nodeId, nodeLabel: waitLabel, output: `Waited ${ step.durationMs }ms` });
          this.emitEdgeActivations(state, currentPlaybook.definition, step.nodeId, 'outgoing');
          await this.saveCheckpoint(meta.activeWorkflow, step.nodeId, waitLabel, 'wait', `Waited ${ step.durationMs }ms`);
          break;
        }

        case 'await_user_input': {
          const uiNodeLabel = this.getPlaybookNodeLabel(currentPlaybook, step.nodeId);
          console.log(`[PlaybookController] User input node "${ step.nodeId }" — waiting for user response`);

          this.emitEdgeActivations(state, currentPlaybook.definition, step.nodeId, 'incoming');
          this.emitPlaybookEvent(state, 'node_started', { nodeId: step.nodeId, nodeLabel: uiNodeLabel });
          this.emitPlaybookEvent(state, 'node_waiting', { nodeId: step.nodeId, nodeLabel: uiNodeLabel, output: { promptText: step.promptText } });

          // The prompt becomes one open-text decision (Decide row + chat card); its answer resumes this node.
          const inputDecisionId = await this.askHuman(state, 'user-input', step.nodeId, uiNodeLabel, String(step.promptText ?? ''));
          throwIfAborted(signal);
          const waitingPlaybook = meta.activeWorkflow;
          if (waitingPlaybook?.pendingDecision?.nodeId === step.nodeId) {
            meta.activeWorkflow = { ...waitingPlaybook, pendingDecision: { ...waitingPlaybook.pendingDecision, humanDecisionId: inputDecisionId } };
          }

          this.injectWorkflowMessage(state, `[Workflow: User Input Required]\nThe workflow needs input from the user before it can continue.\n\nPrompt: ${ step.promptText }\n\nIt is saved as decision ${ inputDecisionId } in this chat and in Decide. Do NOT repeat, re-ask or answer it yourself; the workflow resumes from that decision's answer.`);
          (state as any).metadata.waitingForUser = true;

          return state;
        }

        case 'workflow_completed': {
          playbookLog('workflow_completed', {
            workflowId:     step.updatedPlaybook?.definition?.id,
            completedNodes: step.updatedPlaybook?.completedNodeIds,
            nodeOutputKeys: Object.keys(step.updatedPlaybook?.nodeOutputs ?? {}),
          });
          const onlyTriggersCompleted = Object.values(step.updatedPlaybook.nodeOutputs ?? {})
            .every((o: PlaybookNodeOutput) => o.category === 'trigger');
          if (onlyTriggersCompleted) {
            console.error(`[PlaybookController] BUG: Workflow completed with only triggers done. Frontier: [${ currentPlaybook.currentNodeIds }], completedIds: [${ currentPlaybook.completedNodeIds }]`);
          }

          if (meta.workflowStack?.length > 0) {
            const parent = meta.workflowStack.pop()!;
            const subOutputs = Object.values(step.updatedPlaybook.nodeOutputs ?? {});
            const lastOutput = subOutputs[subOutputs.length - 1];
            const subResult = lastOutput?.result ?? null;

            this.emitPlaybookEvent(state, 'workflow_completed', {});
            const childSettled = await this.settlePlaybookExecution(step.updatedPlaybook, 'completed');
            if (!childSettled) throw new Error(`Nested workflow ${ step.updatedPlaybook.executionId } lost terminal settlement ownership.`);

            const completed = completeSubAgent(parent.playbook, parent.nodeId, subResult, undefined, { fromAgent: false });
            meta.activeWorkflow = completed.updatedPlaybook;

            const parentNodeLabel = this.getPlaybookNodeLabel(parent.playbook, parent.nodeId);
            const parentFailed = await this.failIfStepFailed(state, completed, parent.nodeId, parentNodeLabel);
            if (parentFailed) return parentFailed;
            this.emitPlaybookEvent(state, 'node_completed', { nodeId: parent.nodeId, nodeLabel: parentNodeLabel, output: subResult });
            this.emitEdgeActivations(state, parent.playbook.definition, parent.nodeId, 'outgoing');
            await this.saveCheckpoint(completed.updatedPlaybook, parent.nodeId, parentNodeLabel, 'sub-workflow', subResult);

            if (completed.action === 'workflow_completed') {
              this.emitPlaybookEvent(state, 'workflow_completed', {});
              state = await this.releaseWorkflow(state, completed.updatedPlaybook, 'completed');
              return state;
            }
            break;
          }

          this.emitPlaybookEvent(state, 'workflow_completed', {});
          state = await this.releaseWorkflow(state, step.updatedPlaybook, 'completed');
          return state;
        }

        case 'workflow_failed': {
          playbookLog('workflow_failed', {
            workflowId: step.updatedPlaybook?.definition?.id,
            error:      step.error,
          });
          return await this.failActiveWorkflow(state, step.updatedPlaybook, step.error);
        }
        case 'waiting_for_sub_agents': {
          const waitingLabels = step.blockedNodeIds.map(id => this.getPlaybookNodeLabel(currentPlaybook, id));
          console.log(`[PlaybookController] Waiting for sub-agents: ${ waitingLabels.join(', ') } (missing upstream: ${ step.missingUpstream.join(', ') })`);
          return state;
        }
        default:
          console.warn(`[PlaybookController] Unhandled step action: ${ (step as any).action }`);
          break;
        }
      }
    } catch (err: any) {
      if (err?.name === 'AbortError' || err instanceof WorkflowLeaseLostError) throw err;
      throwIfAborted(signal);
      console.error(`[PlaybookController] Walker crashed:`, err);
      const error = err.message || String(err);
      let failedPlaybook = { ...meta.activeWorkflow, status: 'failed' as const, error };
      while (meta.workflowStack?.length > 0) {
        await this.settlePlaybookExecution(failedPlaybook, 'failed', error);
        const parent = meta.workflowStack.pop()!;
        failedPlaybook = { ...parent.playbook, status: 'failed' as const, error };
        meta.activeWorkflow = failedPlaybook;
      }
      this.emitPlaybookEvent(state, 'workflow_failed', { error });
      state = await this.releaseWorkflow(state, failedPlaybook, 'failed', error);
    }

    return state;
  }

  // ─── WebSocket Event Emission ───────────────────────────────────

  private emitPlaybookEvent(state: TState, type: string, data: Record<string, unknown> = {}): void {
    if (type === 'node_started' || type === 'node_completed' || type === 'node_failed') {
      const hook = type === 'node_started' ? 'on_workflow_node_start' : 'on_workflow_node_finish';
      void import('../extensions/HookRegistry').then(({ extensionHooks }) => extensionHooks.runAction(hook, { ...data, event: type }));
    }
    try {
      const ws = getWebSocketClientService();
      const channel = (state as any).metadata?.wsChannel || 'sulla-desktop';
      const meta = (state as any).metadata ?? {};
      const playbook = meta.activeWorkflow;

      let totalNodes = 0;
      let nodeIndex = 0;

      if (playbook?.definition?.nodes) {
        const executableNodes = (playbook.definition.nodes as any[]).filter(
          (n: any) => n.data?.category !== 'trigger',
        );

        totalNodes = executableNodes.length;
        nodeIndex = Object.keys(playbook.nodeOutputs ?? {}).length;
      }

      ws.send(channel, {
        type:      'workflow_execution_event',
        data:      {
          type, thread_id: meta.threadId, timestamp: new Date().toISOString(), totalNodes, nodeIndex, ...data,
        },
        timestamp: Date.now(),
      });
    } catch (e) {
      playbookLog('ws_emit_failed', { eventType: type, error: String(e) });
    }
  }

  private emitEdgeActivations(
    state: TState,
    definition: { edges: { source: string; target: string }[] },
    nodeId: string,
    direction: 'incoming' | 'outgoing',
  ): void {
    for (const edge of definition.edges) {
      if (direction === 'incoming' && edge.target === nodeId) {
        this.emitPlaybookEvent(state, 'edge_activated', { sourceId: edge.source, targetId: edge.target });
      } else if (direction === 'outgoing' && edge.source === nodeId) {
        this.emitPlaybookEvent(state, 'edge_activated', { sourceId: edge.source, targetId: edge.target });
      }
    }
  }

  // ─── Helpers ────────────────────────────────────────────────────

  private getPlaybookNodeLabel(playbook: WorkflowPlaybookState, nodeId: string): string {
    const node = playbook.definition.nodes.find((n: any) => n.id === nodeId);
    return node?.data?.label || nodeId;
  }

  private getPlaybookNodeSubtype(playbook: WorkflowPlaybookState, nodeId: string): string {
    const node = playbook.definition.nodes.find((n: any) => n.id === nodeId);
    return node?.data?.subtype || 'unknown';
  }

  private async isLockedCoreRoutine(workflowId: string): Promise<boolean> {
    try {
      const { WorkflowModel } = await import('../database/models/WorkflowModel');

      return await WorkflowModel.isSystem(workflowId);
    } catch (error) {
      // Core IDs are reserved by the bundled seeder. If the DB lookup is
      // temporarily unavailable, fail safe for those known IDs rather than
      // re-introducing LLM task rewriting or an immortal scheduled pause.
      const reservedCoreId = workflowId.startsWith('core-routine-');

      console.warn(`[PlaybookController] Failed to resolve locked-core status for "${ workflowId }"; reserved-id fallback=${ reservedCoreId }:`, error);
      return reservedCoreId;
    }
  }

  private injectWorkflowMessage(state: TState, content: string, _silent?: boolean): void {
    const s = state as any;
    if (!Array.isArray(s.messages)) {
      console.warn('[PlaybookController] injectWorkflowMessage: state.messages was not an array — initializing');
      s.messages = [];
    }
    s.messages.push({ role: 'user', content: `[Workflow] ${ content }` });
  }

  // ─── Checkpoint ─────────────────────────────────────────────────

  private async saveCheckpoint(
    playbook: WorkflowPlaybookState,
    nodeId: string,
    nodeLabel: string,
    nodeSubtype: string,
    nodeOutput: unknown,
  ): Promise<void> {
    await this.assertWorkflowOwned(playbook.executionId);
    try {
      const { WorkflowCheckpointModel } = await import('../database/models/WorkflowCheckpointModel');
      const sequence = Object.keys(playbook.nodeOutputs ?? {}).length;

      const slimPlaybook = {
        ...playbook,
        definition: {
          ...playbook.definition,
          nodes: playbook.definition.nodes.map(n => ({
            id:       n.id,
            type:     n.type,
            position: n.position,
            data:     { subtype: n.data.subtype, category: n.data.category, label: n.data.label, config: n.data.config },
          })),
        },
      };

      await WorkflowCheckpointModel.saveCheckpoint({
        executionId:   playbook.executionId,
        workflowId:    playbook.workflowId,
        workflowName:  playbook.definition.name,
        nodeId,
        nodeLabel,
        nodeSubtype,
        sequence,
        playbookState: slimPlaybook as any,
        nodeOutput,
      });
    } catch (err) {
      console.warn(`[PlaybookController:Checkpoint] Failed to save checkpoint for "${ nodeLabel }":`, err);
    }
  }

  // ─── Abort Workflow Detection ───────────────────────────────────

  private checkForAbortWorkflow(response: string): string | null {
    const match = /<ABORT_WORKFLOW>([\s\S]*?)<\/ABORT_WORKFLOW>/i.exec(response);
    return match ? match[1].trim() : null;
  }

  private async handleAbortIfSignalled(state: TState, response: string): Promise<TState | null> {
    const reason = this.checkForAbortWorkflow(response);
    if (!reason) return null;

    const meta = (state as any).metadata;
    const playbook: WorkflowPlaybookState | undefined = meta?.activeWorkflow;
    if (!playbook) return null;

    console.log(`[PlaybookController] Orchestrator aborted workflow: ${ reason }`);
    playbookLog('orchestrator_abort', { reason, workflowId: playbook.workflowId });

    this.emitPlaybookEvent(state, 'workflow_aborted', { reason });
    this.pendingSubAgents.clear();

    state = await this.releaseWorkflow(state, playbook, 'failed', `Aborted by orchestrator: ${ reason }`);
    return state;
  }

  // ─── Release Workflow ───────────────────────────────────────────

  private async releaseWorkflow(
    state: TState,
    playbook: WorkflowPlaybookState,
    outcome: 'completed' | 'failed',
    error?: string,
  ): Promise<TState> {
    const meta = (state as any).metadata;
    const mayHaveLiveWorkers = this.pendingSubAgents.size > 0
      || (this.unconfirmedWorkers.get(playbook.executionId) ?? 0) > 0;
    if (mayHaveLiveWorkers) {
      if (outcome === 'completed') {
        outcome = 'failed';
        error = 'Workflow cannot complete while a sub-agent may still be running.';
      }
      // Fence callbacks/retries immediately, but keep heartbeats and every
      // task/lane reservation until the actual children have stopped.
      if (meta.activeWorkflow?.executionId === playbook.executionId) {
        meta.activeWorkflow.status = 'failed';
      }
      while ((this.unconfirmedWorkers.get(playbook.executionId) ?? 0) > 0) {
        await new Promise(resolve => setTimeout(resolve, 1500));
      }
    }
    await this.assertWorkflowOwned(playbook.executionId);

    const nodeSummaries = Object.values(playbook.nodeOutputs ?? {}).map((output: PlaybookNodeOutput) => ({
      nodeId:    output.nodeId,
      label:     output.label,
      subtype:   output.subtype,
      category:  output.category,
      result:    typeof output.result === 'string' ? output.result : JSON.stringify(output.result),
      threadId:  output.threadId,
    }));

    meta.lastCompletedWorkflow = {
      workflowId:   playbook.workflowId,
      workflowName: playbook.definition.name,
      executionId:  playbook.executionId,
      outcome,
      error:        error || undefined,
      startedAt:    playbook.startedAt,
      completedAt:  new Date().toISOString(),
      nodeResults:  nodeSummaries,
    };

    meta.activeWorkflow = undefined;
    // Terminal workflows own no future driver work. Late callbacks are
    // fenced by execution id and must not spawn post-terminal threads.
    this.pendingSubAgents.clear();
    this.pendingCompletions.length = 0;
    this.pendingFailures.length = 0;
    this.pendingEscalations.length = 0;
    this._continuationQueued = false;

    // Persist final execution status so boot recovery doesn't pick it up again.
    try {
      const { WorkflowExecutionModel } = await import('../database/models/WorkflowExecutionModel');
      this.stopWorkflowLease(playbook.executionId);
      const settled = outcome === 'completed'
        ? await WorkflowExecutionModel.settle(
          playbook.executionId, 'completed', undefined, workflowTerminalResult(meta, playbook.executionId)?.outcome,
        )
        : await WorkflowExecutionModel.settle(playbook.executionId, 'failed', error);
      if (outcome === 'completed' && !settled) throw new Error(`Workflow ${ playbook.executionId } lost terminal settlement ownership.`);
    } catch (e) {
      console.warn('[PlaybookController] Failed to update workflow execution status:', e);
      meta.lastCompletedWorkflow.outcome = 'failed';
      meta.lastCompletedWorkflow.error = 'Durable workflow settlement was not confirmed.';
      throw e;
    }

    await meta.onRoutineTerminal?.();

    const nodeLines = nodeSummaries
      .filter(n => n.category !== 'trigger')
      .map(n => `  • ${ n.label } (${ n.subtype }): ${ (n.result || '').substring(0, 200) }${ (n.result || '').length > 200 ? '...' : '' }`)
      .join('\n');

    const statusLabel = outcome === 'completed' ? 'completed successfully' : `failed: ${ error || 'unknown error' }`;
    const summaryMsg = `[Workflow Complete] The workflow "${ playbook.definition.name }" has ${ statusLabel }.\n\nNode results:\n${ nodeLines }\n\nThe workflow has ended. Its terminal receipt is available above.`;

    this.injectWorkflowMessage(state, summaryMsg);

    // Proactive card to the user — surfaced as a ProactiveCard in chat.
    // Fires on both success and failure; headline + short body only.
    try {
      const ws = getWebSocketClientService();
      const notifyChannel = meta.workflowParentChannel || meta.wsChannel || 'sulla-desktop';
      const nonTrigger = nodeSummaries.filter(n => n.category !== 'trigger');
      const shortBody = outcome === 'completed'
        ? `${ nonTrigger.length } node${ nonTrigger.length === 1 ? '' : 's' } finished in "${ playbook.definition.name }".`
        : `"${ playbook.definition.name }" stopped: ${ (error || 'unknown error').slice(0, 200) }`;
      ws.send(notifyChannel, {
        type: 'chat_message',
        data: {
          kind:     'proactive',
          role:     'assistant',
          headline: outcome === 'completed' ? 'Workflow complete' : 'Workflow failed',
          body:     shortBody,
          content:  shortBody,
        },
      });
    } catch (e) {
      console.warn('[PlaybookController] proactive emit failed:', e);
    }

    // Terminal callbacks have released task/artifact ownership. Never start
    // another tool-capable parent turn after that boundary.
    return state;
  }

  // Hard-cap wrapper for the orchestrator's own graph.execute() reentries
  // inside the spawn_sub_agent walker branch (Formulate / Delegation-
  // announce / All-failed-escalation / Evaluate phases, plus the
  // integration-call parameter-validation reentry). Root-caused via QvXQ:
  // CtLk (project-momentum-engine) froze 33h+ at exactly one of these
  // calls with zero timeout, zero checkpoint, zero error — the
  // parent-turn equivalent of the gap #626 fixed for delegated
  // sub-workflows. Every call site wrapped here is already reached from
  // inside a try/catch (either this method's own local catch for the
  // integration-call branch, or the walker's outer "Walker crashed"
  // catch), so a rejection here degrades to the existing
  // fail-the-node/fail-the-workflow path instead of hanging forever.
  private async raceWithParentTurnTimeout(
    label: string,
    execute: () => Promise<TState>,
  ): Promise<TState> {
    let timeoutId: NodeJS.Timeout | null = null;
    try {
      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutId = setTimeout(() => reject(new Error(
          `Orchestrator reentry "${ label }" exceeded hard cap of ${ Math.round(ORCHESTRATOR_REENTRY_MAX_MS / 1000) }s — parent turn is wedged`,
        )), ORCHESTRATOR_REENTRY_MAX_MS);
      });
      return await Promise.race([execute(), timeoutPromise]);
    } finally {
      if (timeoutId !== null) clearTimeout(timeoutId);
    }
  }

  // ─── Sub-Agent Execution ────────────────────────────────────────

  // Races a graph-execution promise against an activity watchdog so no
  // in-process sub-graph (single agent node OR a sub-workflow delegated
  // to an agent, both of which just `await graph.execute(subState)`) can
  // hang forever. Bumps the sub-graph on inactivity before giving up —
  // see the durability note near SUB_AGENT_INACTIVITY_MS above.
  private async raceWithSubAgentWatchdog<T>(
    subState: any,
    label: string,
    execute: () => Promise<T>,
  ): Promise<T> {
    const startedAt = Date.now();
    subState.metadata.lastActivityMs = startedAt;
    // A tool the sub-agent is still running (below the shared tool ceiling) is activity.
    const toolHold = new SubAgentToolHold(subState.metadata, startedAt);
    let unansweredBumps = 0;
    let watchdogId: NodeJS.Timeout | null = null;
    const execution = Promise.resolve().then(execute);

    try {
      const watchdogPromise = new Promise<never>((_, reject) => {
        watchdogId = setInterval(() => {
          const now = Date.now();
          const toolHolds = toolHold.tick(now);
          if (toolHolds) subState.metadata.lastActivityMs = now;
          const lastActivity = subState.metadata.lastActivityMs ?? startedAt;
          const sinceActivity = now - lastActivity;
          const hung = toolHold.hungDescription(now);

          if (sinceActivity < SUB_AGENT_INACTIVITY_MS) return;

          // Bump budget exhausted — the agent had multiple chances to
          // respond and didn't. Now it's a real stall, fail the sub.
          if (unansweredBumps >= SUB_AGENT_MAX_BUMPS) {
            const createdAt = Number(subState.metadata.agentJobCreatedAt) || startedAt;
            if (!this.agentJobLivenessPolicy.isStalled({
              createdAt,
              startedAt: createdAt,
              lastActivityAt: lastActivity,
              hasCheckin: Boolean(subState.metadata.lastCheckinAt),
              now,
              stallMs: SUB_AGENT_INACTIVITY_MS * (SUB_AGENT_MAX_BUMPS + 1),
            })) return;
            reject(new Error(hung
              ? `"${ label }" ${ hung }, with no other activity`
              : `"${ label }" ignored ${ SUB_AGENT_MAX_BUMPS } activity bumps — truly stalled`,
            ));
            return;
          }

          // Durable path: nudge the agent, don't kill it. Push a user
          // message into the sub-agent's conversation and reset the
          // activity clock. When the in-flight LLM / tool call returns
          // (or if the graph is between cycles) the next turn picks up
          // the bump as the latest user turn and the agent can continue
          // where it left off. If the agent is hung on a provider that
          // never returns, the bump sits unread and the bump budget above
          // fails the sub once it is exhausted.
          unansweredBumps++;
          subState.metadata.lastActivityMs = now;
          const nudge = unansweredBumps === 1
            ? `[bump] You've been silent for ${ Math.round(sinceActivity / 1000) }s. Are you still working? If yes, continue where you left off. If the task is complete, emit <AGENT_DONE>…</AGENT_DONE>. If you're blocked, emit <AGENT_BLOCKED>…</AGENT_BLOCKED> with the reason.`
            : `[bump ${ unansweredBumps }/${ SUB_AGENT_MAX_BUMPS }] Still no activity. State what you're doing or waiting on. If stuck, emit <AGENT_BLOCKED>…</AGENT_BLOCKED> so the orchestrator can recover.`;
          if (!Array.isArray(subState.messages)) subState.messages = [];
          subState.messages.push({ role: 'user', content: nudge });
          console.warn(`[PlaybookController] Bumping idle sub-graph "${ label }" (bump ${ unansweredBumps }/${ SUB_AGENT_MAX_BUMPS }, idle ${ Math.round(sinceActivity / 1000) }s)`);
        }, SUB_AGENT_WATCHDOG_INTERVAL_MS);
      });
      return await Promise.race([execution, watchdogPromise]);
    } finally {
      if (watchdogId !== null) clearInterval(watchdogId);
      // A watchdog only stops waiting. Keep ownership and forbid retries
      // until the underlying execution really stops, regardless of error text.
      await execution.catch(() => undefined);
    }
  }

  /**
   * Per execution: workers launched whose stop was never confirmed — still in
   * flight, or ended by a timeout/abort (the child may outlive its parent's
   * wait). A failed singleton holds admission only while this is non-zero.
   */
  private unconfirmedWorkers = new Map<string, number>();

  hasUnconfirmedWorkers(): boolean {
    return [...this.unconfirmedWorkers.values()].some(count => count > 0);
  }

  private async executeSubAgent(
    state: TState,
    nodeId: string,
    agentId: string,
    prompt: string,
    config: Record<string, unknown>,
  ): Promise<{ output: unknown; threadId?: string; contractStatus: 'done' | 'blocked' | 'no_contract' }> {
    const executionId: string | undefined = (state as any)?.metadata?.activeWorkflow?.executionId;
    if (!executionId) return this.executeSubAgentUntracked(state, nodeId, agentId, prompt, config);
    this.unconfirmedWorkers.set(executionId, (this.unconfirmedWorkers.get(executionId) ?? 0) + 1);
    LiveWriterRegistry.acquire(executionId);
    const confirmStopped = () => {
      const left = (this.unconfirmedWorkers.get(executionId) ?? 1) - 1;
      if (left > 0) this.unconfirmedWorkers.set(executionId, left);
      else this.unconfirmedWorkers.delete(executionId);
      LiveWriterRegistry.release(executionId);
    };
    try {
      return await this.executeSubAgentUntracked(state, nodeId, agentId, prompt, config);
    } finally {
      // The watchdog drains its underlying promise before returning/throwing.
      confirmStopped();
    }
  }

  private async executeSubAgentUntracked(
    state: TState,
    nodeId: string,
    agentId: string,
    prompt: string,
    config: Record<string, unknown>,
  ): Promise<{ output: unknown; threadId?: string; contractStatus: 'done' | 'blocked' | 'no_contract' }> {
    if (agentId === '__integration_call__') {
      const result = await this.executeToolCall(state, config);
      return { ...result, contractStatus: 'done' };
    }

    const { GraphRegistry } = await import('../services/GraphRegistry');

    const threadId = `workflow-playbook-${ nodeId }-${ Date.now() }`;
    const agentConfigChannel = agentId || threadId;

    const { graph, state: subState } = await GraphRegistry.getOrCreateAgentGraph(agentConfigChannel, threadId) as {
      graph: any;
      state: any;
    };

    // Register this sub-agent's threadId on the parent so a user-abort
    // on the parent routine can fan-out and cancel every in-flight
    // sub-agent. Without this the parent walker stops at the next step
    // boundary but sub-agent graphs keep running their LLM/tool loops
    // until they return naturally.
    const parentMeta = (state as any).metadata;
    if (parentMeta) {
      const active = (parentMeta.activeSubAgentThreadIds ??= []);
      if (!active.includes(threadId)) active.push(threadId);
    }

    if (!prompt || !prompt.trim()) {
      console.error(`[PlaybookController] executeSubAgent: empty prompt for node "${ nodeId }" agent "${ agentId }" — sub-agent would receive no user message`);
      throw new Error(`Sub-agent "${ agentId || nodeId }" received an empty prompt. The orchestrator must produce a non-empty task message.`);
    }

    if (!Array.isArray(subState.messages)) {
      subState.messages = [];
    }
    subState.messages.push({ role: 'user', content: prompt });

    subState.metadata.isSubAgent = true;
    // Runs in-process inside the parent's container on purpose; let the ownership guard accept it.
    agentContainerOwnerStamp.stamp(subState.metadata, parentMeta);
    // Workflow-node agents do real work — primary model chain, not the
    // subconscious observer slot.
    subState.metadata.modelSlot = 'primary';
    inheritSubAgentToolPolicy(state, subState, config);

    const parentChannel = (state as any).metadata?.wsChannel || 'sulla-desktop';
    subState.metadata.workflowNodeId = nodeId;
    subState.metadata.workflowParentChannel = parentChannel;
    // Work done by this sub-agent counts as activity for the run that owns it.
    subState.metadata.activityKeys = RunActivity.inherit(parentMeta);

    // Bumpers in BaseNode.onToken / onActivity and ToolExecutor.
    // executeToolCalls update lastActivityMs as work happens; the shared
    // watchdog seeds/reads it via raceWithSubAgentWatchdog.
    let finalState: any;
    try {
      finalState = await this.raceWithSubAgentWatchdog(
        subState,
        `Sub-agent "${ agentId || nodeId }"`,
        async() => {
          try {
            return await graph.execute(subState);
          } finally {
            // Nested workflows can return before their own children stop.
            while (graph.hasUnconfirmedWorkflowWorkers?.()) {
              await new Promise(resolve => setTimeout(resolve, 1500));
            }
          }
        },
      );

    } finally {
      // Persist the graph turn even when the provider/worker throws after
      // emitting messages. This closes the crash window between playbook
      // nodes and leaves a truthful partial transcript for recovery readers.
      const persistedState = finalState || subState;
      // Best-effort: a persistence failure must not mask the worker's own error.
      try {
        await ConversationThreadStore.saveThreadState(threadId, {
          thread: {
            id:       threadId,
            title:    String((persistedState as any)?.metadata?.agent?.name || agentId || nodeId),
            messages: Array.isArray((persistedState as any)?.messages) ? (persistedState as any).messages : [],
          },
        });
      } catch (err) {
        console.error(`[PlaybookController] Failed to persist sub-agent transcript ${ threadId }:`, err);
      }

      // Deregister from the parent's active-sub-agents list. Must run on
      // every exit path — success, contract-violation, or thrown error —
      // so an abort that fans out to stale threadIds doesn't see zombies.
      if (parentMeta?.activeSubAgentThreadIds) {
        const arr: string[] = parentMeta.activeSubAgentThreadIds;
        const idx = arr.indexOf(threadId);
        if (idx >= 0) arr.splice(idx, 1);
      }
    }

    const agentMeta = (finalState.metadata)?.agent || {};
    const agentStatus = String(agentMeta.status || '').toLowerCase();

    if (agentStatus === 'blocked') {
      const blockerReason = agentMeta.blocker_reason || 'Unknown blocker';
      const unblockReqs = agentMeta.unblock_requirements || '';
      return {
        output:         `[BLOCKED] ${ blockerReason }${ unblockReqs ? ` | Requirements: ${ unblockReqs }` : '' }`,
        threadId,
        contractStatus: 'blocked',
      };
    }

    if (agentStatus === 'done') {
      const output = finalState.metadata?.finalSummary ||
        finalState.messages?.[finalState.messages.length - 1]?.content ||
        '';
      return { output, threadId, contractStatus: 'done' };
    }

    const partialOutput = finalState.metadata?.finalSummary ||
      finalState.messages?.[finalState.messages.length - 1]?.content ||
      '';
    console.warn(`[PlaybookController:executeSubAgent] Sub-graph "${ agentId }" returned without contract. agentStatus="${ agentStatus }", messages=${ finalState.messages?.length ?? 0 }, threadId=${ threadId }`);

    return { output: partialOutput, threadId, contractStatus: 'no_contract' };
  }

  // ─── Sub-Agent With Retry ───────────────────────────────────────

  private executeSubAgentWithRetry(
    state: TState,
    nodeId: string,
    agentId: string,
    prompt: string,
    config: Record<string, unknown>,
    nodeLabel: string,
    maxRetries: number,
  ): void {
    const workflowExecutionId = (state as any).metadata?.activeWorkflow?.executionId;
    const attempt = async(attemptNum: number): Promise<void> => {
      try {
        console.log(`[PlaybookController] Sub-agent "${ nodeLabel }" attempt ${ attemptNum }/${ maxRetries }`);
        const result = await this.executeSubAgent(state, nodeId, agentId, prompt, config);
        if (!workflowExecutionId || !this.isWorkflowLive(state, workflowExecutionId)) {
          this.pendingSubAgents.delete(nodeId);
          return;
        }
        const resultText = typeof result.output === 'string' ? result.output : JSON.stringify(result.output);

        if (result.contractStatus === 'blocked') {
          console.log(`[PlaybookController] Sub-agent "${ nodeLabel }" blocked — escalating (orchestrator will attempt to answer first)`);
          this.pendingSubAgents.delete(nodeId);
          this.pendingEscalations.push({
            nodeId,
            nodeLabel,
            agentId,
            prompt,
            config,
            question: resultText,
            threadId: result.threadId,
          });

          const escExecId = (state as any).metadata?.activeWorkflow?.executionId;
          if (escExecId) {
            import('../database/models/WorkflowPendingCompletionModel').then(({ WorkflowPendingCompletionModel }) => {
              WorkflowPendingCompletionModel.saveEscalation({ executionId: escExecId, nodeId, nodeLabel, agentId, prompt, config, question: resultText, threadId: result.threadId })
                .catch(e => {
                  console.error('[PlaybookController] CHECKPOINT FAILED — escalation not persisted. Recovery after crash will lose this node:', e);
                  playbookLog('checkpoint_failed', { kind: 'escalation', executionId: escExecId, nodeId, error: String(e) });
                  try {
                    getWebSocketClientService().send((state as any).metadata?.wsChannel || 'sulla-desktop', { type: 'workflow_execution_event', data: { type: 'checkpoint_degraded', nodeId, kind: 'escalation', timestamp: new Date().toISOString() }, timestamp: Date.now() });
                  } catch { /* WS down — already degraded */ }
                });
            }).catch(e => {
              console.error('[PlaybookController] CHECKPOINT FAILED — could not import DB model for escalation:', e);
              playbookLog('checkpoint_failed', { kind: 'escalation_import', executionId: escExecId, nodeId, error: String(e) });
            });
          }

          try {
            const ws = getWebSocketClientService();
            const channel = (state as any).metadata?.wsChannel || 'sulla-desktop';
            ws.send(channel, {
              type:      'workflow_execution_event',
              data:      {
                type:      'sub_agent_blocked',
                nodeId,
                nodeLabel,
                question:  resultText.slice(0, 500),
                timestamp: new Date().toISOString(),
              },
              timestamp: Date.now(),
            });
          } catch (e) { playbookLog('ws_send_failed', { nodeId, error: String(e) }); }

          this.triggerPlaybookContinuation(state);
          return;
        }

        if (result.contractStatus === 'no_contract' && attemptNum < maxRetries) {
          console.warn(`[PlaybookController] Sub-agent "${ nodeLabel }" returned without contract (attempt ${ attemptNum }), retrying...`);
          this.emitPlaybookEvent(state, 'node_retrying', { nodeId, nodeLabel, attempt: attemptNum, reason: 'no_contract' });
          return attempt(attemptNum + 1);
        }

        if (result.contractStatus === 'done' || attemptNum >= maxRetries) {
          this.pendingCompletions.push({ nodeId, nodeLabel, output: result.output, threadId: result.threadId });

          const execId = (state as any).metadata?.activeWorkflow?.executionId;
          if (execId) {
            import('../database/models/WorkflowPendingCompletionModel').then(({ WorkflowPendingCompletionModel }) => {
              WorkflowPendingCompletionModel.saveCompletion({ executionId: execId, nodeId, nodeLabel, output: result.output, threadId: result.threadId })
                .catch(e => {
                  console.error('[PlaybookController] CHECKPOINT FAILED — completion not persisted. Recovery after crash will re-run this node:', e);
                  playbookLog('checkpoint_failed', { kind: 'completion', executionId: execId, nodeId, error: String(e) });
                  try {
                    getWebSocketClientService().send((state as any).metadata?.wsChannel || 'sulla-desktop', { type: 'workflow_execution_event', data: { type: 'checkpoint_degraded', nodeId, kind: 'completion', timestamp: new Date().toISOString() }, timestamp: Date.now() });
                  } catch { /* WS down — already degraded */ }
                });
            }).catch(e => {
              console.error('[PlaybookController] CHECKPOINT FAILED — could not import DB model for completion:', e);
              playbookLog('checkpoint_failed', { kind: 'completion_import', executionId: execId, nodeId, error: String(e) });
            });
          }

          try {
            const ws = getWebSocketClientService();
            const channel = (state as any).metadata?.wsChannel || 'sulla-desktop';
            ws.send(channel, {
              type: 'workflow_execution_event',
              data: {
                type:      'sub_agent_completed',
                nodeId,
                nodeLabel,
                output:    resultText.slice(0, 500),
                threadId:  result.threadId,
                timestamp: new Date().toISOString(),
              },
              timestamp: Date.now(),
            });
          } catch (e) { playbookLog('ws_send_failed', { nodeId, error: String(e) }); }

          this.triggerPlaybookContinuation(state);
        }
      } catch (err: any) {
        if (!workflowExecutionId || !this.isWorkflowLive(state, workflowExecutionId)) {
          this.pendingSubAgents.delete(nodeId);
          return;
        }
        const errorMsg = err.message || String(err);
        console.error(`[PlaybookController] Sub-agent "${ nodeLabel }" threw (attempt ${ attemptNum }/${ maxRetries }):`, errorMsg);

        if (attemptNum < maxRetries) {
          this.emitPlaybookEvent(state, 'node_retrying', { nodeId, nodeLabel, attempt: attemptNum, reason: 'exception', error: errorMsg });
          return attempt(attemptNum + 1);
        }

        this.pendingFailures.push({ nodeId, nodeLabel, error: errorMsg });

        const failExecId = (state as any).metadata?.activeWorkflow?.executionId;
        if (failExecId) {
          import('../database/models/WorkflowPendingCompletionModel').then(({ WorkflowPendingCompletionModel }) => {
            WorkflowPendingCompletionModel.saveFailure({ executionId: failExecId, nodeId, nodeLabel, error: errorMsg })
              .catch(e => {
                console.error('[PlaybookController] CHECKPOINT FAILED — failure record not persisted:', e);
                playbookLog('checkpoint_failed', { kind: 'failure', executionId: failExecId, nodeId, error: String(e) });
                try {
                  getWebSocketClientService().send((state as any).metadata?.wsChannel || 'sulla-desktop', { type: 'workflow_execution_event', data: { type: 'checkpoint_degraded', nodeId, kind: 'failure', timestamp: new Date().toISOString() }, timestamp: Date.now() });
                } catch { /* WS down — already degraded */ }
              });
          }).catch(e => {
            console.error('[PlaybookController] CHECKPOINT FAILED — could not import DB model for failure:', e);
            playbookLog('checkpoint_failed', { kind: 'failure_import', executionId: failExecId, nodeId, error: String(e) });
          });
        }

        try {
          const ws = getWebSocketClientService();
          const channel = (state as any).metadata?.wsChannel || 'sulla-desktop';
          ws.send(channel, {
            type: 'workflow_execution_event',
            data: {
              type:      'sub_agent_failed',
              nodeId,
              nodeLabel,
              error:     errorMsg,
              timestamp: new Date().toISOString(),
            },
            timestamp: Date.now(),
          });
        } catch { /* best-effort */ }

        this.triggerPlaybookContinuation(state);
      }
    };

    attempt(1).catch(err => {
      console.error(`[PlaybookController] executeSubAgentWithRetry unhandled error:`, err);
    });
  }

  // ─── Continuation Trigger ───────────────────────────────────────

  private triggerPlaybookContinuation(state: TState): void {
    const meta = (state as any).metadata;
    if (meta?.options?.abort?.explicitlyStopped) return;
    const runAbort = this.captureRunAbort(state);
    const executionId = meta?.activeWorkflow?.executionId;
    if (!executionId || !this.isWorkflowLive(state, executionId)) return;
    if (this.isProcessingPlaybook) {
      this._continuationQueued = true;
      console.log('[PlaybookController] Playbook already processing, queued continuation for after unlock');
      return;
    }

    // Workflow continuations must re-enter the playbook while an active
    // workflow is still running. These flags can be inherited from the
    // surrounding chat state (and are intentionally used for normal chat
    // wake-ups), but treating them as idle here strands a completed child at
    // the frontier and leaves the execution running forever.
    if (shouldWakeWorkflowConversation(meta)) {
      const channel = meta?.wsChannel;
      const threadId = meta?.threadId;
      if (channel && threadId) {
        console.log(`[PlaybookController] Graph is idle — sending WS wake-up on channel "${ channel }"`);
        try {
          const ws = getWebSocketClientService();
          ws.send(channel, {
            type: 'user_message',
            data: {
              content:  '[Workflow continuation: sub-agent completed]',
              threadId,
              metadata: { origin: 'workflow_continuation' },
            },
            timestamp: Date.now(),
          });
        } catch (err) {
          console.warn('[PlaybookController] Failed to send WS wake-up:', err);
        }
        return;
      }
    }

    setImmediate(async() => {
      if (runAbort.signal?.aborted) return;
      if (this.isProcessingPlaybook) {
        this._continuationQueued = true;
        return;
      }
      try {
        console.log('[PlaybookController] Triggering playbook continuation after sub-agent completion');
        await this.processWorkflowPlaybook(state, runAbort);
      } catch (err) {
        console.error('[PlaybookController] Post-completion playbook processing failed:', err);
      }
    });
  }

  // ─── Tool Call Execution ────────────────────────────────────────

  private async executeToolCall(state: TState, config: Record<string, unknown>): Promise<{ output: unknown }> {
    const integrationSlug = (config.integrationSlug as string) || '';
    const endpointName = (config.endpointName as string) || '';
    const accountId = (config.accountId as string) || 'default';
    const defaults = (config.defaults as Record<string, string>) || {};

    if (!integrationSlug || !endpointName) {
      return { output: { error: 'Missing integration or endpoint configuration' } };
    }

    const { getIntegrationConfigLoader } = await import('../integrations/configApi');
    const loader = getIntegrationConfigLoader();
    const client = loader.getClient(integrationSlug);

    if (!client) {
      return { output: { error: `Integration "${ integrationSlug }" not found` } };
    }

    const options: Record<string, any> = { accountId };
    const { usesContainerVaultAuthority, configuredVaultBrokerProvider } = await import('../../vault-broker');
    const endpoint = client.getEndpoint(endpointName);
    const requiresVaultScope = endpoint?.endpoint.auth !== 'none';
    if (usesContainerVaultAuthority()) {
      if (requiresVaultScope) {
        const metadata = (state as any).metadata ?? {};
        const agentIdentity = String(metadata.agentId ?? metadata.wsChannel ?? '').trim();
        const threadId = String(metadata.threadId ?? '').trim();
        if (!agentIdentity || !threadId) throw new Error('Integration call requires trusted graph identity');
        options.executionContext = await configuredVaultBrokerProvider.issueLocalBrokerContext({
          agentId: agentIdentity,
          podId:   String(metadata.podId ?? `desktop:${ threadId }`),
          credentialScope: { integration_id: integrationSlug, account_id: accountId },
          threadId,
          jobId: metadata.jobId,
          workflowExecutionId: metadata.activeWorkflow?.executionId,
          orgId: metadata.orgId,
          signal: metadata.options?.abort?.signal,
        });
      }
    } else {
      try {
        const { getIntegrationService } = await import('../services/IntegrationService');
        const integrationService = getIntegrationService();
        const values = await integrationService.getFormValues(integrationSlug, accountId);
        const apiKeyVal = values.find((v: { property: string; value: string }) =>
          v.property === 'api_key' || v.property === 'apiKey' || v.property === 'token',
        );
        if (apiKeyVal?.value) options.apiKey = apiKeyVal.value;
        const tokenVal = values.find((v: { property: string; value: string }) => v.property === 'access_token');
        if (tokenVal?.value) options.token = tokenVal.value;
      } catch (err) {
        console.warn('[PlaybookController] Could not load credentials:', err);
      }
    }

    const result = await client.call(endpointName, defaults, options);
    return { output: result };
  }
}
