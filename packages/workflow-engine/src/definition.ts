// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// ── Node categories and subtypes ──

export type WorkflowNodeCategory = 'trigger' | 'agent' | 'routing' | 'flow-control' | 'io';

// `manual` and `schedule` are the only subtypes available from the palette.
// The remaining values are kept for back-compat — older saved routines still
// validate, but new ones can no longer pick them.
export type TriggerNodeSubtype = 'manual' | 'schedule' | 'chat-completions' | 'calendar' | 'chat-app' | 'heartbeat' | 'sulla-desktop' | 'workbench';
export type AgentNodeSubtype = 'agent' | 'integration-call' | 'tool-call' | 'orchestrator-prompt' | 'function';
export type RoutingNodeSubtype = 'router' | 'condition';
export type FlowControlNodeSubtype = 'wait' | 'loop' | 'parallel' | 'merge' | 'sub-workflow';
export type IONodeSubtype = 'user-input' | 'response' | 'transfer' | 'desktop-notification';

export type WorkflowNodeSubtype =
  | TriggerNodeSubtype
  | AgentNodeSubtype
  | RoutingNodeSubtype
  | FlowControlNodeSubtype
  | IONodeSubtype;

/**
 * The one trigger shape WorkflowSchedulerService actually arms —
 * scanAndSchedule filters on exactly this category/subtype pair. Shared
 * by the scheduler and the workflow validator so the armable shape and
 * the validated shape cannot drift apart (#493).
 */
export const SCHEDULE_TRIGGER = {
  category: 'trigger',
  subtype:  'schedule',
} as const satisfies { category: WorkflowNodeCategory; subtype: TriggerNodeSubtype };

// ── Per-node config types ──

export interface TriggerNodeConfig {
  triggerType:        TriggerNodeSubtype;
  /** Used by the WorkflowRegistry to determine if this workflow should handle a given message */
  triggerDescription: string;
}

export type ScheduleFrequency = 'every-minutes' | 'hourly' | 'daily' | 'weekly' | 'monthly';

export interface ScheduleTriggerNodeConfig extends TriggerNodeConfig {
  /** How often the workflow runs */
  frequency:       ScheduleFrequency;
  /** For 'every-minutes': interval in minutes (e.g. 5, 15, 30) */
  intervalMinutes: number;
  /** Hour of day (0-23) — used by daily/weekly/monthly */
  hour:            number;
  /** Minute of hour (0-59) — used by daily/weekly/monthly/hourly */
  minute:          number;
  /** Day of week (0=Sun .. 6=Sat) — used by weekly */
  dayOfWeek:       number;
  /** Day of month (1-31) — used by monthly */
  dayOfMonth:      number;
  /** IANA timezone (e.g. "America/New_York"). Empty = system default. */
  timezone:        string;
}

export interface AgentNodeConfig {
  agentId:                  string | null;
  agentName:                string;
  /** Injected directly into the sub-agent's prompt as system-level context/instructions. */
  additionalPrompt:         string;
  /** Instructions for the orchestrator on how to deploy this sub-agent. The orchestrator
   *  reads these and formulates the actual user message sent to the sub-agent. Supports {{variable}} syntax. */
  orchestratorInstructions: string;
  /** Criteria the orchestrator uses to evaluate the sub-agent's response after execution. */
  successCriteria:          string;
  /** Describes the expected completion structure. The workflow wraps this in XML contract
   *  tags and the orchestrator tells the sub-agent to respond within them. */
  completionContract:       string;
}

export interface OrchestratorPromptNodeConfig {
  /** Message sent to the orchestrating agent. Supports {{variable}} syntax for upstream outputs. */
  prompt: string;
}

export interface ToolCallNodeConfig {
  /** Native tool name (e.g. "docker_build", "redis_get") */
  toolName: string;
  /** Default parameter values — keys are param names, values support {{variable}} syntax */
  defaults: Record<string, string>;
  /**
   * When true, a failed call (non-zero exit, success:false, error payload)
   * records the failure text as this node's output (marked `failed: true`) and
   * the run continues. When false/omitted the run fails.
   */
  continueOnError?: boolean;
}

export interface IntegrationCallNodeConfig {
  /** Integration slug (e.g. "anthropic", "apollo") */
  integrationSlug:    string;
  /** Endpoint name from the YAML (e.g. "messages-create") */
  endpointName:       string;
  /** Account ID for the integration connection */
  accountId:          string;
  /** Default parameter values — keys are param names, values support {{variable}} syntax */
  defaults:           Record<string, string>;
  /** Description shown to the orchestrator before the call executes, for parameter validation. */
  preCallDescription: string;
}

export interface FunctionNodeConfig {
  /**
   * Slug of a function in ~/sulla/functions/. Runtime (python/node/shell) is
   * derived from the function's own function.yaml — not picked here.
   */
  functionRef:         string;
  /**
   * Input value bindings. Values support {{variable}} template syntax. Hand-written
   * YAML may also carry typed JSON values (e.g. `prod: true`); the walker passes
   * those through unchanged.
   */
  inputs:              Record<string, string>;
  /**
   * Integration → account binding. Keys are integration slugs the function declared.
   * Value is the chosen accountId, or `null` meaning the orchestrating agent picks at
   * runtime. The orchestrator may ALSO override a non-null choice if its context
   * makes a different account more appropriate.
   */
  integrationAccounts: Record<string, string | null>;
  /** Override the function's declared timeout (e.g. "60s"). Null = use function default. */
  timeoutOverride:     string | null;
  /** Same as ToolCallNodeConfig.continueOnError: record the failure and keep going instead of failing the run. */
  continueOnError?:    boolean;
}

