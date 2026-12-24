// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// Graph - Generic DAG executor for agent graphs.
// Playbook/workflow orchestration is in controllers/PlaybookController.ts.

import { AgentNode } from './AgentNode';
import { AgentGraphRouter } from './AgentGraphRouter';
import { NoToolTurnGuard } from '../services/NoToolTurnGuard';
import { HeartbeatNode } from './HeartbeatNode';
import { InputHandlerNode } from './InputHandlerNode';
import { SubconsciousAgentNode } from './SubconsciousAgentNode';
import { PlaybookController } from '../controllers/PlaybookController';
import { SullaSettingsModel } from '../database/models/SullaSettingsModel';
import { isAbortSignal, throwIfAborted } from '../services/AbortService';
import { getConversationLogger } from '../services/ConversationLogger';
import { isContainerLifecycleLost } from '../languagemodels/cliFaultRecovery';
import { getWebSocketClientService } from '../services/WebSocketClientService';
import { memoryWriterInboxProvider } from '../app/Providers/MemoryWriterInboxServiceProvider';

import type { ChatMessage } from '../languagemodels/BaseLanguageModel';
import type { AgentModelChoice } from '../languagemodels/modelRoutingTypes';
import type { AbortService } from '../services/AbortService';
import type { WorkflowPlaybookState } from '../workflow/types';

// ============================================================================
// CONFIGURATION CONSTANTS
// ============================================================================

const DEFAULT_WS_CHANNEL = 'heartbeat';

// ============================================================================
// THREAD STATE INTERFACES
// ============================================================================

/**
 * Generic node interface for any graph execution.
 * Nodes MUST ONLY write facts/verdicts to state — no routing decisions.
 * @template TState - Specific state shape (BaseThreadState, OverlordThreadState, etc.)
 */
export interface GraphNode<TState> {
  /** Unique node identifier (must be graph-unique, e.g. 'tactical_executor') */
  id: string;

  /** Human-readable name for logs/debug */
  name: string;

  /**
   * Core execution logic.
   * - Perform work (plan, execute, critique, write, etc.)
   * - Mutate state.metadata with results/facts only
   * - Return neutral decision (graph edges handle real next node)
   */
  execute(state: TState): Promise<NodeResult<TState>>;

  /** Optional: one-time setup (LLM init, tool registration, etc.) */
  initialize?(): Promise<void>;

  /** Optional: cleanup on graph destroy */
  destroy?(): Promise<void>;
}

/**
 * Minimal result type every node must return.
 * Keeps routing out of nodes — edges interpret state facts.
 */
export interface NodeResult<TState> {
  state:    TState;                  // mutated/updated state
  decision: NodeDecision;         // neutral signal only
}

// NodeResult must always be one of:
type NodeDecision =
  | { type: 'end' }
  | { type: 'goto', nodeId: string }
  | { type: 'continue' }           // same node, more work
  | { type: 'next' }               // follow static/conditional edge
  | { type: 'revise' };             // go back to planner/critic

export interface GraphEdge<TState> {
  from: string;
  to:   string | ((state: TState) => string | null);
}

// Base shared across all thread states
export interface BaseThreadState {
  messages: ChatMessage[];

  prompt?: string;

  // Tools found dynamically (accumulates across multiple calls)
  foundTools?: any[];

