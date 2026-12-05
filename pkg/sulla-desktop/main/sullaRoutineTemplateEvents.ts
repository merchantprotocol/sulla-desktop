// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Routine-template IPC event handlers.
 *
 * The "My Templates" tab in RoutinesHome.vue is backed by the template
 * registry at ~/sulla/routines/<slug>/routine.yaml — each template is
 * its own git repo with a manifest, functions, and optional resources.
 *
 * Two handlers here:
 *   - `routines-template-list`      → scan the registry, parse manifests,
 *                                     return summary rows.
 *   - `routines-template-instantiate` → clone a template into a fresh row
 *                                       in the workflows table so the user
 *                                       can edit it on the canvas. Returns
 *                                       the new routine id.
 *
 * Kept in its own file (rather than bolted onto sullaWorkflowEvents.ts)
 * because templates are a distinct domain from workflows: the registry
 * is read-only, the IDs/statuses differ, and the lifecycles don't overlap.
 */

import * as fs from 'fs';
import * as path from 'path';

import yaml from 'yaml';

import type { Graph } from '@pkg/agent/nodes/Graph';
import { workflowTerminalResult } from '@pkg/agent/services/WorkflowTerminalResult';
import { getDatabaseReadGuard } from '@pkg/main/DatabaseReadGuard';
import { getIpcMainProxy } from '@pkg/main/ipcMain';
import type { WorkflowDefinition } from '@pkg/pages/editor/workflow/types';
import Logging from '@pkg/utils/logging';

const console = Logging.background;
const ipcMainProxy = getIpcMainProxy(console);

/**
 * Dynamic import of WorkflowModel — keeps the Postgres layer out of the
 * main-process startup bundle, matching the pattern in sullaWorkflowEvents.
 */
async function importWorkflowModel() {
  const mod = await import('@pkg/agent/database/models/WorkflowModel');

  return mod.WorkflowModel;
}

// ─── Manifest parsing ─────────────────────────────────────────────
// The shape we project out to the renderer. Loose typing on the
// manifest side since routine.yaml can carry extra fields (author,
// license, trust, etc.) that the UI doesn't need right now.

interface TemplateManifest {
  id?:          string;
  name?:        string;
  description?: string;
  slug?:        string;
  version?:     string;
  section?:     string;
  category?:    string;
  tags?:        string[];
  spec?: {
    runtime?:     string;
    inputs?:      Record<string, unknown>;
    outputs?:     Record<string, unknown>;
    permissions?: Record<string, unknown>;
  };
}

export interface TemplateSummaryRow {
  slug:         string;
  id:           string;
  name:         string;
  description:  string;
  version:      string;
  nodeCount:    number;
  edgeCount:    number;
  /** Subtypes of every node whose `data.category === 'trigger'`. */
  triggerTypes: string[];
  updatedAt:    string;

  // ─── AGENT.md metadata (all optional — present only when the template
  // ships an AGENT.md with parseable YAML frontmatter) ────────────────
  hasAgentMd?:           boolean;
  /** One-line pitch from AGENT.md frontmatter `summary`. Falls back to `description`. */
  summary?:              string;
  /** Integration slugs the routine needs available. */
  requiredIntegrations?: string[];
  /** Function slugs that must exist at ~/sulla/functions/<slug>/. */
  requiredFunctions?:    string[];
}

/**
 * AGENT.md is a markdown file with optional YAML frontmatter between
 * `---` fences. We only care about the frontmatter — the body is
 * orchestrator-facing prose, not summary material.
 */
interface AgentFrontmatter {
  name?:                    string;
  summary?:                 string;
  triggers?:                string[];
  required_integrations?:   string[];
  required_vault_accounts?: string[];
  required_functions?:      string[];
  entry_node?:              string;
}

function readAgentMd(templateDir: string): AgentFrontmatter | null {
  const agentPath = path.join(templateDir, 'AGENT.md');
  if (!fs.existsSync(agentPath)) return null;

  try {
    const raw = fs.readFileSync(agentPath, 'utf-8');
    // Frontmatter must start at byte 0 (leading --- newline) to count.
    // Anything else and we treat the file as body-only markdown.
    const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw);
    if (!match) return {}; // file exists but no frontmatter — still "has AGENT.md"

    const parsed = yaml.parse(match[1]);

    return (parsed && typeof parsed === 'object') ? parsed as AgentFrontmatter : {};
  } catch (err) {
    console.warn(`[Sulla] Failed to parse AGENT.md at ${ agentPath }:`, err);

    return null;
  }
}

