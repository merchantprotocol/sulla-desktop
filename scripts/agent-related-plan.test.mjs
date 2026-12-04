// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createVitest } from 'vitest/node';
import { AgentRelatedPlan } from './agent-related-plan.mjs';

class InventoryFixture {
  constructor() {
    this.root = process.cwd();
    this.sha = 'a'.repeat(40);
  }

  make(count, changedSpecCount) {
    const specs = Array.from({ length: count }, (_, i) => ({ moduleId: join(this.root, `spec${i}.spec.ts`) }));
    const changed = ['edited.ts', ...specs.slice(0, changedSpecCount).map((_, i) => `spec${i}.spec.ts`)];
    return { sha: this.sha, root: this.root, changed, specs, imports: {
      read: async spec => spec === specs[10] ? [join(this.root, 'edited.ts'), join(this.root, 'edited.ts')]
        : [join(this.root, 'intermediate.ts')],
    } };
  }
}

test('120 related specs stay native; 121 routes all native candidates into overflow', async() => {
  // risk: an off-by-one silently changes ordinary PR coverage or skips overflow
  const fixture = new InventoryFixture();
  const ordinary = await AgentRelatedPlan.create(fixture.make(120, 3));
  assert.deepEqual(ordinary, { sha: fixture.sha, route: 'native', relatedCount: 120 });
  const overflow = await AgentRelatedPlan.create(fixture.make(121, 3));
  assert.equal(overflow.route, 'overflow');
  assert.equal(overflow.related.length, 121);
});

test('375 related specs retain all ten changed specs and dedupe the capped importer set', async() => {
  // risk: dropping changed or transitive coverage during overflow routing
  const fixture = new InventoryFixture();
  const input = fixture.make(375, 10);
  const plan = await AgentRelatedPlan.create(input);
  assert.equal(plan.eligibleChangedCount, 10);
  assert.deepEqual(new Set(plan.direct), new Set(Array.from({ length: 11 }, (_, i) => `spec${i}.spec.ts`)));
  assert.equal(plan.related.length, 375);
  AgentRelatedPlan.verifyInventory(plan, 'full', input.root, input.specs);
  assert.throws(() => AgentRelatedPlan.verifyInventory(plan, 'full', input.root, input.specs.slice(1)), /different.*selection/);
  assert.throws(() => AgentRelatedPlan.verifyInventory(plan, 'direct', input.root, input.specs), /different.*selection/);
});

test('real Vitest discovery separates direct resolved imports from transitive imports', async() => {
  // risk: lexical matching or recursive dependency expansion changes capped routing
  const root = await mkdtemp(join(tmpdir(), 'sulla-related-edge-'));
  const sha = 'b'.repeat(40);
  const changed = ['changed.ts'];
  let ctx;
  try {
    await Promise.all([
      writeFile(join(root, 'changed.ts'), 'export const marker = 1;'),
      writeFile(join(root, 'middle.ts'), 'export { marker } from "./changed";'),
      ...Array.from({ length: 121 }, (_, i) => writeFile(join(root, `suite${i}.spec.ts`),
        i === 0 ? 'import "./changed";' : 'import "./middle";')),
    ]);
    ctx = await createVitest('test', { root, config: false, run: true, watch: false, related: changed });
    const specs = await ctx.getRelevantTestSpecifications();
    const plan = await AgentRelatedPlan.create({ sha, root, changed, specs });
    assert.equal(plan.related.length, 121);
    assert.deepEqual(plan.direct, ['suite0.spec.ts']);
  } finally {
    await ctx?.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('required aggregate rejects missing, failed, stale or different overflow results', async() => {
  // risk: passing the required gate with unresolved related coverage
  const fixture = new InventoryFixture();
  const plan = await AgentRelatedPlan.create(fixture.make(375, 10));
  const good = { plan, planResult: 'success', shardsResult: 'success', fullResult: 'success', covered: AgentRelatedPlan.digest(plan) };
  AgentRelatedPlan.requireSuccess(good);
  for (const fullResult of ['', 'skipped', 'failure', 'cancelled']) {
    assert.throws(() => AgentRelatedPlan.requireSuccess({ ...good, fullResult }), /Required overflow lane/);
  }
  for (const covered of ['', 'wrong']) {
    assert.throws(() => AgentRelatedPlan.requireSuccess({ ...good, covered }), /Required overflow lane/);
  }
  assert.throws(() => AgentRelatedPlan.requireSuccess({ ...good, planResult: 'failure' }), /planning/);
  assert.throws(() => AgentRelatedPlan.parse(JSON.stringify(plan), 'f'.repeat(40)), /different commit/);
  const small = await AgentRelatedPlan.create(fixture.make(18, 3));
  AgentRelatedPlan.requireSuccess({ ...good, plan: small, fullResult: 'skipped', covered: '' });
});