  metadata: {
    action:                'direct_answer' | 'ask_clarification' | 'use_tools' | 'create_plan' | 'run_again';
    threadId:              string;
    // Correlation id of the current graph run; set by BackendGraphWebSocketService and spawn_agent.
    runId?:                string;
    wsChannel:             string;
    /**
     * Stable agent identity set when the graph is created. Unlike wsChannel,
     * this is not rewritten when a turn arrives through another transport.
     */
    agentId?:              string;
    /** Runtime-reported models that returned output in this conversation. */
    inheritedResumeModel?: import('../languagemodels/modelRouter').ModelCandidate;
    workflowResponseModels?: import('../../shared/agentState/AgentModelStatus').AgentModelStatusValue[];
    /** Set by the canonical delegated launch path after the scope is validated. */
    productOwnerWorkflowStep?: import('../../shared/productOwnerWorkflow').DelegatedWorkflowStep;
    /** Conversation logger ID — set by workflow agent handler or graph creator */
    conversationId?:       string;
    /** Heartbeat run provenance; present only on the root of a Heartbeat wake. */
    heartbeatRun?: import('../database/models/HeartbeatRunAuditModel').HeartbeatRunProvenance | null;
    /** Heartbeat lineage marker inherited by jobs a Heartbeat run launches. */
    heartbeatLineage?: import('../services/HeartbeatLineage').HeartbeatLineageMarker;
    /** Whether this agent may see other agents and team-operation instructions. */
    agentAwareness?:       boolean;
    /** Parent conversation ID (e.g. the workflow execution that spawned this graph) */
    parentConversationId?: string;

    /** Attribution from a claimed answer dispatch or an awaited live approval. */
    reportingDecisionFollowUp?: { id: string; threadId: string };
    reportingSteerRevision?: number;

    /** Last completed input disposition used to suppress duplicate silent wakes. */
    silentTurnDisposition?: import('../services/SilentTurnLedger').SilentTurnDispositionRecord;
    /** Bounded stable input ids already consumed by this thread. */
    silentTurnDeliveredInputIds?: string[];
    /** Persisted per-chat run-loop guard state, restored with the thread transcript. */
    chatRunLoopGuard?: import('../services/ChatRunLoopGuard').ChatRunLoopGuardMetadata;

    reasoning?: string;

    llmModel: string;
    llmLocal: boolean;

    cycleComplete:  boolean;
    waitingForUser: boolean;
    graphAbort?: 'stopped' | 'interrupted';

    /** True when this graph was spawned as a sub-agent (heartbeat, workflow, etc.) */
    isSubAgent: boolean;

    /** Recursion depth counter for nested sub-agent spawning (0 = top-level) */
    subAgentDepth: number;

    /** Parent's ws channel, so a sub-agent can message the parent back via <channel:...>. */
    workflowParentChannel?: string;

    /** Active remote-support capability; populated only for support-session turns. */
    supportSessionId?: string;
    supportContext?:    string;
    allowedToolNames?:  string[];
    /** Restricts the turn strictly to direct MCP/declared tools with zero native shell/file/web tools. */
    mcpOnlyTools?:      boolean;

    options: {
      abort?: AbortService;
    };

    currentNodeId:        string;
    consecutiveSameNode:  number;
    iterations:           number;
    revisionCount:        number;
    maxIterationsReached: boolean;

    memory: {
      knowledgeBaseContext: string;
      chatSummariesContext: string;
    };

    // any graph could technically call another graph, this is the format
    subGraph: {
      state:    'trigger_subgraph' | 'running' | 'completed' | 'failed';
      name:     'hierarchical';
      prompt:   string;
      response: string;
    };

    finalSummary:          string;
    totalSummary?:         string;
    finalState:            'failed' | 'running' | 'completed';

    // parent graph return
    returnTo: string | null;

    awarenessIncluded?: boolean;
    datetimeIncluded?:  boolean;
    hadToolCalls?:      boolean;
    hadUserMessages?:   boolean;

    /** Wall-clock timestamp (ms) of the most recent real signal from the
     *  agent — an LLM token, a tool call dispatch/return, or a thinking
     *  event. Read by PlaybookController's sub-agent inactivity watchdog
     *  to decide whether to bump an idle agent with a user nudge. */
    lastActivityMs?: number;

    /** When set, workflow tools (list/execute) are scoped to only this workflow */
    scopedWorkflowId?: string;

    /** Trust level of the caller */
    isTrustedUser?:      'trusted' | 'untrusted' | 'verify';
    /** Whether the user can see browser panels in the UI */
    userVisibleBrowser?: boolean;
    /** True while executing a direct HTTP/Tasker completions API turn. */
    directApiTurn?:      boolean;
    /** Opt a scheduled graph into Sulla's graph-bound in-app browser controller. */
    graphNativeBrowserController?: boolean;

    /** Active workflow playbook — when set, the agent orchestrates this workflow */
    activeWorkflow?: WorkflowPlaybookState;

    /** Stack of parent workflow playbooks when executing sub-workflows.
     *  Persisted so sub-workflow completion can pop back to the parent after restarts. */
    workflowStack?: { playbook: WorkflowPlaybookState; nodeId: string }[];
  };
}

/**
 * AgentGraph-specific thread state interface
 * Minimal state for the independent agent graph (InputHandler → Agent loop)
 */
