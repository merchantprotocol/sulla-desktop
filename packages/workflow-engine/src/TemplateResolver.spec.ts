// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// Story: {{node.result}} in a workflow resolves to the upstream node's real output (W1)
// Asked: 2026-12-28 · Source: Workflow Engine Stability BRIEF W1 · PR #4682 (supersedes #4554)
// Catches: templates rendered literally or empty, punctuation labels not resolving, unknown refs
//          silently becoming '', and tool arguments losing their JSON types (prod:true → "true").

import { describe, expect, it } from 'vitest';

import { resolveToolArgument } from './WorkflowPlaybook.js';
import { TemplateResolver, type TemplateResolutionContext } from './TemplateResolver.js';
import type { PlaybookNodeOutput } from './types.js';

class OutputFixture {
  static of(nodeId: string, label: string, result: unknown): PlaybookNodeOutput {
    return { nodeId, label, subtype: 'agent', category: 'agent', result, completedAt: '2026-12-28T00:00:00.000Z' };
  }
}

const health = OutputFixture.of('health', 'Health (daily): v1.5 — A&B/C', { summary: 'S', a: { b: [1, 2] } });
const budgeter = OutputFixture.of('budgeter', 'Budgeter', 'plain text');
const context: TemplateResolutionContext = {
  triggerPayload:  { q: 'hi' },
  nodeOutputs:     { health, budgeter },
  upstreamOutputs: [health, budgeter],
};
const resolver = new TemplateResolver();

describe('TemplateResolver', () => {
  it.each([
    ['punctuation label with nested array path', '{{Health (daily): v1.5 — A&B/C.result.a.b.1}}', '2'],
    ['.output alias', '{{health.output.summary}}', 'S'],
    ['.summary of an object result', '{{health.summary}}', 'S'],
    ['.summary of a plain-text result', '{{budgeter.summary}}', 'plain text'],
    ['whole object as JSON', '{{health}}', '{"summary":"S","a":{"b":[1,2]}}'],
    ['trigger field', '{{trigger.q}}', 'hi'],
    ['embedded in text', 'Report: {{budgeter.result}}!', 'Report: plain text!'],
  ])('resolves %s', (_name, template, expected) => {
    // risk: data accuracy — downstream steps must see the real upstream output.
    expect(resolver.resolve(template, context)).toBe(expected);
  });

  it.each(['{{nope.result}}', '{{health.missing}}'])('leaves the unknown reference %s literal', template => {
    // risk: data accuracy — a broken template stays visible instead of becoming ''.
    expect(resolver.resolve(template, context)).toBe(template);
  });

  it('prefers a label over an id when one node is labelled like another node id', () => {
    // risk: data accuracy
    const byLabel = OutputFixture.of('n1', 'budgeter', 'from label');
    const byId = OutputFixture.of('budgeter', 'Other', 'from id');
    const ctx = { triggerPayload: undefined, nodeOutputs: { n1: byLabel, budgeter: byId }, upstreamOutputs: [byLabel, byId] };

    expect(resolver.resolve('{{budgeter.result}}', ctx)).toBe('from label');
  });

  it('walks into a JSON-string result', () => {
    // risk: data accuracy
    const json = OutputFixture.of('n', 'n', '{"a":{"b":1}}');
    expect(resolver.resolve('{{n.result.a.b}}', { triggerPayload: undefined, nodeOutputs: { n: json }, upstreamOutputs: [json] })).toBe('1');
  });

  it('keeps JSON types in tool arguments while interpolating string leaves', () => {
    // risk: data accuracy — `prod: true` used to crash handleFunctionNode / become a string.
    const resolved = resolveToolArgument({ prod: true, n: 2, s: '{{budgeter.result}}', list: ['{{trigger.q}}', false] }, context.triggerPayload, context.nodeOutputs, context.upstreamOutputs);

    expect(resolved).toEqual({ prod: true, n: 2, s: 'plain text', list: ['hi', false] });
  });
});
