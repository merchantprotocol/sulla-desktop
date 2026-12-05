// SPDX-License-Identifier: GPL-2.0-or-later

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { TeamsPageIndex } from './TeamsPageIndex.ts';
import { TeamsGraphLayout } from './TeamsGraphLayout.ts';

const agent = (slug, canCall = [], fields = {}) => ({ slug, name: slug, enabled: true, canCall, ...fields });

test('graph, list and drawer use the same deduplicated explicit roster', () => {
  // risk: data accuracy — never manufacture access edges from a wildcard.
  const index = new TeamsPageIndex([
    agent('lead', ['off', 'gone', 'off']), agent('off', [], { enabled: false }),
    agent('open', ['*', 'off']), agent('lead', ['open']), agent('solo'),
  ]);
  const graph = new TeamsGraphLayout(index.graphAgents, index.memberships);

  assert.equal(graph.nodes.length, 5);
  assert.equal(graph.edges.length, 2);
  assert.ok(graph.edges.every(edge => edge.problem));
  assert.deepEqual(index.roster('lead'), ['off', 'gone']);
  assert.deepEqual(index.roster('open'), ['*']);
  assert.deepEqual(index.roster('solo'), []);
  assert.deepEqual(index.worksFor('off'), ['lead']);
  assert.deepEqual([...index.attention], ['off', 'gone']);
  assert.deepEqual([...index.missing], ['gone']);
});

test('only-leads, problems, model and search intersect without losing missing matches', () => {
  // risk: data accuracy — an unavailable member is not an enabled agent or model match.
  const index = new TeamsPageIndex([
    agent('owner', ['gone', 'worker'], { modelLabel: 'Codex · Sol' }),
    agent('worker', [], { enabled: false, modelLabel: 'Claude · Opus' }),
    agent('independent'),
  ]);

  assert.equal(index.visibleIds('', 'all', ''), undefined);
  assert.deepEqual(index.visibleIds('', 'leads', ''), ['owner']);
  assert.deepEqual(index.visibleIds('', 'problems', ''), ['owner', 'worker', 'gone']);
  assert.deepEqual(index.visibleIds('GONE', 'problems', ''), ['gone']);
  assert.deepEqual(index.visibleIds('Sol', 'problems', 'Codex · Sol'), ['owner']);
  assert.deepEqual(index.visibleIds('gone', 'all', 'Default'), []);
});

test('edit intents cannot widen a last explicit roster, add unknown entries or rewrite wildcard policy', () => {
  // risk: permissions — an empty runtime roster grants open delegation.
  const index = new TeamsPageIndex([agent('lead', ['off']), agent('open', ['*']), agent('off'), agent('other')]);

  assert.equal(index.memberEdit('lead', []), undefined);
  assert.equal(index.memberEdit('lead', ['*']), undefined);
  assert.equal(index.memberEdit('lead', ['missing']), undefined);
  assert.equal(index.memberEdit('lead', ['off', 'off']), undefined);
  assert.equal(index.memberEdit('lead', ['lead']), undefined);
  assert.equal(index.memberEdit('open', ['off']), undefined);
  assert.deepEqual(index.memberEdit('lead', ['other']), { kind: 'members', leadSlug: 'lead', memberSlugs: ['other'] });
  assert.deepEqual(index.roster('lead'), ['off']);
});

test('model changes accept only a real catalog choice for a known agent', () => {
  // risk: model accuracy — never forward phantom model IDs or unchanged assignments.
  const index = new TeamsPageIndex([agent('worker', [], { modelId: 'codex/old' })]);
  const options = [{ id: 'codex/new', label: 'Codex · New' }, { id: 'codex/old', label: 'Codex · Old' }];

  assert.equal(index.modelEdit('missing', 'codex/new', options), undefined);
  assert.equal(index.modelEdit('worker', 'codex/phantom', options), undefined);
  assert.equal(index.modelEdit('worker', 'codex/old', options), undefined);
  assert.deepEqual(index.modelEdit('worker', 'codex/new', options), { kind: 'model', agentSlug: 'worker', modelId: 'codex/new' });
});