export interface AgentGraphState extends BaseThreadState {
  metadata: BaseThreadState['metadata'] & {
    agent?: {
      /** From the resolved definition, never from its editable config. */
      definitionBuiltin?: boolean;
      // Config (loaded at graph creation from config.yaml)
      name?:         string;
      description?:  string;
      type?:         string;
      skills?:       string[];
      tools?:        string[];         // allowlist of tool names
      knowledgeAssociationRole?: 'project_reader' | 'project_writer' | 'knowledge_reader' | 'knowledge_writer';
      integrations?: string[];  // allowlist of integration slugs (empty = none, ["*"] = all)
      prompt?:       string;          // compiled .md files, no variable substitution
      excludeSoul?:  boolean;         // if true, skip the global soul prompt from settings
      model?:        string;          // per-agent model override: explicit model ID or tier name ('fast'|'balanced'|'powerful')
      provider?:     string;          // per-agent provider override (defaults to primary provider when only model is set)
      modelChoice?:  AgentModelChoice; // database-backed agent model_choice, also read by TurnProviderResolver
      modelChoiceExplicit?: boolean; // raw row choice was explicitly non-default before normalization
      effort?:                   string;          // explicit per-job Codex reasoning effort
      runLocation?:  'vm' | 'container';

      // Execution outcomes (set during runtime)
      status?:               'done' | 'blocked' | 'continue' | 'in_progress';
      status_report?:        string | null;
      response?:             string | null;
      blocker_reason?:       string | null;
      unblock_requirements?: string | null;
      updatedAt?:            number;
    };
    agentLoopCount?: number;
  };
}

// Back-compat alias while callers migrate to AgentGraph naming.
export type GeneralGraphState = AgentGraphState;

// Back-compat aliases — heartbeat now uses AgentGraphState
export type HeartbeatThreadState = AgentGraphState;
export type OverlordThreadState = AgentGraphState;

// ============================================================================
//
// Graph Class
//
//
//
// ============================================================================

/**
 * Watches one graph.execute run from start to finish. `endRun` is awaited
 * before execute returns on the normal path; `abandonRun` closes the run on
 * an error or abort without settling anything.
 */
export interface GraphRunGuard {
  beginRun(metadata: any): void;
  endRun(state: { metadata: any; messages?: any[] }): Promise<void>;
  abandonRun(metadata: any): void;
}

/**
 * Generic Graph engine for hierarchical agent execution.
 *
 * Supports any state shape via generics (TState).
 * - Nodes write facts/verdicts only
 * - Edges own all routing/advancement logic
 * - Handles abort, loop safety, WS completion signal
 * - Works standalone or as sub-graph (with returnTo flag)
 *
 * Usage:
 *   const graph = new Graph<BaseThreadState>();
 *   graph.addNode(new InputHandlerNode());
 *   graph.setEntryPoint('input_handler');
 *   const finalState = await graph.execute(initialState);
 *
 * @template TState - State interface (ThreadState, BaseThreadState, etc.)
 */
export class Graph<TState = BaseThreadState> {
  private nodes = new Map<string, GraphNode<TState>>();
  private edges = new Map<string, GraphEdge<TState>[]>();
  private entryPoint: string | null = null;
  private endPoints = new Set<string>();
  private initialized = false;
  private readonly runGuards: GraphRunGuard[] = [];

  // ── Playbook orchestration (delegated to PlaybookController) ──
  private playbookController = new PlaybookController<TState>(this);

  hasUnconfirmedWorkflowWorkers(): boolean {
    return this.playbookController.hasUnconfirmedWorkers();
  }

  /** True when this thread's running workflow execution is paused on exactly this human decision. */
  waitsOnWorkflowDecision(state: TState, executionId: string, decisionId: string): boolean {
    return this.playbookController.waitsOnHumanDecision(state, executionId, decisionId);
  }

  /** Re-enter this thread's workflow from an answered human decision, without a chat message. */
  resumeWorkflowFromDecision(state: TState, executionId: string, decisionId: string): boolean {
    return this.playbookController.resumeFromHumanDecision(state, executionId, decisionId);
  }

  /**
   * Add a node to the graph.
   * @param node - Node instance implementing GraphNode<TState>
   * @returns this for chaining
   */
  addNode(node: GraphNode<TState>): this {
    this.nodes.set(node.id, node);
    return this;
  }

  /** Attach a guard that observes every execute() run of this graph. */
  addRunGuard(guard: GraphRunGuard): this {
    this.runGuards.push(guard);
    return this;
  }

  /**
   * Add a static or conditional edge.
   * @param from - Starting node ID
   * @param to - Target node ID or conditional function (state => nextId | null)
   * @returns this for chaining
   */
  addEdge(
    from: string,
    to: string | ((state: TState) => string | null),
  ): this {
    const list = this.edges.get(from) || [];
    list.push({ from, to });
    this.edges.set(from, list);
    return this;
  }

  /**
   * Convenience alias for conditional edges.
   * @param from - Starting node ID
   * @param condition - Function returning next node ID or null
   * @returns this for chaining
   */
  addConditionalEdge(
    from: string,
    condition: (state: TState) => string | null,
  ): this {
    return this.addEdge(from, condition);
  }

  /**
   * Set the starting node.
   * @param nodeId - Node ID to begin execution
   * @returns this for chaining
   */
  setEntryPoint(nodeId: string): this {
    this.entryPoint = nodeId;
    return this;
  }

