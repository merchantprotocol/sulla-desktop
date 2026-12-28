// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'fs';
import path from 'path';

import yaml from 'yaml';

import { CanonicalToolTargetResolver } from '../../../../../packages/runtime-protocol/src/CanonicalToolTargetResolver.js';
import { BaseTool, ToolResponse } from '../base';

import type { WorkflowNodeCategory, WorkflowNodeSubtype } from '@pkg/pages/editor/workflow/types';

// ── Valid subtypes and their required categories ──
// Keyed exhaustively on WorkflowNodeSubtype so a subtype added to (or
// removed from) the editor type union is a compile error here until the
// validator learns about it — the drift that caused #493.

const SUBTYPE_CATEGORY_MAP: Record<WorkflowNodeSubtype, WorkflowNodeCategory> = {
  manual:                'trigger',
  schedule:              'trigger',
  calendar:              'trigger',
  'chat-app':            'trigger',
  heartbeat:             'trigger',
  'sulla-desktop':       'trigger',
  workbench:             'trigger',
  'chat-completions':    'trigger',
  agent:                 'agent',
  'tool-call':           'agent',
  'integration-call':    'agent',
  'orchestrator-prompt': 'agent',
  function:              'agent',
  router:                'routing',
  condition:             'routing',
  wait:                  'flow-control',
  loop:                  'flow-control',
  parallel:              'flow-control',
  merge:                 'flow-control',
  'sub-workflow':        'flow-control',
  'user-input':          'io',
  response:              'io',
  transfer:              'io',
  'desktop-notification': 'io',
};

// ── Required config fields per subtype ──

const REQUIRED_CONFIG_FIELDS: Record<WorkflowNodeSubtype, string[]> = {
  manual:                ['triggerType', 'triggerDescription'],
  schedule:              ['triggerType', 'triggerDescription'],
  calendar:              ['triggerType', 'triggerDescription'],
  'chat-app':            ['triggerType', 'triggerDescription'],
  heartbeat:             ['triggerType', 'triggerDescription'],
  'sulla-desktop':       ['triggerType', 'triggerDescription'],
  workbench:             ['triggerType', 'triggerDescription'],
  'chat-completions':    ['triggerType', 'triggerDescription'],
  agent:                 ['agentId', 'agentName', 'additionalPrompt', 'orchestratorInstructions', 'successCriteria', 'completionContract'],
  'tool-call':           ['toolName', 'defaults'],
  'integration-call':    ['integrationSlug', 'endpointName', 'accountId', 'defaults', 'preCallDescription'],
  'orchestrator-prompt': ['prompt'],
  function:              ['functionRef'],
  router:                ['classificationPrompt', 'routes'],
  condition:             ['rules', 'combinator'],
  wait:                  ['delayAmount', 'delayUnit'],
  loop:                  ['maxIterations', 'condition', 'conditionMode'],
  parallel:              [],
  merge:                 ['strategy'],
  'sub-workflow':        ['workflowId', 'awaitResponse'],
  'user-input':          ['promptText'],
  response:              ['responseTemplate'],
  transfer:              ['targetWorkflowId'],
  'desktop-notification': ['toolName', 'defaults'],
};

// ── Optional config fields per subtype (allowed but not required) ──

const OPTIONAL_CONFIG_FIELDS: Partial<Record<WorkflowNodeSubtype, string[]>> = {
  agent:          ['inheritParentToolPolicy', 'maxAgents'],
  schedule:       ['frequency', 'intervalMinutes', 'hour', 'minute', 'dayOfWeek', 'dayOfMonth', 'timezone'],
  function:       ['inputs', 'integrationAccounts', 'timeoutOverride', 'continueOnError'],
  'sub-workflow': ['agentId', 'orchestratorPrompt'],
  loop:           ['loopMode', 'orchestratorPrompt'],
  response:       ['respondWithAgent'],
  'tool-call':    ['continueOnError'],
};

// ── Config fields that must be booleans when present ──

