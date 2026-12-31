// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import assert from 'node:assert/strict';
import test from 'node:test';
import { BundledToolsParityGuard } from './check-bundled-tools-parity.mjs';

const sha = '7'.repeat(40);
const manifest = `- { name: sulla-tools, source: ghcr.io/praxeic/sulla-tools:sha-${ sha } }`;

class FakeRepository {
  constructor({ ancestor = true, distance = 1, bundled = ['wait'], current = ['wait'] } = {}) {
    this.ancestor = ancestor; this.distance = distance; this.bundled = bundled; this.current = current;
  }
  isAncestor() { return this.ancestor }
  commitDistance() { return this.distance }
  manifestNames(commit = 'HEAD') { return new Set(commit === 'HEAD' ? this.current : this.bundled) }
  manifestKeys() { return this.current.map(name => `agents/${ name }`) }
}

function guard(repository) {
  const policy = JSON.stringify({ desktopOnly: ['agents/list_paired_macs'] });
  return new BundledToolsParityGuard(repository, path => (path.endsWith('.json') ? policy : manifest));
}

test('accepts a recent ancestor image containing every registered tool', () => { // risk: release integrity
  assert.doesNotThrow(() => guard(new FakeRepository()).verify());
});

test('rejects a bundled catalog missing a delegated tool', () => { // risk: worker control loss
  assert.throws(() => guard(new FakeRepository({ bundled: [] })).verify(), /wait/);
});

test('ignores a current-only desktopOnly tool but still rejects an image-eligible one', () => { // risk: false release block
  assert.doesNotThrow(() => guard(new FakeRepository({ current: ['wait', 'list_paired_macs'] })).verify());
  assert.throws(
    () => guard(new FakeRepository({ current: ['wait', 'list_paired_macs', 'spawn_agent'] })).verify(),
    /missing: spawn_agent$/,
  );
});

test('reports any ancestor distance but rejects a non-ancestor image commit', () => { // risk: release integrity
  assert.doesNotThrow(() => guard(new FakeRepository({ distance: 10_000 })).verify());
  assert.throws(() => guard(new FakeRepository({ ancestor: false })).verify(), /not an ancestor/);
});
