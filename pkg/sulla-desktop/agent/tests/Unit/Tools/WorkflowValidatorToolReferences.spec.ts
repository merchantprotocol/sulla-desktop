// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// Story: validate_sulla_workflow accepts the new stability fields and catches tool names that would 403 (W4, S2)
// Asked: 2026-12-28 · Source: Workflow Engine Stability BRIEF W1/W2/W4 · PR #4681
// Catches: respondWithAgent / continueOnError rejected as unknown fields or accepted as non-booleans, and
//          bare / unknown tool names saved without a warning or error.

import '../../Support/TestHomeEnv';

import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false }, safeStorage: {} }));

import { validateWorkflowDefinition } from '../../../tools/workflow/validate_sulla_workflow';

const NODE_ID = 'node-1798400000000';

class WorkflowDefinitionFixture {
  static with(subtype: string, category: string, config: Record<string, unknown>) {
    return {
      id: 'wf-spec', name: 'Spec', description: '', version: 1, createdAt: '2026-12-28T00:00:00.000Z', updatedAt: '2026-12-28T00:00:00.000Z',
      nodes: [
        { id: 'node-1798400000001', type: 'workflow', position: { x: 0, y: 0 }, data: { subtype: 'manual', category: 'trigger', label: 'Start', config: { triggerType: 'manual', triggerDescription: '' } } },
        { id: NODE_ID, type: 'workflow', position: { x: 0, y: 100 }, data: { subtype, category, label: 'Step', config } },
      ],
      edges: [{ id: 'e1', source: 'node-1798400000001', target: NODE_ID }],
    };
  }

  /** Issues reported on the step node (index 1) config only. */
  static issues(subtype: string, category: string, config: Record<string, unknown>) {
    return validateWorkflowDefinition(WorkflowDefinitionFixture.with(subtype, category, config))
      .filter(issue => issue.path.startsWith('/nodes[1]/data/config'));
  }
}

const tool = (toolName: string, extra: Record<string, unknown> = {}) => WorkflowDefinitionFixture.issues('tool-call', 'agent', { toolName, defaults: {}, ...extra });

describe('validateWorkflowDefinition · stability fields', () => {
  it('accepts boolean respondWithAgent and rejects a string', () => {
    // risk: data accuracy — a "yes" would silently mean a deterministic response.
    expect(WorkflowDefinitionFixture.issues('response', 'io', { responseTemplate: 'x', respondWithAgent: true })).toEqual([]);
    expect(WorkflowDefinitionFixture.issues('response', 'io', { responseTemplate: 'x', respondWithAgent: 'yes' }))
      .toEqual([expect.objectContaining({ severity: 'error', path: '/nodes[1]/data/config/respondWithAgent' })]);
  });

  it('accepts boolean continueOnError on tool-call and function nodes and rejects a number', () => {
    // risk: data accuracy — a truthy non-boolean must not toggle failure handling.
    expect(tool('notify/notify_user', { continueOnError: false })).toEqual([]);
    expect(tool('notify/notify_user', { continueOnError: 1 }).map(issue => issue.severity)).toEqual(['error']);
    expect(WorkflowDefinitionFixture.issues('function', 'agent', { functionRef: 'collect', continueOnError: true })).toEqual([]);
  });
});

describe('validateWorkflowDefinition · tool references', () => {
  it('accepts a canonical tool name', () => {
    // risk: permissions
    expect(tool('notify/notify_user')).toEqual([]);
  });

  it('warns on a bare name with the qualified one to save', () => {
    // risk: permissions — bare names minted meta/* capabilities that Desktop refused.
    const [issue, ...rest] = tool('notify_user');
    expect(rest).toEqual([]);
    expect(issue).toMatchObject({ severity: 'warning' });
    expect(issue.message).toContain('notify/notify_user');
  });

  it('warns on an ambiguous bare name and lists the other owners', () => {
    // risk: data accuracy
    const [issue] = tool('wait');
    expect(issue.severity).toBe('warning');
    expect(issue.message).toContain('browser/wait');
    expect(issue.message).toContain('desktop/wait');
  });

  it.each(['nope_tool', ''])('errors on the unresolvable tool name %j', name => {
    // risk: availability — the run would fail at the tool step.
    expect(tool(name).map(issue => issue.severity)).toContain('error');
  });

  it('warns on a desktop-notification node saved with a bare notify_user', () => {
    // risk: permissions
    const issues = WorkflowDefinitionFixture.issues('desktop-notification', 'io', { toolName: 'notify_user', defaults: {} });
    expect(issues).toEqual([expect.objectContaining({ severity: 'warning' })]);
  });
});