  /**
   * Mark nodes as valid termination points.
   * @param nodeIds - Node IDs where execution can end
   * @returns this for chaining
   */
  setEndPoints(...nodeIds: string[]): this {
    nodeIds.forEach(id => this.endPoints.add(id));
    return this;
  }

  /**
   * Initialize all nodes (call initialize() if present).
   */
  async initialize(): Promise<void> {
    if (this.initialized) return;
    for (const node of this.nodes.values()) {
      if (node.initialize) await node.initialize();
    }
    this.initialized = true;
  }

  /**
   * Get the entry point node ID. Used by PlaybookController for agent loop re-entry.
   */
  getEntryPoint(): string | null {
    return this.entryPoint;
  }

  /**
   * Get node by ID for testing and validation purposes
   * @param nodeId - The node identifier
   * @returns The node instance or undefined if not found
   */
  getNode(nodeId: string): GraphNode<TState> | undefined {
    return this.nodes.get(nodeId);
  }

  /**
   * Get all node IDs for validation purposes
   * @returns Array of all registered node IDs
   */
  getNodeIds(): string[] {
    return Array.from(this.nodes.keys());
  }

  /**
   * Execute the graph from entry point until end or max iterations.
   *
   * @param initialState - Starting state (TState)
   * @param maxIterations - Safety limit (default 1M)
   * @param options - Optional abort controller
   * @returns Final state after execution
   */
  async execute(
    initialState: TState,
    entryPointNodeId?: string,
    options?: { maxIterations: number; _isPlaybookReentry?: boolean; runAbort?: { readonly signal: AbortSignal | undefined } },
  ): Promise<TState> {
    if (!this.entryPoint) throw new Error('No entry point');

    const abort = (initialState as any).metadata.options?.abort as AbortService | AbortSignal | undefined;
    const signal = options?.runAbort ? options.runAbort.signal : (isAbortSignal(abort) ? abort : abort?.signal);
    await this.initialize();
    if (options?.runAbort) throwIfAborted(signal, 'Graph execution aborted');

    let state = initialState;
    (state as any).metadata.currentNodeId = entryPointNodeId || this.entryPoint;

    // Conversation logging (skip on playbook re-entry to avoid duplicates)
    const isReentry = options?._isPlaybookReentry ?? false;

    // Propagate reentry flag to metadata so downstream nodes (AgentNode, BaseNode)
    // can route orchestrator responses as workflow events instead of chat messages.
    const prevReentryFlag = (state as any).metadata._isPlaybookReentry;
    (state as any).metadata._isPlaybookReentry = isReentry;

    // On playbook reentry, reset cycle flags so the agent loop can run
    // multiple turns (e.g. file_search → exec → final answer) instead of
    // exiting immediately because cycleComplete was set from a prior cycle.
    if (isReentry) {
      const prevCycle = (state as any).metadata.cycleComplete;
      const prevWaiting = (state as any).metadata.waitingForUser;
      (state as any).metadata.cycleComplete = false;
      (state as any).metadata.waitingForUser = false;
      console.log(`[Graph] execute_reentry_reset: prevCycleComplete=${ prevCycle }, prevWaitingForUser=${ prevWaiting }, currentNodeId=${ (state as any).metadata.currentNodeId }`);
    }
    const convId = (state as any).metadata.conversationId;
    if (convId && !isReentry) {
      const convLogger = getConversationLogger();
      const meta = (state as AgentGraphState).metadata as AgentGraphState['metadata'] & { delegatedJobId?: string; parentConversationId?: string };
      const agentName = meta.agent?.name || meta.wsChannel || 'unknown';
      const parentId = meta.parentConversationId;
      convLogger.logGraphStarted(convId, agentName, {
        agentId: meta.wsChannel,
        channel: meta.wsChannel,
        heartbeatRun: meta.heartbeatRun,
        heartbeatLineage: meta.heartbeatLineage,
        graphOrigin: {
          delegated: Boolean(meta.isSubAgent || meta.delegatedJobId),
          builtin: meta.agent?.definitionBuiltin,
        },
        parentId,
      });
      this.recordTurnTrace(state as TState, 'turn_started', 'started', 'root_turn');
      // Log the initial user message if present
      const msgs = (state as any).messages;
      if (Array.isArray(msgs) && msgs.length > 0) {
        const lastMsg = msgs[msgs.length - 1];
        if (lastMsg?.role === 'user' && lastMsg?.content) {
          convLogger.logMessage(convId, 'user', String(lastMsg.content));
        }
      }
    }

    (state as any).metadata.iterations ??= 0;
    (state as any).metadata.consecutiveSameNode ??= 0;

    const maxIterations = options?.maxIterations ?? 1000000;

    for (const guard of this.runGuards) guard.beginRun((state as any).metadata);

    try {
      while ((state as any).metadata.iterations < maxIterations) {
        (state as any).metadata.iterations++;

        throwIfAborted(signal, 'Graph execution aborted');

        if ((state as any).metadata.cycleComplete) {
          // Debug: cycle complete break
          break;
        }

        if ((state as any).metadata.waitingForUser && (state as any).metadata.currentNodeId === 'input_handler') {
          // Debug: waiting for user break
          break;
        }

        const node = this.nodes.get((state as any).metadata.currentNodeId);
        if (!node) throw new Error(`Node missing: ${ (state as any).metadata.currentNodeId }`);

        const result: NodeResult<TState> = await node.execute(state);

        state = result.state;

        // Check abort immediately after node execution
        throwIfAborted(signal, 'Graph execution aborted');

        // yield to event loop
        await new Promise(r => setTimeout(r, 0));
        throwIfAborted(signal, 'Graph execution aborted');

        const currentNodeId = String((state as any).metadata.currentNodeId || '');
        const nextId = this.resolveNext(currentNodeId, result.decision, state);

        if (nextId === currentNodeId) {
          (state as any).metadata.consecutiveSameNode++;
        } else {
          (state as any).metadata.consecutiveSameNode = 0;
        }

        if (nextId === 'end' || (this.endPoints.has((state as any).metadata.currentNodeId) && result.decision.type === 'end')) {
          break;
        }

        (state as any).metadata.currentNodeId = nextId;
      }
    } catch (error: any) {
      for (const guard of this.runGuards) guard.abandonRun((state as any).metadata);
      // Restore reentry flag on error path
      (state as any).metadata._isPlaybookReentry = prevReentryFlag;

      if (this.recordAbort(error, convId, isReentry, abort, state)) throw error;
      if (convId) {
        getConversationLogger().logGraphCompleted(convId, 'failed', { error: error?.message || String(error) });
      }
      this.recordTurnTrace(state, 'turn_failed', 'failed', 'root_turn');
      // A failed turn is still a finished turn. Mark it complete and tell
      // the chat, or the thread looks "running" forever and its heartbeat
      // never fires to wake it back up.
      // Container loss is retried on the same state by the caller, so it
      // must not be marked finished here.
      if (!isReentry && !isContainerLifecycleLost(error)) this.finishFailedRun(state);
      throw error;
    }

    const hasActiveWorkflowPostLoop = !!(state as any).metadata?.activeWorkflow?.status &&
      (state as any).metadata.activeWorkflow.status === 'running';
    if (!hasActiveWorkflowPostLoop && (state as any).metadata.iterations >= maxIterations) {
      console.warn('Max iterations hit');
      (state as any).metadata.maxIterationsReached = true;
      (state as any).metadata.stopReason = 'max_loops';
      (state as any).metadata.waitingForUser = false;
    }

    // Run guards settle before execute returns: the delegated runner reads
    // the task row (e.g. a no-tool-turn park) right after this call.
    for (const guard of this.runGuards) await guard.endRun(state as any);

    // ── Workflow Playbook Integration ──
    // After the agent's normal cycle completes, check if there's an active
    // workflow to orchestrate. If so, process next steps and potentially
    // re-enter the agent loop with new messages.
    if (!isReentry) {
      try {
        throwIfAborted(signal, 'Graph execution aborted');
        state = await this.playbookController.processWorkflowPlaybook(state, { signal });
        throwIfAborted(signal, 'Graph execution aborted');
      } catch (error) {
        (state as any).metadata._isPlaybookReentry = prevReentryFlag;
        if (this.recordAbort(error, convId, isReentry, abort, state)) throw error;
        if (!isContainerLifecycleLost(error)) this.recordTurnTrace(state, 'turn_failed', 'failed', 'root_turn');
        if (!isContainerLifecycleLost(error)) this.finishFailedRun(state);
        throw error;
      }
    }

    // Conversation logging — graph completed (skip on playbook re-entry)
    if (convId && !isReentry) {
      const convLogger = getConversationLogger();
      const finalStatus = (state as any).metadata.maxIterationsReached
        ? 'max_iterations'
        : (state as any).metadata.stopReason === 'max_loops' ? 'max_loops' : 'completed';
      this.recordTurnTrace(state as TState, 'turn_completed', 'completed', 'root_turn', finalStatus === 'completed');
      convLogger.logGraphCompleted(convId, finalStatus, {
        iterations:  (state as any).metadata.iterations,
        agentStatus: (state as any).metadata.agent?.status,
      });
    }

    // Send completion signal (skip on playbook re-entry to avoid duplicate signals)
    if (!isReentry) {
      // Memory writer inbox: fire-and-forget, never blocks or fails the turn.
      this.notifyMemoryWriters(state);
      const stopReason = (state as any).metadata.stopReason || null;
      const waitingForUser = !!(state as any).metadata.waitingForUser;
      const ws = getWebSocketClientService();
      const connId = (state as any).metadata.wsChannel || 'heartbeat';
      ws.send(connId, {
        type: 'transfer_data',
        data: { role: 'system', content: 'graph_execution_complete', stopReason, waitingForUser, thread_id: (state as any).metadata.threadId },
      });
      // Clear stopReason after sending
      (state as any).metadata.stopReason = null;
    }

    // Restore previous reentry flag so nested reentries unwind correctly
    (state as any).metadata._isPlaybookReentry = prevReentryFlag;

    return state;
  }