const BOOLEAN_CONFIG_FIELDS: Partial<Record<WorkflowNodeSubtype, string[]>> = {
  function:    ['continueOnError'],
  response:    ['respondWithAgent'],
  'tool-call': ['continueOnError'],
};

// ── Subtypes whose config.toolName names a registered tool ──

const TOOL_REFERENCE_SUBTYPES: readonly WorkflowNodeSubtype[] = ['tool-call', 'desktop-notification'];

const VALID_TOP_LEVEL_KEYS = new Set([
  'id', 'name', 'description', 'version', 'enabled', 'maxConcurrentRuns', 'concurrencyPolicy', 'auto_restart', 'preflight', 'browser',
  'createdAt', 'updatedAt', 'laneContract', 'nodes', 'edges', 'viewport',
]);

const VALID_NODE_KEYS = new Set(['id', 'type', 'position', 'data']);

const VALID_EDGE_KEYS = new Set([
  'id', 'source', 'target', 'sourceHandle', 'targetHandle', 'label', 'animated',
]);

interface ValidationIssue {
  severity: 'error' | 'warning';
  path:     string;
  message:  string;
}

/**
 * Checks a node's config.toolName against the tool catalog. A name that does
 * not resolve is an error (the run would fail). A name that resolves but is not
 * the canonical `category/tool` (bare `notify_user`, alias `agents/spawn_agent`)
 * is a warning: it runs, but should be saved qualified.
 */
export class WorkflowToolReferenceValidator {
  constructor(private readonly resolver: CanonicalToolTargetResolver = new CanonicalToolTargetResolver()) {}

  validate(toolName: unknown, path: string): ValidationIssue[] {
    if (typeof toolName !== 'string' || !toolName.trim()) {
      return [{ severity: 'error', path, message: 'toolName must name a tool as "category/tool"' }];
    }
    const resolution = this.resolver.tryResolve(toolName);
    if (!resolution.ok) {
      const hint = resolution.error.suggestions.length ? ` Did you mean: ${ resolution.error.suggestions.join(', ') }?` : '';

      return [{ severity: 'error', path, message: `${ resolution.error.message }${ hint }` }];
    }
    if (resolution.canonical) return [];
    const shared = resolution.ambiguous.length
      ? ` The name is shared by ${ resolution.ambiguous.join(', ') }; qualify it to pick one.`
      : '';

    return [{
      severity: 'warning',
      path,
      message:  `Tool "${ toolName.trim() }" resolves to "${ resolution.target.scope }". Save the qualified name "${ resolution.target.scope }".${ shared }`,
    }];
  }
}

