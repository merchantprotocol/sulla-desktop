// SPDX-License-Identifier: GPL-2.0-or-later

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { NODE_HEIGHT, NODE_WIDTH, TeamsGraphLayout } from './TeamsGraphLayout.ts';
import { TeamsGraphViewport } from './TeamsGraphViewport.ts';

const agents = [
  { id: 'lead', name: 'Lead', enabled: true },
  { id: 'off', name: 'Off', enabled: false },
  { id: 'empty', name: 'Empty team', enabled: true },
];
const memberships = [
  { leadId: 'lead', memberId: 'off' },
  { leadId: 'lead', memberId: 'off' },
  { leadId: 'lead', memberId: 'deleted' },
];

test('shared team memberships remain distinct, but repeated inputs never duplicate a node or edge', () => {
  // risk: data accuracy
  const graph = new TeamsGraphLayout([...agents, agents[1]], [...memberships, { leadId: 'other', memberId: 'off' }]);
  assert.deepEqual(new Set(graph.nodes.map(node => node.id)), new Set(['lead', 'other', 'off', 'deleted', 'empty']));
  assert.equal(graph.nodes.length, 5);
  assert.equal(graph.edges.length, 3);
  assert.deepEqual(graph.edges.filter(edge => edge.memberId === 'off').map(edge => edge.leadId), ['lead', 'other']);
});

test('an empty team and an all-off team with a dangling member remain distinguishable', () => {
  // risk: misleading operator diagnostics
  const graph = new TeamsGraphLayout(agents, memberships);
  assert.equal(graph.byId.get('empty').lead, false);
  assert.equal(graph.byId.get('lead').lead, true);
  assert.equal(graph.byId.get('off').missing, false);
  assert.equal(graph.byId.get('off').enabled, false);
  assert.equal(graph.byId.get('deleted').missing, true);
  assert.ok(graph.edges.every(edge => edge.problem));
  assert.deepEqual(new TeamsGraphLayout([], memberships, []).nodes, []);
});

test('highlight finds inbound and outbound peers; visibility omits edges with hidden endpoints', () => {
  // risk: misleading relationship or filter results
  const all = [...memberships, { leadId: 'off', memberId: 'empty' }];
  const graph = new TeamsGraphLayout(agents, all);
  assert.deepEqual(graph.neighborhood('off').nodes, new Set(['off', 'lead', 'empty']));
  assert.equal(graph.neighborhood('off').edges.size, 2);
  const filtered = new TeamsGraphLayout(agents, all, ['lead', 'deleted', 'empty']);
  assert.deepEqual(new Set(filtered.nodes.map(node => node.id)), new Set(['lead', 'deleted', 'empty']));
  assert.deepEqual(filtered.edges.map(edge => edge.memberId), ['deleted']);
  assert.equal(filtered.neighborhood('off').nodes.size, 0);
});

test('51 agents with fan-out, a return edge and a self edge fit without overlapping cards', () => {
  // risk: an unusable graph with a realistic roster or cyclic relationships
  const roster = Array.from({ length: 51 }, (_, i) => ({ id: String(i), name: String(i), enabled: true }));
  const relations = roster.slice(1).map(agent => ({ leadId: '0', memberId: agent.id }));
  relations.push({ leadId: '50', memberId: '0' }, { leadId: '50', memberId: '50' });
  const graph = new TeamsGraphLayout(roster, relations);
  assert.equal(graph.nodes.length, 51);
  assert.equal(graph.edges.length, 52);
  for (const [i, node] of graph.nodes.entries()) {
    assert.ok(node.x >= 0 && node.y >= 0 && node.x + NODE_WIDTH <= graph.width && node.y + NODE_HEIGHT <= graph.height);
    assert.ok(graph.nodes.slice(i + 1).every(other =>
      Math.abs(node.x - other.x) >= NODE_WIDTH || Math.abs(node.y - other.y) >= NODE_HEIGHT));
  }
  assert.ok(graph.edges.every(edge => !/NaN|Infinity/.test(edge.path)));
});

test('Fit contains the whole graph; initial narrow view instead keeps the lead readable', () => {
  // risk: graph navigation leaves nodes inaccessible on a narrow viewport
  const viewport = new TeamsGraphViewport().pan(120, -50);
  const bounds = { width: 1250, height: 730 };
  const stage = { width: 290, height: 350 };
  const fit = viewport.fit(bounds, stage);
  assert.ok(fit.x >= 0 && fit.y >= 0);
  assert.ok(fit.x + bounds.width * fit.scale <= stage.width && fit.y + bounds.height * fit.scale <= stage.height);
  const lead = { x: 420, y: 28 };
  const initial = viewport.fit(bounds, stage, lead);
  assert.ok(initial.scale > fit.scale);
  assert.equal(initial.x + lead.x * initial.scale, stage.width / 2);
  assert.equal(viewport.fit(bounds, { width: 0, height: 0 }), viewport);
});

test('zoom preserves the world point under its anchor and focus centers the requested node', () => {
  // risk: navigation jumps away from the agent being examined
  const viewport = new TeamsGraphViewport().pan(30, -15);
  assert.deepEqual([viewport.x, viewport.y], [30, -15]);
  const anchor = { x: 100, y: 75 };
  const zoomed = viewport.zoomAt(8, anchor);
  assert.equal(zoomed.scale, 2);
  assert.equal((anchor.x - zoomed.x) / zoomed.scale, anchor.x - viewport.x);
  assert.equal((anchor.y - zoomed.y) / zoomed.scale, anchor.y - viewport.y);
  const centered = zoomed.center({ x: 220, y: 100 }, { width: 400, height: 320 });
  assert.deepEqual([centered.x, centered.y, centered.scale], [-240, -40, 2]);
});