  /** Tell the eight memory writers this thread finished a turn. Workflow and opted-out agents are skipped inside the notifier. */
  private notifyMemoryWriters(state: TState): void {
    try {
      memoryWriterInboxProvider.notifier().notifyTurnFinished((state as any).metadata);
    } catch (error) {
      console.warn('[MemoryWriterInbox] turn notify failed', error instanceof Error ? error.message : String(error));
    }
  }

  private recordAbort(error: unknown, convId: string | undefined, isReentry: boolean, abort: AbortService | AbortSignal | undefined, state?: TState): boolean {
    if ((error as { name?: string } | null)?.name !== 'AbortError') return false;
    if (!isReentry) {
      const stopped = !isAbortSignal(abort) && abort?.explicitlyStopped;
      if (state) this.recordTurnTrace(state, stopped ? 'turn_stopped' : 'turn_failed', stopped ? 'stopped' : 'unknown', stopped ? 'backend_stop' : 'unknown');
      if (convId) getConversationLogger().logGraphAborted(convId, stopped ? 'stopped' : 'interrupted');
    }
    return true;
  }

  private recordTurnTrace(
    state: TState,
    phase: 'turn_started' | 'turn_completed' | 'turn_failed' | 'turn_stopped',
    status: 'started' | 'completed' | 'failed' | 'stopped' | 'unknown',
    source: 'root_turn' | 'backend_stop' | 'unknown',
    success?: boolean,
  ): void {
    const metadata = (state as any)?.metadata;
    const threadId = typeof metadata?.conversationId === 'string' ? metadata.conversationId
      : typeof metadata?.threadId === 'string' ? metadata.threadId : undefined;
    if (!threadId) return;
    const runId = typeof metadata.runId === 'string' ? metadata.runId : undefined;
    const clientRunId = metadata.isSubAgent === true ? undefined
      : typeof metadata.clientRunId === 'string' ? metadata.clientRunId : undefined;
    const now = Date.now();
    const lastActivityAt = typeof metadata.lastActivityMs === 'number' && Number.isFinite(metadata.lastActivityMs) && metadata.lastActivityMs > 0
      ? metadata.lastActivityMs : undefined;
    try {
      getConversationLogger().recordChatStallTrace({
        threadId, ...(runId ? { runId } : {}), ...(clientRunId ? { clientRunId } : {}),
        phase, status, source, activitySource: 'unknown', at: now,
        ...(success !== undefined ? { success } : {}),
        ...(lastActivityAt ? { lastActivityAt, quietMs: Math.max(0, now - lastActivityAt) } : {}),
      }, runId);
    } catch { /* diagnostics must never change graph execution */ }
  }

