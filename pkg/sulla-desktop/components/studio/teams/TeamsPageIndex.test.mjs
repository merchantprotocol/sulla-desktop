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

test('strict Teams reads preserve configured models and distinguish unset from unavailable routing', async () => {
  // risk: data accuracy — a directory outage or blocked model must not look like a usable default.
  const { TeamsPageDirectory } = await import('./TeamsPageDirectory.ts');
  const requests = [];
  const rows = [
    ['configured', 'blocked', 'codex-cli', 'gpt-6.2-sol'],
    ['unknown', 'waiting', null, null],
    ['unset', 'ready', null, null],
  ].map(([slug, status, provider, model]) => ({
    id: slug, slug, name: slug, enabled: false, canCall: ['gone'], costTier: 'high',
    whenToCall: 'Delegate difficult tests', type: null, modelSummary: { status, provider, model },
  }));
  const reader = new TeamsPageDirectory(options => {
    requests.push(options);
    return Promise.resolve(rows);
  }, () => Promise.resolve({ providers: [
    { id: 'codex-cli', name: 'Codex', connected: true, models: [{ id: 'gpt-6.2-sol', label: 'Sol' }] },
    { id: 'offline', name: 'Off', connected: false, models: [{ id: 'invalid', label: 'Unavailable' }] },
  ] }));
  const snapshot = await reader.read();

  assert.deepEqual(requests, [{ teams: true, strict: true }]);
  assert.deepEqual(snapshot.agents.map(entry => [entry.modelId, entry.modelLabel]), [
    ['codex-cli/gpt-6.2-sol', 'codex-cli · gpt-6.2-sol'], [null, 'Waiting for model'], [null, null],
  ]);
  assert.deepEqual(snapshot.agents[0].canCall, ['gone']);
  assert.deepEqual(snapshot.modelsByAgent.configured.map(model => model.id), ['codex-cli/gpt-6.2-sol']);
  await assert.rejects(new TeamsPageDirectory(() => Promise.reject(new Error('directory down')), () => Promise.resolve(null)).read(), /directory down/);
  const degraded = await new TeamsPageDirectory(() => Promise.resolve(rows), () => Promise.reject(new Error('picker unavailable'))).read();

  assert.equal(degraded.agents[0].modelId, 'codex-cli/gpt-6.2-sol');
  assert.deepEqual(degraded.modelsByAgent.configured, []);
});
