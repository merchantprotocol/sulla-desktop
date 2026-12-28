// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Workflow types — used by WorkflowPlaybook and the agent's graph loop.
 * Runtime-only types that are NOT persisted in workflow JSON/YAML files
 * (those live in pages/editor/workflow/types.ts).
 */

import type {
  WorkflowNodeSubtype,
  WorkflowNodeCategory,
  WorkflowDefinition,
} from './definition.js';

// ── Workflow Playbook State (lives in agent's BaseThreadState.metadata) ──

export type WorkflowPlaybookStatus = 'running' | 'completed' | 'failed' | 'aborted';

/**
 * Serializable workflow playbook state stored in the orchestrating agent's
 * state.metadata.activeWorkflow. The agent's graph loop checks this after
 * each cycle and processes the next workflow step.
 */
export interface WorkflowPlaybookState {
  workflowId:       string;
  executionId:      string;
  definition:       WorkflowDefinition;
  /** Node IDs currently ready to execute (the "frontier") */
  currentNodeIds:   string[];
  /** Node IDs that have finished executing */
  completedNodeIds: string[];
  /** Results from completed nodes, keyed by nodeId */
  nodeOutputs:      Record<string, PlaybookNodeOutput>;
  status:           WorkflowPlaybookStatus;
  /** Completed server Agent invocations per node; persisted with result checkpoints. */
  agentInvocationCounts?: Record<string, number>;
  /** When a router/condition node needs the agent to decide, this holds the pending prompt */
  pendingDecision?: {
    nodeId:      string;
    subtype:     WorkflowNodeSubtype;
    prompt:      string;
    /**
     * For response nodes: the response text with every resolvable {{...}}
     * reference filled in. Runtimes emit this as the node output instead of
     * starting an Agent unless `respondWithAgent` is true. Checkpoints written
     * before this field existed lack it; re-render them with ResponseNodeRenderer.
     */
    renderedResponse?: string;
    /** For response nodes: the author opted into an Agent-written response. */
    respondWithAgent?: boolean;
    /** For user-input nodes: the human decision whose answer resumes this node. */
    humanDecisionId?: string;
    /** For routers: the available routes */
    routes?:     { label: string; description: string; handleId: string }[];
    /** For conditions: the rules being evaluated */
    rules?:      { field: string; operator: string; value: string }[];
    /** How many times we've retried this decision (for router retry-on-mismatch) */
    retryCount?: number;
  };
  /**
   * A human decision the workflow is paused on outside a user-input node: an
   * agent node's "needs user input" hand-back, or a blocked sub-agent the
   * orchestrator could not answer. Re-entry consumes this decision's saved
   * answer exactly once; any other chat message never resumes it.
   */
  humanInputWait?: WorkflowHumanInputWait;
  /** Active loop iteration state, keyed by loop nodeId */
  loopState?:   Record<string, LoopIterationState>;
  /**
   * Raw user payload passed to the trigger when the routine was activated.
   * Distinct from the trigger node's `result` (which is the routine framing).
   * Used by `{{trigger}}` template substitution so node configs still resolve
   * to the user's input rather than to the framing preamble.
   */
  triggerInput?: unknown;
  startedAt:    string;
  completedAt?: string;
  error?:       string;
}

/** The saved decision a paused workflow resumes from, with what it needs to continue. */
export interface WorkflowHumanInputWait {
  decisionId: string;
  reason:     'needs-user-input' | 'agent-blocked';
  nodeId:     string;
  nodeLabel:  string;
  /** For a blocked sub-agent: how to re-launch it with the human's answer. */
  escalation?: { agentId: string; prompt: string; config: Record<string, unknown>; question: string };
}

/** Tracks iteration progress for a single loop node */
export interface LoopIterationState {
  currentIteration:        number;
  /** Shared thread ID across all iterations */
  threadId:                string;
  /** Accumulated conversation messages across all iterations (for training data) */
  accumulatedConversation: { role: string; content: string; iteration: number }[];
  /** Snapshot of body node outputs from each completed iteration */
  iterationResults: {
    index:       number;
    bodyOutputs: Record<string, PlaybookNodeOutput>;
  }[];
  /** Node IDs that form the loop body (cached after first discovery) */
  bodyNodeIds:            string[];
  /** Node IDs at the start of the loop body */
  bodyStartNodeIds:       string[];
  /** For 'for-each' mode: the full list of items being iterated over */
  items?:                 { nodeId: string; label: string; result: unknown }[];
  /** For 'for-each' mode: the current item for this iteration */
  currentItem?:           { nodeId: string; label: string; result: unknown };
  /** For 'ask-orchestrator' mode: the iteration count decided by the orchestrator */
  resolvedMaxIterations?: number;
}

export interface PlaybookNodeOutput {
  nodeId:      string;
  label:       string;
  subtype:     WorkflowNodeSubtype;
  category:    WorkflowNodeCategory;
  result:      unknown;
  threadId?:   string;
  completedAt: string;
  /** The node failed but its config set `continueOnError`; `result` holds the failure text. */
  failed?:     boolean;
}

// ── Node execution status (pushed to UI via WebSocket) ──

export type WorkflowNodeStatus =
  | 'pending'
  | 'running'
  | 'completed'
  | 'failed'
  | 'skipped'
  | 'waiting';   // paused for user-input

// ── WebSocket events sent to the UI ──

export type WorkflowExecutionEventType =
  | 'workflow_started'
  | 'workflow_completed'
  | 'workflow_failed'
  | 'workflow_aborted'
  | 'workflow_waiting'
  | 'node_started'
  | 'node_completed'
  | 'node_failed'
  | 'node_skipped'
  | 'node_waiting';

export interface WorkflowExecutionEvent {
  type:        WorkflowExecutionEventType;
  executionId: string;
  workflowId:  string;
  nodeId?:     string;
  nodeLabel?:  string;
  status?:     WorkflowNodeStatus;
  threadId?:   string;
  output?:     unknown;
  error?:      string;
  timestamp:   string;
}