  /**
   * End a turn that threw: mark the cycle complete so the backend no longer
   * reports the thread busy, and emit graph_execution_complete so the chat
   * leaves its running state. Best effort — the original error still wins.
   */
  private finishFailedRun(state: TState): void {
    const metadata = (state as any).metadata;
    metadata.cycleComplete = true;
    metadata.waitingForUser = true;
    const warn = (err: unknown) => console.warn('[Graph] Could not signal completion after a failed run:', err);
    try {
      Promise.resolve(getWebSocketClientService().send(metadata.wsChannel || 'heartbeat', {
        type: 'transfer_data',
        data: { role: 'system', content: 'graph_execution_complete', stopReason: 'error', waitingForUser: true, thread_id: metadata.threadId },
      })).catch(warn);
    } catch (err) {
      warn(err);
    }
    metadata.stopReason = null;
  }

  // ── Playbook methods have been extracted to PlaybookController ──

  /**
   * Resolve next node based on decision and edges.
   * @param current - Current node ID
   * @param decision - Node's returned decision
   * @param state - Current state
   * @returns Next node ID or 'end'
   */
  private resolveNext(current: string, decision: NodeDecision, state: TState): string {
    switch (decision.type) {
    case 'end': return 'end';
    case 'goto':
      if (this.nodes.has(decision.nodeId)) return decision.nodeId;
      console.warn(`[Graph] Invalid goto: ${ decision.nodeId }`);
      return 'end';
    case 'continue': return current;
    case 'revise':
      return this.getReviserFor(current) || 'end';
    case 'next':
      const edges = this.edges.get(current) || [];
      for (const edge of edges) {
        if (typeof edge.to === 'function') {
          const nextId = edge.to(state);
          if (nextId && this.nodes.has(nextId)) return nextId;
        } else if (this.nodes.has(edge.to)) {
          return edge.to;
        }
      }
      return 'end';
    }
  }

