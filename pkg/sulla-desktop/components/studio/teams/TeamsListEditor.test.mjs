// SPDX-License-Identifier: GPL-2.0-or-later

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TeamsListEditor } from './TeamsListEditor.ts';

const agents = [
  { slug: 'lead', name: 'Lead', enabled: true },
  { slug: 'codex-worker', name: 'Codex Worker', enabled: true, modelId: 'luna' },
  { slug: 'off-worker', name: 'Off Worker', enabled: false },
  { slug: 'other-worker', name: 'Other Worker', enabled: true, modelId: 'claude' },
];
const luna = { id: 'luna', label: 'Luna' };
const sol = { id: 'openai:sol', label: 'Sol', model: 'gpt-6.2-sol' };
const claude = { id: 'claude', label: 'Claude' };
const editor = new TeamsListEditor(agents, { 'codex-worker': [luna, sol], 'other-worker': [claude, sol] });
const team = { leadSlug: 'lead', memberSlugs: Object.freeze(['codex-worker', 'gone']) };

test('adds an eligible disabled agent without mutating the roster or accepting self, duplicates, or missing agents', () => {
  // risk: invalid delegation roster
  assert.deepEqual(editor.candidates(team).map(agent => agent.slug), ['off-worker', 'other-worker']);
  assert.deepEqual(editor.add(team, 'off-worker'), ['codex-worker', 'gone', 'off-worker']);
  assert.equal(editor.add(team, 'lead'), undefined);
  assert.equal(editor.add(team, 'codex-worker'), undefined);
  assert.equal(editor.add(team, 'unknown'), undefined);
  assert.deepEqual(team.memberSlugs, ['codex-worker', 'gone']);
});

test('removes a missing roster entry and keeps an explicit empty roster representable', () => {
  // risk: stale membership and accidental removal
  assert.equal(editor.agent('gone'), undefined);
  assert.deepEqual(editor.remove(team, 'gone'), ['codex-worker']);
  assert.equal(editor.remove(team, 'other-worker'), undefined);
  const empty = { ...team, memberSlugs: [] };
  assert.deepEqual(editor.remove({ ...team, memberSlugs: ['gone'] }, 'gone'), []);
  assert.deepEqual(editor.add(empty, 'codex-worker'), ['codex-worker']);
});

test('moves in both directions without changing membership, ignoring stale or same-row requests', () => {
  // risk: hand-off priority or roster corruption
  const longer = { ...team, memberSlugs: Object.freeze(['codex-worker', 'gone', 'other-worker']) };
  assert.deepEqual(editor.move(longer, 'codex-worker', 'other-worker'), ['gone', 'other-worker', 'codex-worker']);
  assert.deepEqual(editor.move(longer, 'other-worker', 'codex-worker'), ['other-worker', 'codex-worker', 'gone']);
  assert.equal(editor.move(longer, 'off-worker', 'gone'), undefined);
  assert.equal(editor.move(longer, 'gone', 'gone'), undefined);
  assert.deepEqual(longer.memberSlugs, ['codex-worker', 'gone', 'other-worker']);
});

test('protects unrestricted teams from accidentally becoming explicit allowlists', () => {
  // risk: changing wildcard delegation semantics
  const wildcard = { ...team, memberSlugs: ['*', 'gone'] };
  assert.equal(editor.isUnrestricted(wildcard), true);
  assert.deepEqual(editor.candidates(wildcard), []);
  assert.equal(editor.add(wildcard, 'off-worker'), undefined);
  assert.equal(editor.remove(wildcard, 'gone'), undefined);
  assert.equal(editor.move(wildcard, 'gone', '*'), undefined);
});

test('puts real Sol first for Codex only and validates model-change intent against that agent’s options', () => {
  // risk: incorrect or unavailable model assignment
  assert.deepEqual(editor.models('codex-worker'), [sol, luna]);
  assert.deepEqual(editor.models('other-worker'), [claude, sol]);
  assert.equal(editor.canSetModel('codex-worker', 'openai:sol'), true);
  assert.equal(editor.canSetModel('codex-worker', 'luna'), false);
  assert.equal(editor.canSetModel('codex-worker', 'claude'), false);
  assert.equal(editor.canSetModel('gone', 'openai:sol'), false);
});