function readManifest(manifestPath: string): TemplateManifest | null {
  try {
    const raw = fs.readFileSync(manifestPath, 'utf-8');

    return yaml.parse(raw) as TemplateManifest;
  } catch (err) {
    console.warn(`[Sulla] Failed to parse template manifest ${ manifestPath }:`, err);

    return null;
  }
}

// ─── DAG-shape parsing (routine.yaml as a graph doc) ────────────────
// routine.yaml is overloaded — it's both an asset manifest AND a DAG
// document (nodes/edges/viewport). The scanner reads it as a DAG to
// project nodeCount/edgeCount/triggerTypes into the template summary;
// the instantiate handler reads it as a manifest via readManifest().

interface RoutineNodeLike {
  id?:       string;
  type?:     string;
  position?: { x: number; y: number };
  data?: {
    subtype?:    string;
    category?:   string;
    label?:      string;
    [k: string]: unknown;
  };
}

interface RoutineEdgeLike {
  id?:         string;
  source?:     string;
  target?:     string;
  [k: string]: unknown;
}

interface RoutineDocument {
  id?:          string;
  name?:        string;
  description?: string;
  version?:     string | number;
  createdAt?:   string;
  updatedAt?:   string;
  enabled?:     boolean;
  nodes?:       RoutineNodeLike[];
  edges?:       RoutineEdgeLike[];
  viewport?:    { x: number; y: number; zoom: number };
  [k: string]:  unknown;
}

function readRoutineDoc(docPath: string): RoutineDocument | null {
  try {
    const raw = fs.readFileSync(docPath, 'utf-8');

    return yaml.parse(raw) as RoutineDocument;
  } catch (err) {
    console.warn(`[Sulla] Failed to parse routine document ${ docPath }:`, err);

    return null;
  }
}

function extractTriggerTypes(doc: RoutineDocument): string[] {
  const seen = new Set<string>();
  const nodes = Array.isArray(doc.nodes) ? doc.nodes : [];
  for (const node of nodes) {
    if (node?.data?.category === 'trigger' && typeof node.data.subtype === 'string') {
      seen.add(node.data.subtype);
    }
  }

  return Array.from(seen);
}

/** Render the permissions map into a compact single-line hint. */
function summarizePermissions(spec?: TemplateManifest['spec']): string {
  const perms = spec?.permissions ?? {};
  const parts: string[] = [];
  const network = (perms).network;
  if (Array.isArray(network) && network.length > 0) {
    const first = String(network[0]);
    parts.push(`network: ${ first === '*' ? '*' : first }`);
  }
  const env = (perms).env;
  if (Array.isArray(env) && env.length > 0) parts.push(`env: ${ env.length }`);
  const secrets = (perms).secrets;
  if (Array.isArray(secrets) && secrets.length > 0) parts.push(`secrets: ${ secrets.length }`);
  if (parts.length === 0) return 'none';

  return parts.join(' · ');
}

function toSummary(slug: string, doc: RoutineDocument, templateDir: string): TemplateSummaryRow {
  const agent = readAgentMd(templateDir);

  // AGENT.md wins on display name / summary when present — it's the
  // orchestrator-curated copy, whereas `doc.name` / `doc.description`
  // come from whatever the canvas dumped. Fall back cleanly.
  const name = (agent?.name?.trim()) || String(doc.name ?? slug);
  const description = String(doc.description ?? '').trim().replace(/\s+/g, ' ');
  const summary = (agent?.summary?.trim()) || description;

  // AGENT.md's `triggers:` is a hint list, not a source of truth. The
  // real triggers are the nodes in the DAG. We still extract
  // extractTriggerTypes() below for the card's quick-glance badge row.
  const triggerTypes = extractTriggerTypes(doc);

  const row: TemplateSummaryRow = {
    slug,
    id:           String(doc.id ?? slug),
    name,
    description,
    version:      doc.version != null ? String(doc.version) : '1',
    nodeCount:    Array.isArray(doc.nodes) ? doc.nodes.length : 0,
    edgeCount:    Array.isArray(doc.edges) ? doc.edges.length : 0,
    triggerTypes,
    updatedAt:    String(doc.updatedAt ?? ''),
  };

  if (agent !== null) {
    row.hasAgentMd = true;
    if (summary && summary !== description) row.summary = summary;
    if (Array.isArray(agent.required_integrations) && agent.required_integrations.length > 0) {
      row.requiredIntegrations = agent.required_integrations.map(String);
    }
    if (Array.isArray(agent.required_functions) && agent.required_functions.length > 0) {
      row.requiredFunctions = agent.required_functions.map(String);
    }
  }

  return row;
}