  /**
   * Get reviser node for revise decisions (stub - customize per graph).
   */
  private getReviserFor(nodeId: string): string | null {
    if (nodeId.includes('executor')) return 'planner';
    if (nodeId.includes('critic') || nodeId.includes('planner')) return 'strategic_planner';
    return null;
  }

  /**
   * Clean up all nodes.
   */
  async destroy(): Promise<void> {
    for (const node of this.nodes.values()) {
      if (node.destroy) await node.destroy();
    }
    this.nodes.clear();
    this.edges.clear();
    this.initialized = false;
  }
}

/**
 * Create initial thread state with first user message.
 * @param prompt - The initial user message content
 * @param metadata - Optional metadata for the message
 * @returns Fully initialized ThreadState
 */
export async function createInitialThreadState<T extends BaseThreadState>(
  prompt: string,
  overrides: Partial<T['metadata']> = {},
): Promise<T> {
  const now = Date.now();
  const msgId = nextMessageId();

  const llmModel = await SullaSettingsModel.get('remoteModel', '');
  const llmLocal = false;

  const baseMetadata: BaseThreadState['metadata'] = {
    action:               'direct_answer',  // Default action for initial state
    threadId:             overrides.threadId ?? nextThreadId(),
    wsChannel:            overrides.wsChannel ?? DEFAULT_WS_CHANNEL,
    llmModel,
    llmLocal,
    cycleComplete:        false,
    waitingForUser:       false,
    isSubAgent:           overrides.isSubAgent ?? false,
    subAgentDepth:        overrides.subAgentDepth ?? 0,
    options:              overrides.options ?? { abort: undefined },
    currentNodeId:        overrides.currentNodeId ?? 'input_handler',
    consecutiveSameNode:  0,
    iterations:           0,
    revisionCount:        0,
    maxIterationsReached: false,
    memory:               overrides.memory ?? {
      knowledgeBaseContext: '',
      chatSummariesContext: '',
    },
    subGraph: {
      state:    'completed',
      name:     'hierarchical',
      prompt:   '',
      response: '',
    },
    finalSummary:         '',
    totalSummary:         '',
    finalState:           'running',
    returnTo:             null,
  };

  const result = {
    messages: [{
      id:        msgId,
      role:      'user',
      content:   prompt.trim(),
      timestamp: now,
      metadata:  {
        type:   'initial_prompt',
        source: 'user',
      },
    }],
    metadata: {
      ...baseMetadata,
      ...overrides,
    },
  };

  return result as unknown as T;
}

let messageCounter = 0;
let threadCounter = 0;

export function nextMessageId(): string {
  return `msg_${ Date.now() }_${ ++messageCounter }`;
}

export function nextThreadId(): string {
  return `thread_${ Date.now() }_${ ++threadCounter }`;
}

// ============================================================================
//
// Graph Decision Trees
//
// ============================================================================

const MAX_HEARTBEAT_CYCLES = 10;

/**
 * Create the Heartbeat Graph for autonomous execution.
 *
 * Flow: InputHandler → HeartbeatNode (loops up to MAX_HEARTBEAT_CYCLES)
 *
 * Each HeartbeatNode cycle:
 *   1. Loads active projects & available skills
 *   2. Builds a rich autonomous prompt with context
 *   3. Spawns a fresh AgentGraph (with full tool access) as a sub-graph
 *   4. Captures outcome and decides whether to loop or stop
 *
 * The heartbeat graph is triggered by HeartbeatService on a timer
 * and by BackendGraphWebSocketService for the heartbeat channel.
 */
