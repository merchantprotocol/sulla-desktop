// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { createVitest } from 'vitest/node';
import { AGENT_TEST_DIRECT_EXCLUDED_PATH, AgentRelatedPlan } from './agent-related-plan.mjs';
import { PerPrTestRunner } from './test-pr.mjs';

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
  assert.deepEqual(ordinary, { sha: fixture.sha, route: 'native', relatedCount: 120,
    related: Array.from({ length: 120 }, (_, i) => `spec${i}.spec.ts`).sort() });
  const overflow = await AgentRelatedPlan.create(fixture.make(121, 3));
  assert.equal(overflow.route, 'overflow');
  assert.equal(overflow.related.length, 121);
});

// Story: Jonathon's changed-test PR checks reuse the related test inventory already computed by planning so spreadsheet regressions finish within the CI shard budget
// Asked: 2027-01-01 · Source: Epic E Chunk G CI follow-up in the manager brief
// Catches: each shard recomputing Vitest's related graph instead of running the exact planned specs
test('native related plan is reused as an explicit Vitest run selection', async() => {
  const fixture = new InventoryFixture();
  const plan = { sha: fixture.sha, route: 'native', relatedCount: 2, related: ['one.spec.ts', 'two.spec.ts'] };
  const beforePlan = process.env.SULLA_AGENT_TEST_PLAN;
  const beforeSha = process.env.GITHUB_SHA;
  const beforeExit = process.exitCode;
  const calls = [];
  try {
    process.env.SULLA_AGENT_TEST_PLAN = AgentRelatedPlan.serialize(plan);
    process.env.GITHUB_SHA = fixture.sha;
    await new PerPrTestRunner({
      selector: { select: async() => ['changed.ts'] },
      vitestArgs: ['--shard=2/4'],
      processRunner: { run: async(command, args) => { calls.push([command, args]); } },
      output: { log() {}, error: value => { throw new Error(value); } },
    }).run();
    assert.deepEqual(calls[1], ['yarn', ['vitest', 'run', '--config', 'vitest.agent.config.mts',
      'one.spec.ts', 'two.spec.ts', '--shard=2/4']]);
  } finally {
    if (beforePlan === undefined) delete process.env.SULLA_AGENT_TEST_PLAN;
    else process.env.SULLA_AGENT_TEST_PLAN = beforePlan;
    if (beforeSha === undefined) delete process.env.GITHUB_SHA;
    else process.env.GITHUB_SHA = beforeSha;
    process.exitCode = beforeExit;
  }
});