// ─── Workflow instantiation ───────────────────────────────────────
// A template's routine.yaml is itself a full DAG (nodes/edges/viewport).
// Instantiating = cloning that DAG into a fresh workflow row the user
// can edit. We re-ID every node and rewrite every edge's source/target
// to the new ids so two instantiations of the same template never
// collide, while preserving positions, data, and viewport verbatim.
//
// A template with zero nodes is a hard error — we throw instead of
// silently scaffolding a stub. The user installed a specific template
// and expects its graph, not a surprise two-node placeholder.

interface WrapOptions {
  slug:     string;
  manifest: TemplateManifest;
  doc:      RoutineDocument;
}

function newId(prefix: string): string {
  return `${ prefix }-${ Date.now().toString(36) }-${ Math.random().toString(36).slice(2, 8) }`;
}

function buildWorkflowFromTemplate({ slug, manifest, doc }: WrapOptions): Record<string, unknown> {
  const workflowId = newId(`workflow-${ slug }`);
  const now = new Date().toISOString();
  const name = manifest.name ?? doc.name ?? slug;
  const description = manifest.description ?? doc.description ?? `Workflow based on the ${ slug } template.`;
  const viewport = doc.viewport ?? { x: 0, y: 0, zoom: 1 };

  const srcNodes = Array.isArray(doc.nodes) ? doc.nodes : [];
  const srcEdges = Array.isArray(doc.edges) ? doc.edges : [];

  if (srcNodes.length === 0) {
    throw new Error(
      `Template "${ slug }" has no nodes in routine.yaml — refusing to instantiate an empty graph.`,
    );
  }

  // Re-ID every node, keep a remap so edges point at the new ids.
  const idMap = new Map<string, string>();
  const nodes = srcNodes.map((n) => {
    const oldId = typeof n.id === 'string' && n.id ? n.id : newId('node');
    const freshId = newId('node');
    idMap.set(oldId, freshId);

    return {
      ...n,
      id: freshId,
      // Spread preserves type/position/data/style/measured/etc. — anything
      // the template author included on the node carries through.
    };
  });

  const edges = srcEdges
    .map((e) => {
      const src = typeof e.source === 'string' ? idMap.get(e.source) : undefined;
      const tgt = typeof e.target === 'string' ? idMap.get(e.target) : undefined;
      // Drop dangling edges (source or target missing from the remap) —
      // better than a React Flow render crash on unknown node ids.
      if (!src || !tgt) return null;

      return { ...e, id: newId('edge'), source: src, target: tgt };
    })
    .filter((e): e is NonNullable<typeof e> => e !== null);

  return {
    id:          workflowId,
    name:        `${ name } · new routine`,
    ...(doc.preflight !== undefined ? { preflight: doc.preflight } : {}),
    ...(doc.maxConcurrentRuns !== undefined ? { maxConcurrentRuns: doc.maxConcurrentRuns } : {}),
    ...(doc.concurrencyPolicy !== undefined ? { concurrencyPolicy: doc.concurrencyPolicy } : {}),
    ...(doc.auto_restart !== undefined ? { auto_restart: doc.auto_restart } : {}),
    description,
    version:     '0.1.0',
    enabled:     true,
    createdAt:   now,
    updatedAt:   now,
    _status:     'draft',
    nodes,
    edges,
    viewport,
  };
}

// ─── Handler registration ─────────────────────────────────────────