export function createHeartbeatGraph(): Graph<AgentGraphState> {
  const graph = new Graph<AgentGraphState>();

  graph.addNode(new InputHandlerNode<AgentGraphState>());
  graph.addNode(new HeartbeatNode());

  // InputHandler cleans up the initial prompt message, then → heartbeat
  graph.addEdge('input_handler', 'heartbeat');

  // Heartbeat conditional edge: mirrors AgentGraph routing via agent.status
  graph.addConditionalEdge('heartbeat', state => {
    const agentMeta = (state.metadata as any).agent || {};
    const agentStatus = String(agentMeta.status || '').trim().toLowerCase();

    if (agentStatus === 'done') {
      console.log('[HeartbeatGraph] Agent reported DONE — ending');
      return 'end';
    }

    if (agentStatus === 'blocked') {
      console.log('[HeartbeatGraph] Agent reported BLOCKED — ending');
      return 'end';
    }

    // Implicit continue for tool calls without wrapper
    if (agentStatus === 'in_progress' && (state.metadata as any).hadToolCalls) {
      const newLoopCount = ((state.metadata as any).agentLoopCount || 0) + 1;
      (state.metadata as any).agentLoopCount = newLoopCount;
      // Consume the flag — it describes "this cycle had tool calls". Once
      // we've used it to route the next step, clear it so a later cycle
      // that emits pure text (no wrapper, no tools) falls through to the
      // DONE path instead of looping forever on the stale signal. The
      // agent node resets this at the top of each LLM turn anyway, but
      // the assistant-already-responded short-circuit in normalizedChat
      // bypasses that reset — leading to a 4ms-per-cycle runaway where
      // the LLM never fires.
      state.metadata.hadToolCalls = false;
      console.log(`[HeartbeatGraph] Tool calls without wrapper — implicit continue (cycle ${ newLoopCount })`);
      return 'heartbeat';
    }

    // Explicit CONTINUE keeps the loop going
    if (agentStatus === 'continue') {
      const newLoopCount = ((state.metadata as any).agentLoopCount || 0) + 1;
      (state.metadata as any).agentLoopCount = newLoopCount;
      console.log(`[HeartbeatGraph] Cycle ${ newLoopCount } — continuing`);
      return 'heartbeat';
    }

    // Unknown status — default to done
    console.log(`[HeartbeatGraph] Status '${ agentStatus || 'unknown' }' — defaulting to DONE`);
    (state.metadata as any).agent = { ...(state.metadata as any).agent, status: 'done' };
    state.metadata.cycleComplete = true;
    return 'end';
  });

  graph.setEntryPoint('input_handler');
  graph.setEndPoints('heartbeat');

  return graph;
}

// Back-compat alias
export function createOverlordGraph(): Graph<AgentGraphState> {
  return createHeartbeatGraph();
}

// Back-compat alias while callers migrate to AgentGraph naming.
export function createGeneralGraph(): Graph<GeneralGraphState> {
  return createAgentGraph();
}

/**
 * Create the AgentGraph for independent agent execution.
 *
 * Flow: Input → Agent (loops on itself up to 20 times until DONE or BLOCKED)
 *
 * @returns {Graph} Fully configured AgentGraph
 */
export function createAgentGraph(): Graph<AgentGraphState> {
  const graph = new Graph<AgentGraphState>();

  graph.addNode(new InputHandlerNode());  // id: 'input_handler'
  graph.addNode(new AgentNode());         // id: 'agent'

  // Input → Agent
  graph.addEdge('input_handler', 'agent');

  // Agent routing: done/blocked → end, otherwise continue looping. The
  // no-tool-turn guard ends a DELEGATED run (metadata.delegatedJobId) that
  // loops 20 model turns in 10 minutes without a Sulla or provider-managed
  // tool call, then parks the task with one blocker. Interactive chats are
  // never ended by it.
  const noToolTurns = new NoToolTurnGuard();
  const router = new AgentGraphRouter(noToolTurns);
  graph.addRunGuard(noToolTurns);
  graph.addConditionalEdge('agent', state => router.route(state));

  graph.setEntryPoint('input_handler');
  graph.setEndPoints('agent');

  return graph;
}

/**
 * Subconscious Graph — minimal multi-turn tool-calling loop.
 *
 * Single node (SubconsciousAgentNode), no InputHandler.
 * Loops on tool calls or explicit AGENT_CONTINUE, exits on AGENT_DONE
 * or when the LLM stops calling tools.
 */
export function createSubconsciousGraph(): Graph<BaseThreadState> {
  const graph = new Graph<BaseThreadState>();

  graph.addNode(new SubconsciousAgentNode());  // id: 'subconscious'

  graph.addConditionalEdge('subconscious', (state) => {
    const agentMeta = (state.metadata as any).agent || {};
    const agentStatus = String(agentMeta.status || '').trim().toLowerCase();

    if (agentStatus === 'done') return 'end';
    if (agentStatus === 'continue') return 'subconscious';
    if (agentStatus === 'in_progress' && state.metadata.hadToolCalls) {
      // Consume — see AgentGraph branch above for rationale.
      state.metadata.hadToolCalls = false;
      return 'subconscious';
    }

    // Default: done
    return 'end';
  });

  graph.setEntryPoint('subconscious');
  graph.setEndPoints('subconscious');

  return graph;
}