export function validateWorkflowDefinition(
  def: any,
  filePath?: string,
  toolReferences: WorkflowToolReferenceValidator = new WorkflowToolReferenceValidator(),
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];

  if (!def || typeof def !== 'object') {
    issues.push({ severity: 'error', path: '/', message: 'Workflow definition is not an object' });
    return issues;
  }

  if (def.maxConcurrentRuns !== undefined && (!Number.isSafeInteger(def.maxConcurrentRuns) || def.maxConcurrentRuns < 1)) {
    issues.push({ severity: 'error', path: '/maxConcurrentRuns', message: 'maxConcurrentRuns must be a positive integer.' });
  }
  if (def.concurrencyPolicy !== undefined && !['forbid', 'allow'].includes(def.concurrencyPolicy)) {
    issues.push({ severity: 'error', path: '/concurrencyPolicy', message: 'concurrencyPolicy must be forbid or allow.' });
  }
  if (def.preflight !== undefined) {
    const preflight = def.preflight;
    if (!preflight || typeof preflight !== 'object' || Array.isArray(preflight)
      || typeof preflight.functionRef !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(preflight.functionRef)
      || (preflight.inputs !== undefined && (!preflight.inputs || typeof preflight.inputs !== 'object' || Array.isArray(preflight.inputs)))) {
      issues.push({ severity: 'error', path: '/preflight', message: 'preflight requires a functionRef slug and optional object inputs.' });
    }
  }
  if (def.browser !== undefined && typeof def.browser !== 'boolean') {
    issues.push({ severity: 'error', path: '/browser', message: 'browser must be boolean.' });
  }
  if (def.auto_restart !== undefined && typeof def.auto_restart !== 'boolean') {
    issues.push({ severity: 'error', path: '/auto_restart', message: 'auto_restart must be boolean.' });
  }
  for (const node of Array.isArray(def.nodes) ? def.nodes : []) {
    const maxAgents = node?.data?.config?.maxAgents;
    if (maxAgents !== undefined && maxAgents !== 1) {
      issues.push({ severity: 'error', path: `/nodes/${ node.id }/data/config/maxAgents`, message: 'Only maxAgents: 1 is supported.' });
    }
  }

  // ── Top-level keys ──
  for (const key of Object.keys(def)) {
    if (!VALID_TOP_LEVEL_KEYS.has(key)) {
      issues.push({ severity: 'error', path: `/${ key }`, message: `Invalid top-level key "${ key }". Only allowed: ${ [...VALID_TOP_LEVEL_KEYS].join(', ') }` });
    }
  }

  if (!def.id || typeof def.id !== 'string') {
    issues.push({ severity: 'error', path: '/id', message: 'Missing or non-string "id" field' });
  }
  if (!def.name || typeof def.name !== 'string') {
    issues.push({ severity: 'error', path: '/name', message: 'Missing or non-string "name" field' });
  }
  if (!Array.isArray(def.nodes)) {
    issues.push({ severity: 'error', path: '/nodes', message: '"nodes" must be an array' });
    return issues;
  }
  if (!Array.isArray(def.edges)) {
    issues.push({ severity: 'error', path: '/edges', message: '"edges" must be an array' });
  }
  if (def.laneContract !== undefined) {
    if (!def.laneContract || typeof def.laneContract !== 'object' || Array.isArray(def.laneContract)) {
      issues.push({ severity: 'error', path: '/laneContract', message: '"laneContract" must be an object' });
    } else if (def.laneContract.input !== 'project.lane-entry.v1' || def.laneContract.output !== 'project.lane-outcome.v1') {
      issues.push({ severity: 'error', path: '/laneContract', message: 'Project lane workflows must use the v1 lane-entry and lane-outcome envelopes' });
    }
  }

  // ── Node validation ──
  const nodeIds = new Set<string>();
  let triggerCount = 0;

  for (let i = 0; i < def.nodes.length; i++) {
    const node = def.nodes[i];
    const np = `/nodes[${ i }]`;

    if (!node || typeof node !== 'object') {
      issues.push({ severity: 'error', path: np, message: 'Node is not an object' });
      continue;
    }

    // Extra keys
    for (const key of Object.keys(node)) {
      if (!VALID_NODE_KEYS.has(key)) {
        issues.push({ severity: 'error', path: `${ np }/${ key }`, message: `Invalid node key "${ key }". Only allowed: ${ [...VALID_NODE_KEYS].join(', ') }` });
      }
    }

    // id
    if (!node.id || typeof node.id !== 'string') {
      issues.push({ severity: 'error', path: `${ np }/id`, message: 'Missing or non-string node "id"' });
    } else {
      if (nodeIds.has(node.id)) {
        issues.push({ severity: 'error', path: `${ np }/id`, message: `Duplicate node id "${ node.id }"` });
      }
      nodeIds.add(node.id);
      if (!/^node-\d+$/.test(node.id)) {
        issues.push({ severity: 'warning', path: `${ np }/id`, message: `Node id "${ node.id }" does not follow "node-{timestamp}" pattern` });
      }
    }

    // type
    if (node.type !== 'workflow') {
      issues.push({ severity: 'error', path: `${ np }/type`, message: `Node type must be "workflow", got "${ node.type }"` });
    }

    // position
    if (!node.position || typeof node.position !== 'object' || typeof node.position.x !== 'number' || typeof node.position.y !== 'number') {
      issues.push({ severity: 'error', path: `${ np }/position`, message: 'Node must have "position" with numeric "x" and "y"' });
    }

    // data
    if (!node.data || typeof node.data !== 'object') {
      issues.push({ severity: 'error', path: `${ np }/data`, message: 'Node must have a "data" object' });
      continue;
    }

    const { category, label, config } = node.data;

    // subtype — unvalidated YAML input; the map lookup below IS the validation
    const subtype = node.data.subtype as WorkflowNodeSubtype;
    if (!subtype || !SUBTYPE_CATEGORY_MAP[subtype]) {
      issues.push({ severity: 'error', path: `${ np }/data/subtype`, message: `Invalid subtype "${ subtype }". Valid: ${ Object.keys(SUBTYPE_CATEGORY_MAP).join(', ') }` });
      continue;
    }

    // category match
    const expectedCategory = SUBTYPE_CATEGORY_MAP[subtype];
    if (category !== expectedCategory) {
      issues.push({ severity: 'error', path: `${ np }/data/category`, message: `Subtype "${ subtype }" requires category "${ expectedCategory }", got "${ category }"` });
    }

    if (expectedCategory === 'trigger') {
      triggerCount++;
    }

    // label
    if (!label || typeof label !== 'string') {
      issues.push({ severity: 'warning', path: `${ np }/data/label`, message: 'Missing or empty node label' });
    }

    // config
    if (!config || typeof config !== 'object') {
      issues.push({ severity: 'error', path: `${ np }/data/config`, message: 'Node must have a "config" object' });
      continue;
    }

    // Config field validation
    const requiredFields = REQUIRED_CONFIG_FIELDS[subtype] || [];
    const configKeys = Object.keys(config);

    for (const field of requiredFields) {
      if (!(field in config)) {
        issues.push({ severity: 'error', path: `${ np }/data/config/${ field }`, message: `Missing required config field "${ field }" for subtype "${ subtype }"` });
      }
    }

    // Extra config fields
    const optionalFields = OPTIONAL_CONFIG_FIELDS[subtype] || [];
    const allowedFields = [...requiredFields, ...optionalFields];
    for (const key of configKeys) {
      if (!allowedFields.includes(key)) {
        issues.push({ severity: 'error', path: `${ np }/data/config/${ key }`, message: `Unknown config field "${ key }" for subtype "${ subtype }". Allowed: ${ allowedFields.join(', ') || '(none)' }` });
      }
    }

    for (const field of BOOLEAN_CONFIG_FIELDS[subtype] || []) {
      if (config[field] !== undefined && typeof config[field] !== 'boolean') {
        issues.push({ severity: 'error', path: `${ np }/data/config/${ field }`, message: `Config field "${ field }" for subtype "${ subtype }" must be a boolean` });
      }
    }

    if (TOOL_REFERENCE_SUBTYPES.includes(subtype) && 'toolName' in config) {
      issues.push(...toolReferences.validate(config.toolName, `${ np }/data/config/toolName`));
    }

    // Agent-specific: check for common wrong field names
    if (subtype === 'agent') {
      const forbiddenAgentFields = ['systemPrompt', 'prompt', 'instructions', 'input', 'agentDescription', 'description', 'tools', 'async', 'output_var', 'depends_on', 'message'];
      for (const bad of forbiddenAgentFields) {
        if (bad in config) {
          issues.push({ severity: 'error', path: `${ np }/data/config/${ bad }`, message: `Forbidden agent config field "${ bad }". Agent nodes only accept: ${ requiredFields.join(', ') }` });
        }
      }
    }
  }

  if (triggerCount === 0) {
    issues.push({ severity: 'error', path: '/nodes', message: 'Workflow must have at least one trigger node' });
  }

  // ── Edge validation ──
  const edges = Array.isArray(def.edges) ? def.edges : [];

  for (let i = 0; i < edges.length; i++) {
    const edge = edges[i];
    const ep = `/edges[${ i }]`;

    if (!edge || typeof edge !== 'object') {
      issues.push({ severity: 'error', path: ep, message: 'Edge is not an object' });
      continue;
    }

    // Forbidden patterns
    if ('from' in edge || 'to' in edge) {
      issues.push({ severity: 'error', path: ep, message: 'Edges must use "source"/"target", NOT "from"/"to"' });
    }

    // Extra keys
    for (const key of Object.keys(edge)) {
      if (!VALID_EDGE_KEYS.has(key)) {
        issues.push({ severity: 'warning', path: `${ ep }/${ key }`, message: `Unexpected edge key "${ key }"` });
      }
    }

    if (!edge.id || typeof edge.id !== 'string') {
      issues.push({ severity: 'error', path: `${ ep }/id`, message: 'Missing or non-string edge "id"' });
    }
    if (!edge.source || typeof edge.source !== 'string') {
      issues.push({ severity: 'error', path: `${ ep }/source`, message: 'Missing or non-string edge "source"' });
    } else if (!nodeIds.has(edge.source)) {
      issues.push({ severity: 'error', path: `${ ep }/source`, message: `Edge source "${ edge.source }" does not match any node id` });
    }
    if (!edge.target || typeof edge.target !== 'string') {
      issues.push({ severity: 'error', path: `${ ep }/target`, message: 'Missing or non-string edge "target"' });
    } else if (!nodeIds.has(edge.target)) {
      issues.push({ severity: 'error', path: `${ ep }/target`, message: `Edge target "${ edge.target }" does not match any node id` });
    }
  }

  // ── Reachability check: every non-trigger node should be reachable ──
  const targetSet = new Set(edges.map((e: any) => e?.target).filter(Boolean));
  for (const node of def.nodes) {
    if (!node?.data || !node.id) continue;
    const cat = SUBTYPE_CATEGORY_MAP[node.data.subtype as WorkflowNodeSubtype];
    if (cat === 'trigger') continue;
    if (!targetSet.has(node.id)) {
      issues.push({ severity: 'warning', path: `/nodes[id=${ node.id }]`, message: `Node "${ node.data.label || node.id }" is not the target of any edge (unreachable)` });
    }
  }

  return issues;
}