export interface RouterNodeConfig {
  classificationPrompt: string;
  routes:               { label: string; description: string }[];
}

export interface ConditionNodeConfig {
  rules:      { field: string; operator: string; value: string }[];
  combinator: 'and' | 'or';
}

export interface WaitNodeConfig {
  delayAmount: number;
  delayUnit:   'seconds' | 'minutes' | 'hours';
}

export interface LoopNodeConfig {
  /** 'iterations' = fixed count, 'for-each' = iterate over upstream merge, 'ask-orchestrator' = orchestrator decides count */
  loopMode:           'iterations' | 'for-each' | 'ask-orchestrator';
  maxIterations:      number;
  condition:          string;
  /** How to evaluate the stop condition: 'template' for {{variable}} matching, 'llm' for orchestrator evaluation */
  conditionMode:      'template' | 'llm';
  /** For 'ask-orchestrator' mode: prompt sent to the orchestrator to determine iteration count */
  orchestratorPrompt: string;
}

export interface ParallelNodeConfig {
  // Structural node — branching is defined by edges
}

export interface MergeNodeConfig {
  strategy: 'wait-all' | 'first';
}

export interface SubWorkflowNodeConfig {
  workflowId:         string | null;
  awaitResponse:      boolean;
  /** Optional agent to orchestrate this sub-workflow instead of the parent orchestrator */
  agentId:            string | null;
  /** Instructions passed to the orchestrating agent when agentId is set */
  orchestratorPrompt: string;
}

export interface UserInputNodeConfig {
  promptText: string;
}

export interface ResponseNodeConfig {
  /** Template string for the response. Supports {{variable}} syntax. When empty, passes through upstream output. */
  responseTemplate: string;
  /**
   * Opt into an Agent-written response. Default false: the runtime emits the
   * rendered template (or upstream passthrough) directly without starting an Agent.
   */
  respondWithAgent?: boolean;
}

export interface TransferNodeConfig {
  targetWorkflowId: string | null;
}

// ── Runtime execution state (never serialized to JSON) ──

export type WorkflowNodeStatus =
  | 'pending'
  | 'running'
  | 'completed'
  | 'failed'
  | 'skipped'
  | 'waiting';

export interface NodeThinkingMessage {
  content:   string;
  role:      'assistant' | 'system';
  kind:      string;
  timestamp: string;
}

export interface WorkflowNodeExecutionState {
  status:            WorkflowNodeStatus;
  threadId?:         string;
  output?:           unknown;
  error?:            string;
  startedAt?:        string;
  completedAt?:      string;
  /** Accumulated thinking/conversation messages from the running agent */
  thinkingMessages?: NodeThinkingMessage[];
}

// ── Node data (stored in vue-flow node.data) ──

export interface WorkflowNodeData {
  subtype:    WorkflowNodeSubtype;
  category:   WorkflowNodeCategory;
  label:      string;
  config:     Record<string, any>;
  /** Runtime-only — present during/after workflow execution */
  execution?: WorkflowNodeExecutionState;
}

// ── Serialized structures for persistence ──

export interface WorkflowNodeSerialized {
  id:       string;
  type:     'workflow';
  position: { x: number; y: number };
  data:     WorkflowNodeData;
}

export interface WorkflowEdgeSerialized {
  id:            string;
  source:        string;
  target:        string;
  sourceHandle?: string;
  targetHandle?: string;
  label?:        string;
  animated?:     boolean;
}

// ── Workflow status (determined by subfolder: draft/, production/, archive/) ──

export type WorkflowStatus = 'draft' | 'production' | 'archive';

// ── Top-level workflow definition (saved as YAML to ~/sulla/workflows/<status>/) ──

export interface WorkflowDefinition {
  /** Maximum active (running or suspended) executions for this workflow. */
  maxConcurrentRuns?: number;
  /** Legacy compatibility. Prefer maxConcurrentRuns. */
  concurrencyPolicy?: 'forbid' | 'allow';
  /** Deterministic function admission, before creating an agent graph. */
  preflight?: { functionRef: string; inputs?: Record<string, unknown> };
  /** Explicit opt-in to the graph-owned browser for scheduled execution. */
  browser?: boolean;
  auto_restart?: boolean;
  id:          string;
  name:        string;
  description: string;
  version:     1;
  createdAt:   string;
  updatedAt:   string;
  nodes:       WorkflowNodeSerialized[];
  edges:       WorkflowEdgeSerialized[];
  viewport?:   { x: number; y: number; zoom: number };
}

// ── Workflow list item (returned by workflow-list IPC) ──

export interface WorkflowListItem {
  id:        string;
  name:      string;
  updatedAt: string;
  status:    WorkflowStatus;
}