// Story: Jonathon's CI shards execute only the trusted related-test inventory emitted by the planner
// Asked: 2027-01-01 · Source: Epic E Chunk G CI follow-up in the manager brief
// Catches: an untrusted native plan injecting traversal, option-like, or duplicate test paths into Vitest
test('native related plans reject untrusted and duplicate test paths', () => {
  const sha = 'd'.repeat(40);
  for (const related of [['../outside.spec.ts'], ['--reporter=dot'], ['safe.spec.ts', 'safe.spec.ts']]) {
    assert.throws(() => AgentRelatedPlan.parse(JSON.stringify({ sha, route: 'native', relatedCount: related.length, related }), sha),
      /Untrusted agent-test native plan/);
  }
  assert.deepEqual(AgentRelatedPlan.parse(JSON.stringify({ sha, route: 'native', relatedCount: 0 }), sha),
    { sha, route: 'native', relatedCount: 0 });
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

test('overflow direct inventory excludes the heartbeat spec kept in its isolated lane', async() => {
  // Story: Jonathon can merge quota-wait changes without the agent-test shards crashing before they run
  // Asked: 2026-12-15 · Source: quota-wait CI fix brief
  // Catches: the planner expecting the heartbeat spec after the direct lane excludes it
  const fixture = new InventoryFixture();
  const input = fixture.make(121, 0);
  input.specs[0].moduleId = join(input.root, AGENT_TEST_DIRECT_EXCLUDED_PATH);
  input.changed = [AGENT_TEST_DIRECT_EXCLUDED_PATH];
  const plan = await AgentRelatedPlan.create({ ...input, imports: { read: async() => [] } });
  assert.equal(plan.route, 'overflow');
  assert(!plan.direct.includes(AGENT_TEST_DIRECT_EXCLUDED_PATH));
  AgentRelatedPlan.verifyInventory(plan, 'direct', input.root, []);
  assert.throws(() => AgentRelatedPlan.verifyInventory(plan, 'direct', input.root, [input.specs[0]]), /different.*selection/);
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

test('pinned Vitest executable cannot succeed on a direct-lane reporter mismatch', async() => {
  // risk: an ignored reporter exception would greenlight a different suite inventory
  const root = await mkdtemp(join(tmpdir(), 'sulla-overflow-cli-'));
  const marker = join(root, 'executed.txt');
  const sha = 'c'.repeat(40);
  try {
    await writeFile(join(root, 'vitest.config.mjs'), 'export default {test:{globals:true}};');
    await writeFile(join(root, 'good.spec.ts'),
      'import { writeFileSync } from "node:fs"; test("runs", () => { writeFileSync("executed.txt", "ran"); });');
    const related = ['good.spec.ts', ...Array.from({ length: 120 }, (_, i) => `missing${i}.spec.ts`)];
    const vitest = fileURLToPath(new URL('../node_modules/vitest/vitest.mjs', import.meta.url));
    const reporter = fileURLToPath(new URL('./pr-shard-telemetry.mjs', import.meta.url));
    const run = direct => spawnSync(process.execPath, [vitest, 'run', '--config', 'vitest.config.mjs',
      `--reporter=${reporter}`, 'good.spec.ts'], {
      cwd: root,
      encoding: 'utf8',
      timeout: 20_000,
      env: { ...process.env, GITHUB_SHA: sha, SULLA_AGENT_TEST_LANE: 'direct',
        SULLA_AGENT_TEST_PLAN: AgentRelatedPlan.serialize({ sha, route: 'overflow', related, direct }) },
    });
    const mismatch = run(['missing0.spec.ts']);
    assert.equal(mismatch.status, 1, mismatch.error?.message ?? mismatch.stderr);
    assert.match(mismatch.stderr + mismatch.stdout, /evaluated a different agent-test selection/);
    await assert.rejects(readFile(marker), { code: 'ENOENT' });
    const matched = run(['good.spec.ts']);
    assert.equal(matched.status, 0, matched.error?.message ?? matched.stderr);
    assert.equal(await readFile(marker, 'utf8'), 'ran');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('empty direct lane reports that full coverage is required without invoking Vitest', async() => {
  // risk: an empty explicit filter would cause an unfiltered run
  const fixture = new InventoryFixture();
  const input = fixture.make(121, 0);
  const plan = await AgentRelatedPlan.create({ ...input, imports: { read: async() => [] } });
  assert.deepEqual(plan.direct, []);
  const beforePlan = process.env.SULLA_AGENT_TEST_PLAN;
  const beforeSha = process.env.GITHUB_SHA;
  const beforeExit = process.exitCode;
  const calls = [];
  const notices = [];
  try {
    process.env.SULLA_AGENT_TEST_PLAN = AgentRelatedPlan.serialize(plan);
    process.env.GITHUB_SHA = fixture.sha;
    await new PerPrTestRunner({
      selector: { select: async() => input.changed },
      vitestArgs: ['--shard=1/4'],
      processRunner: { run: async(command) => { calls.push(command) } },
      output: { log: value => notices.push(value), error: value => { throw new Error(value) } },
    }).run();
    assert.deepEqual(calls, ['node']);
    assert(notices.some(line => line.includes('capped=0 fullRequired=true')));
  } finally {
    if (beforePlan === undefined) delete process.env.SULLA_AGENT_TEST_PLAN;
    else process.env.SULLA_AGENT_TEST_PLAN = beforePlan;
    if (beforeSha === undefined) delete process.env.GITHUB_SHA;
    else process.env.GITHUB_SHA = beforeSha;
    process.exitCode = beforeExit;
  }
});

test('oversize transport fails rather than shortening test inventory', () => {
  // risk: truncated cross-job transport can silently omit related tests
  const fixture = new InventoryFixture();
  const large = { sha: fixture.sha, route: 'overflow',
    related: Array.from({ length: 700 }, (_, i) => `${'a'.repeat(100)}${i}.spec.ts`), direct: [] };
  assert.throws(() => AgentRelatedPlan.serialize(large), /transport limit; no tests were truncated/);
  assert.equal(large.related.length, 700);
});