export class ValidateSullaWorkflowWorker extends BaseTool {
  name = '';
  description = '';

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    try {
      const filePath = String(input.filePath || '').trim();
      const inlineYaml = String(input.yaml || '').trim();

      if (!filePath && !inlineYaml) {
        throw new Error('Provide either "filePath" (path to a workflow YAML file) or "yaml" (inline YAML string) to validate.');
      }

      let rawContent: string;
      let resolvedPath: string | undefined;

      if (filePath) {
        resolvedPath = filePath.startsWith('~')
          ? path.join(process.env.HOME || '', filePath.slice(1))
          : filePath;

        if (!fs.existsSync(resolvedPath)) {
          throw new Error(`File not found: ${ resolvedPath }`);
        }
        rawContent = fs.readFileSync(resolvedPath, 'utf-8');
      } else {
        rawContent = inlineYaml;
      }

      let parsed: any;
      try {
        parsed = yaml.parse(rawContent);
      } catch (parseErr) {
        return {
          successBoolean: false,
          responseString: JSON.stringify({
            valid:  false,
            source: resolvedPath || 'inline',
            error:  `YAML parse error: ${ (parseErr as Error).message }`,
            issues: [{ severity: 'error', path: '/', message: `YAML parse error: ${ (parseErr as Error).message }` }],
          }, null, 2),
        };
      }

      const issues = validateWorkflowDefinition(parsed, resolvedPath);
      const errors = issues.filter(i => i.severity === 'error');
      const warnings = issues.filter(i => i.severity === 'warning');

      const report = {
        valid:        errors.length === 0,
        source:       resolvedPath || 'inline',
        errorCount:   errors.length,
        warningCount: warnings.length,
        nodeCount:    Array.isArray(parsed?.nodes) ? parsed.nodes.length : 0,
        edgeCount:    Array.isArray(parsed?.edges) ? parsed.edges.length : 0,
        issues,
      };

      return {
        successBoolean: errors.length === 0,
        responseString: JSON.stringify(report, null, 2),
      };
    } catch (error) {
      return {
        successBoolean: false,
        responseString: `Error validating Sulla workflow: ${ (error as Error).message }`,
      };
    }
  }
}