export function initSullaRoutineTemplateEvents(): void {
  ipcMainProxy.handle('routines-template-list', async() => {
    const WorkflowModel = await importWorkflowModel();
    const rows = await getDatabaseReadGuard().run('routines-template-list', () => WorkflowModel.listAll(), []);

    return rows.map(row => ({
      slug:         row.id,
      id:           row.id,
      name:         row.name,
      description:  row.description ?? '',
      version:      '1',
      nodeCount:    row.nodeCount,
      edgeCount:    0,
      triggerTypes: [],
      updatedAt:    row.updatedAt,
    })).sort((a, b) => a.name.localeCompare(b.name));
  });

  ipcMainProxy.handle('routines-create-blank', async() => {
    // Scaffold an empty workflow and land it in the workflows table as
    // a draft. Gives the user an id to navigate to on the canvas where
    // the first real save will dual-write YAML alongside the DB row.
    const id = newId('workflow-blank');
    const now = new Date().toISOString();
    const workflow: Record<string, unknown> = {
      id,
      name:        'Untitled Workflow',
      description: '',
      version:     '0.1.0',
      enabled:     true,
      createdAt:   now,
      updatedAt:   now,
      _status:     'draft',
      nodes:       [],
      edges:       [],
      viewport:    { x: 0, y: 0, zoom: 1 },
    };

    const WorkflowModel = await importWorkflowModel();

    await WorkflowModel.upsertFromDefinition(workflow, {
      status:       'draft',
      changeReason: 'created blank routine',
    });

    console.log(`[Sulla] Created blank routine "${ id }"`);

    return { id, name: workflow.name as string };
  });

  ipcMainProxy.handle('routines-template-instantiate', async(_event: unknown, slug: string) => {
    if (!slug || typeof slug !== 'string') {
      throw new Error('routines-template-instantiate: slug is required');
    }

    const WorkflowModel = await importWorkflowModel();
    const source = await WorkflowModel.findById(slug);
    if (!source) throw new Error(`Template not found in Postgres: ${ slug }`);
    const doc = source.attributes.definition as RoutineDocument;
    const manifest = doc as TemplateManifest;

    const workflow = buildWorkflowFromTemplate({ slug, manifest, doc });

    // DB-first write. The runtime still scans disk for execution, so a
    // YAML materialization will happen when the user hits save in the
    // editor (Phase 4 — workflow-save handler dual-writes disk + DB).
    await WorkflowModel.upsertFromDefinition(workflow, {
      status:             'draft',
      changeReason:       `instantiated from template:${ slug }`,
      sourceTemplateSlug: slug,
    });

    console.log(`[Sulla] Instantiated template "${ slug }" as workflow "${ workflow.id }"`);

    return { id: workflow.id as string, name: workflow.name as string };
  });

  ipcMainProxy.handle('routines-execute', async(_event: unknown, workflowId: string, triggerPayload?: string, options?: RoutineExecutionOptions) => {
    return await executeRoutine(workflowId, triggerPayload, options);
  });

  ipcMainProxy.handle('routines-abort', async(_event: unknown, executionId: string) => {
    if (!executionId) return { aborted: false, reason: 'missing-execution-id' };

    // Always flip the DB row first, regardless of whether we find the cached
    // graph state below. Otherwise a cache miss leaves workflow_executions at
    // status='running' forever and the concurrent-run guard blocks every
    // subsequent Play click. markFailed is a no-op for rows already terminal.
    try {
      const { WorkflowExecutionModel } = await import('@pkg/agent/database/models/WorkflowExecutionModel');
      await WorkflowExecutionModel.markFailed(executionId, 'user_aborted');
    } catch (err) {
      console.warn(`[routines-abort] markFailed threw for executionId=${ executionId }:`, err);
    }

    try {
      const { GraphRegistry } = await import('@pkg/agent/services/GraphRegistry');
      const { abortPlaybook } = await import('@pkg/agent/workflow/WorkflowPlaybook');
      const { getWebSocketClientService } = await import('@pkg/agent/services/WebSocketClientService');

      const cached = GraphRegistry.get(executionId) as { state?: Record<string, any> } | null;
      const state = cached?.state;

      if (!state) {
        console.warn(`[routines-abort] no cached state for executionId=${ executionId }`);

        return { aborted: true, reason: 'db-only' };
      }

      const meta = (state.metadata ??= {});
      if (meta.activeWorkflow) {
        meta.activeWorkflow = abortPlaybook(meta.activeWorkflow);
      }

      // Signal the AbortService so any in-flight LLM fetch, tool call,
      // or sub-agent graph unwinds immediately. Flipping playbook.status
      // alone only stops the walker at the NEXT processNextStep boundary —
      // which can be many seconds later if a long LLM response is streaming.
      const abortService = meta.options?.abort;
      if (abortService && typeof abortService.abort === 'function' && !abortService.aborted) {
        try {
          abortService.abort();
        } catch (err) {
          console.warn('[routines-abort] abortService.abort() threw:', err);
        }
      }

      // Fan-out abort to every sub-agent PlaybookController spawned off
      // this routine. Each sub-agent runs on its own graph state (own
      // AbortService), so parent abort doesn't reach them automatically.
      // PlaybookController.executeSubAgent registers every threadId on
      // meta.activeSubAgentThreadIds and removes it on return; snapshot
      // the list so the array mutating under us (finishing sub-agents)
      // doesn't trip the iteration.
      const subThreadIds: string[] = Array.isArray(meta.activeSubAgentThreadIds)
        ? [...meta.activeSubAgentThreadIds]
        : [];
      for (const subThreadId of subThreadIds) {
        try {
          const subCached = GraphRegistry.get(subThreadId) as { state?: Record<string, any> } | null;
          const subAbort = subCached?.state?.metadata?.options?.abort;
          if (subAbort && typeof subAbort.abort === 'function' && !subAbort.aborted) {
            subAbort.abort();
          }
        } catch (err) {
          console.warn(`[routines-abort] sub-agent abort failed for threadId=${ subThreadId }:`, err);
        }
      }
      if (subThreadIds.length > 0) {
        console.log(`[routines-abort] fanned-out abort to ${ subThreadIds.length } sub-agent(s)`);
      }

      const channel = meta.wsChannel || 'sulla-desktop';

      try {
        getWebSocketClientService().send(channel, {
          type:      'workflow_execution_event',
          data:      {
            type:      'workflow_aborted',
            thread_id: executionId,
            timestamp: new Date().toISOString(),
            reason:    'user_requested',
          },
          timestamp: Date.now(),
        });
      } catch { /* WS best-effort */ }

      console.log(`[routines-abort] ← ok executionId=${ executionId }`);

      return { aborted: true };
    } catch (err) {
      console.error(`[routines-abort] ✗ executionId=${ executionId }`, err);

      return { aborted: false, reason: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMainProxy.handle('routines-list-runs', async(_event: unknown, workflowId: string, limit?: number) => {
    if (!workflowId) return [];
    try {
      const { postgresClient } = await import('@pkg/agent/database/PostgresClient');
      const rows = await getDatabaseReadGuard().run('routines-list-runs', () => postgresClient.queryAll(
        `WITH latest AS (
           SELECT DISTINCT ON (execution_id)
             execution_id,
             workflow_id,
             workflow_name,
             node_id,
             node_label,
             sequence,
             created_at
           FROM workflow_checkpoints
           WHERE workflow_id = $1
           ORDER BY execution_id, sequence DESC
         ),
         counts AS (
           SELECT execution_id, COUNT(*)::int AS checkpoint_count, MIN(created_at) AS started_at
           FROM workflow_checkpoints
           WHERE workflow_id = $1
           GROUP BY execution_id
         )
         SELECT l.*, c.checkpoint_count, c.started_at
         FROM latest l
         JOIN counts c USING (execution_id)
         ORDER BY l.created_at DESC
         LIMIT $2`,
        [workflowId, typeof limit === 'number' && limit > 0 ? limit : 25],
      ), []);

      return rows.map((row: any) => ({
        executionId:     row.execution_id,
        workflowId:      row.workflow_id,
        workflowName:    row.workflow_name,
        lastNodeId:      row.node_id,
        lastNodeLabel:   row.node_label,
        checkpointCount: Number(row.checkpoint_count ?? 0),
        startedAt:       row.started_at instanceof Date ? row.started_at.toISOString() : row.started_at,
        endedAt:         row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
      }));
    } catch (err) {
      console.error('[routines-list-runs] failed:', err);

      return [];
    }
  });

  ipcMainProxy.handle('routines-load-run', async(_event: unknown, executionId: string) => {
    if (!executionId) return null;
    try {
      const { WorkflowCheckpointModel } = await import('@pkg/agent/database/models/WorkflowCheckpointModel');
      const checkpoints = await WorkflowCheckpointModel.findByExecution(executionId);
      if (checkpoints.length === 0) return null;

      const nodeOutputs: Record<string, { nodeId: string; label: string; output: unknown; completedAt: string }> = {};
      for (const cp of checkpoints) {
        const a = cp.attributes as any;
        nodeOutputs[a.node_id] = {
          nodeId:      a.node_id,
          label:       a.node_label,
          output:      a.node_output,
          completedAt: a.created_at instanceof Date ? a.created_at.toISOString() : a.created_at,
        };
      }

      const first = checkpoints[0].attributes as any;
      const last = checkpoints[checkpoints.length - 1].attributes as any;

      return {
        executionId,
        workflowId:      first.workflow_id,
        workflowName:    first.workflow_name,
        startedAt:       first.created_at instanceof Date ? first.created_at.toISOString() : first.created_at,
        endedAt:         last.created_at instanceof Date ? last.created_at.toISOString() : last.created_at,
        checkpointCount: checkpoints.length,
        nodeOutputs,
        checkpoints:     checkpoints.map((cp) => {
          const a = cp.attributes as any;

          return {
            sequence:    a.sequence,
            nodeId:      a.node_id,
            nodeLabel:   a.node_label,
            nodeSubtype: a.node_subtype,
            nodeOutput:  a.node_output,
            createdAt:   a.created_at instanceof Date ? a.created_at.toISOString() : a.created_at,
          };
        }),
      };
    } catch (err) {
      console.error('[routines-load-run] failed:', err);

      return null;
    }
  });

  console.log('[Sulla] Routine template IPC handlers initialized');
}

export interface RoutineExecutionResult {
  /** Graph/thread execution id used by GraphRegistry. */
  executionId:          string;
  /** Durable playbook execution id used by checkpoints and workflow_executions. */
  playbookExecutionId?: string;
  skipped?:             'preflight_empty' | 'already_active' | 'duplicate_schedule_slot';
  workflowId:           string;
}

/**
 * Partial-run and resume controls for `executeRoutine`. Mutually exclusive
 * with each other — if both are set, `resumeExecutionId` wins.
 */
export interface RoutineExecutionOptions {
  /** Start the walker at this node, skipping everything upstream. */
  startNodeId?:        string;
  /** Resume a specific prior execution from its stored checkpoints. */
  resumeExecutionId?:  string;
  /**
   * Bypass the concurrent-run guard (UI "Start Fresh" choice). When true
   * and an orphaned running/suspended row exists in workflow_executions,
   * activation marks it failed and starts a new run anyway.
   */
  force?:              boolean;
  /** Trusted immutable workflow definition captured by a durable dispatcher. */
  definitionSnapshot?: WorkflowDefinition;
  /** Durable lane-entry scope. Absent for ordinary user/scheduled runs. */
  executionScope?:     { taskId: string; generation: number };
  /** Deterministic playbook execution id for idempotent dispatch. */
  executionId?:        string;
  /** Trusted internal scheduled-slot key; it is never accepted through the manager HTTP request body. */
  triggerKey?:         string;
  /** Optional lifecycle callback for trusted in-process dispatchers. */
  onStarted?:          (executionId: string) => void | Promise<void>;
  onSettled?:          (result: { executionId: string; status: 'completed' | 'failed'; error?: string; outcome?: unknown }) => void | Promise<void>;
  /** Internal only: concurrency is guarded by a task-scoped durable ledger. */
  allowConcurrent?:    boolean;
  /** Queue behind protected-routine capacity instead of failing on backpressure. */
  waitForCapacity?:    boolean;
  /** Protected automation class used by the global mechanical-work limiter. */
  routineKind?:        'planning' | 'execution' | 'review' | 'repair' | 'dreaming' | 'other';
}

export async function executeRoutine(
  workflowId: string,
  triggerPayload?: string,
  options?: RoutineExecutionOptions,
): Promise<RoutineExecutionResult> {
  // Ordinary Desktop runs are owned by the container manager when healthy.
  // A trusted scheduled fallback with a trigger key stays on the local path so
  // it can atomically claim the shared database slot instead of sending a
  // caller-controlled slot key through the manager's public run API.
  if (!options?.definitionSnapshot && !options?.executionScope && !options?.onSettled) {
    try {
      const { getWorkflowManagerClient } = await import('@pkg/agent/services/WorkflowManagerClient');
      const manager = getWorkflowManagerClient();
      const managerHealthy = await manager.isHealthy(true);
      if (managerHealthy && !options?.triggerKey) {
        const launched: any = options?.resumeExecutionId
          ? await manager.request('POST', `/v1/runs/${ encodeURIComponent(options.resumeExecutionId) }/resume`, {})
          : await manager.startRun({ workflowId, message: triggerPayload ?? '' });
        await options?.onStarted?.(launched.executionId);
        return {
          workflowId,
          executionId: launched.executionId,
          ...(launched.deduplicated ? { skipped: 'duplicate_schedule_slot' as const } : {}),
        };
      }
      if (!managerHealthy) manager.logFallback('Run button execution');
    } catch (error) {
      throw new Error(`Workflow manager refused run execution: ${ error instanceof Error ? error.message : String(error) }`);
    }
  }

  let started = false;
  try {
    return await executeRoutineInternal(workflowId, triggerPayload, options, () => { started = true });
  } catch (error) {
    // Before graph.execute there can be no child writer. Afterwards the
    // internal settlement path drains children before notifying the owner.
    if (!started && options?.executionId) {
      const { WorkflowExecutionModel } = await import('@pkg/agent/database/models/WorkflowExecutionModel');
      try {
        await WorkflowExecutionModel.markFailed(options.executionId, String(error));
      } finally {
        await options.onSettled?.({
          executionId: options.executionId,
          status:      'failed',
          error:       error instanceof Error ? error.message : String(error),
        });
      }
    }
    throw error;
  }
}

async function executeRoutineInternal(
  workflowId: string, triggerPayload: string | undefined,
  options: RoutineExecutionOptions | undefined, onGraphStarted: () => void,
): Promise<RoutineExecutionResult> {
  if (!workflowId) {
    throw new Error('executeRoutine: workflowId is required');
  }

  const { RoutineConcurrencyPolicy } = await import('@pkg/agent/services/RoutineConcurrencyPolicy');
  const { WorkflowModel } = await import('@pkg/agent/database/models/WorkflowModel');
  const workflow = await WorkflowModel.findById(workflowId);
  const protectedKind = options?.routineKind ??
    (workflow?.attributes.system
      ? (workflowId === 'core-routine-dreamer' ? 'dreaming' : 'other')
      : null);
  let routineSlotId: string | null = null;
  const graphExecutionId = options?.executionId ?? `routine-exec-${ Date.now().toString(36) }-${ Math.random().toString(36).slice(2, 8) }`;
  const WS_CHANNEL = 'sulla-desktop';
  let graphStarted = false;
  try {
    // Pass through the user payload as-is. When empty, the playbook's
    // createPlaybookState will substitute the routine framing into the
    // trigger node's output. Do NOT synthesize a "Run routine X" string —
    // LLMs misread that as an imperative and trigger recursive workflow calls.
    const message = (triggerPayload ?? '').trim();

    if (protectedKind) {
      await RoutineConcurrencyPolicy.reclaimStale();
      const limit = await RoutineConcurrencyPolicy.resolveLimit(protectedKind);
      const slotContext = {
        owner:  options?.executionId ?? workflowId,
        taskId: options?.executionScope?.taskId,
      };
      routineSlotId = options?.waitForCapacity
        ? await RoutineConcurrencyPolicy.acquireWhenAvailable(protectedKind, limit, slotContext)
        : await RoutineConcurrencyPolicy.acquire(protectedKind, limit, slotContext);
      if (!routineSlotId) {
        throw new Error(`Workflow concurrency limit reached for ${ protectedKind } work.`);
      }
    }

    // Activate on plain data first: singleton and deterministic preflight can
    // decline without constructing an agent, recalling memory, or calling a model.
    const { activateWorkflowOnState } = await import('@pkg/agent/tools/workflow/execute_workflow');
    const admissionState = { metadata: { scopedWorkflowId: workflowId }, messages: [] };

    let activation;
    try {
      activation = await activateWorkflowOnState(admissionState as any, {
        workflowId,
        message,
        startNodeId:        options?.startNodeId,
        resumeExecutionId:  options?.resumeExecutionId,
        force:              options?.force,
        definitionSnapshot: options?.definitionSnapshot,
        executionScope:     options?.executionScope,
        executionId:        options?.executionId,
        triggerKey:         options?.triggerKey,
        allowConcurrent:    options?.allowConcurrent,
      });
    } catch (error) {
      if (routineSlotId) { await RoutineConcurrencyPolicy.release(routineSlotId); routineSlotId = null }
      throw error;
    }

    if (!activation.ok) {
      if (routineSlotId) { await RoutineConcurrencyPolicy.release(routineSlotId); routineSlotId = null }
      if (activation.skipped) return { workflowId, executionId: '', skipped: activation.skipped };
      throw new Error(activation.responseString);
    }

    let graphResult;
    try {
      const { GraphRegistry } = await import('@pkg/agent/services/GraphRegistry');
      graphResult = await GraphRegistry.getOrCreateAgentGraph(WS_CHANNEL, graphExecutionId);
    } catch (error) {
      if (routineSlotId) { await RoutineConcurrencyPolicy.release(routineSlotId); routineSlotId = null }
      // The outer pre-start handler retires the prebound execution and owner.
      throw error;
    }
    const graph: Pick<Graph<any>, 'execute' | 'hasUnconfirmedWorkflowWorkers'> = graphResult.graph;
    const state = (graphResult as { state: Record<string, any> }).state;
    state.metadata = { ...state.metadata, ...admissionState.metadata };
    const { configureRoutineBrowser } = await import('@pkg/agent/workflow/routineBrowser');
    // Use the admitted immutable definition (including resume/snapshot), not a
    // second mutable workflow lookup or caller-supplied trigger instructions.
    try {
      await configureRoutineBrowser(state as any, state.metadata.activeWorkflow.definition);
    } catch (error) {
      const { WorkflowExecutionModel } = await import('@pkg/agent/database/models/WorkflowExecutionModel');
      await WorkflowExecutionModel.markFailed(state.metadata.activeWorkflow.executionId, String(error));
      if (routineSlotId) { await RoutineConcurrencyPolicy.release(routineSlotId); routineSlotId = null }
      throw error;
    }

    const executionId = state.metadata.activeWorkflow?.executionId;
    if (!executionId) throw new Error('Workflow activation did not produce an execution id.');

    await options?.onStarted?.(executionId);

    const slotHeartbeat = routineSlotId
      ? setInterval(() => {
        if (routineSlotId) RoutineConcurrencyPolicy.heartbeat(routineSlotId).catch(() => undefined);
      }, 30_000)
      : null;
    const releaseRoutineSlot = async() => {
      if (slotHeartbeat) clearInterval(slotHeartbeat);
      if (routineSlotId) {
        const id = routineSlotId;
        routineSlotId = null;
        await RoutineConcurrencyPolicy.release(id);
      }
    };

    let settled = false;
    const settle = async(result: { executionId: string; status: 'completed' | 'failed'; error?: string; outcome?: unknown }) => {
      if (settled || result.executionId !== executionId) return;
      // A rejected/yielded parent turn can still own asynchronous child writers.
      // Do not release the lane reservation or routine slot from the catch path.
      while (graph.hasUnconfirmedWorkflowWorkers()) {
        await new Promise(resolve => setTimeout(resolve, 1500));
      }
      if (settled) return;
      settled = true;
      try {
        await options?.onSettled?.(result);
      } finally {
        delete state.metadata.onRoutineTerminal;
        await releaseRoutineSlot();
      }
    };
    // A graph yield is not workflow completion. The controller also calls this
    // after an asynchronous continuation reaches its durable terminal state.
    state.metadata.onRoutineTerminal = async() => {
      const result = workflowTerminalResult(state.metadata, executionId);
      if (result) await settle(result);
    };
    graphStarted = true;
    onGraphStarted();
    Promise.resolve().then(() => graph.execute(state)).then(async() => {
      await state.metadata.onRoutineTerminal?.();
    }).catch(async(err) => {
      console.error(`[Sulla] routine execution ${ executionId } failed:`, err);
      await settle({ executionId, status: 'failed', error: err instanceof Error ? err.message : String(err) });
    });

    console.log(`[Sulla] Executing routine "${ workflowId }" as ${ executionId } on channel ${ WS_CHANNEL }`);

    let playbookExecutionId: string | undefined;
    try {
      const parsed = JSON.parse(activation.responseString);
      if (typeof parsed?.executionId === 'string') playbookExecutionId = parsed.executionId;
    } catch { /* activation errors were handled above; response parsing is best-effort */ }

    return { executionId, playbookExecutionId, workflowId };
  } catch (error) {
    if (!graphStarted && routineSlotId) await RoutineConcurrencyPolicy.release(routineSlotId);
    throw error;
  }
}
