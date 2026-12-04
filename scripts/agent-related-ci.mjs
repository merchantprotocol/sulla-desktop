// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createVitest } from 'vitest/node';
import { GitChangedFileReader } from './agent-test-ci-gate.mjs';
import { PerPrTestRunner } from './test-pr.mjs';
import { AgentRelatedPlan } from './agent-related-plan.mjs';

class RelatedAgentCi {
  static checkedOutSha() {
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    if (sha !== process.env.GITHUB_SHA) throw new Error('Agent-test checkout SHA differs from the workflow revision');
    return sha;
  }

  async plan() {
    const sha = RelatedAgentCi.checkedOutSha();
    const changed = new GitChangedFileReader({ baseRef: process.env.TEST_PR_BASE_REF }).read();
    let plan = { sha, route: 'native', relatedCount: 0 };
    if (changed.length && !new PerPrTestRunner().requiresSmoke(changed)) {
      const ctx = await createVitest('test', { config: 'vitest.agent.config.mts', watch: false, run: true, related: changed });
      try {
        const specs = await ctx.getRelevantTestSpecifications();
        const selected = new Set(AgentRelatedPlan.inventory(process.cwd(), specs));
        const changedSet = new Set(changed);
        const eligible = AgentRelatedPlan.inventory(process.cwd(), await ctx.globTestSpecifications());
        if (eligible.some(path => changedSet.has(path) && !selected.has(path))) {
          throw new Error('Related selection omitted an eligible changed test');
        }
        plan = await AgentRelatedPlan.create({ sha, root: process.cwd(), changed, specs });
      } finally {
        await ctx.close();
      }
    }
    if (plan.route === 'overflow') {
      console.log(`::notice title=PR-test-overflow::related=${plan.related.length} changedSpecs=${plan.eligibleChangedCount} capped=${plan.direct.length} overflow=${plan.related.length - plan.direct.length}`);
    }
    const manifest = AgentRelatedPlan.serialize(plan);
    AgentRelatedPlan.output('route', plan.route);
    AgentRelatedPlan.output('manifest', manifest);
  }

  runFull() {
    const plan = AgentRelatedPlan.parse(process.env.SULLA_AGENT_TEST_PLAN, RelatedAgentCi.checkedOutSha());
    if (plan.route !== 'overflow') throw new Error('Full related run requires an overflow plan');
    const directory = mkdtempSync(join(tmpdir(), 'sulla-agent-overflow-'));
    const receipt = join(directory, 'coverage');
    try {
      const result = spawnSync('yarn', ['vitest', 'run', '--config', 'vitest.agent.config.mts',
        '--reporter=default', '--reporter=github-actions', '--reporter=./scripts/pr-shard-telemetry.mjs', ...plan.related], {
        stdio: 'inherit',
        env: { ...process.env, SULLA_AGENT_TEST_LANE: 'full', SULLA_AGENT_TEST_RECEIPT: receipt },
      });
      if (result.status !== 0) throw result.error ?? new Error('Full related Vitest run did not pass');
      const covered = readFileSync(receipt, 'utf8');
      if (covered !== AgentRelatedPlan.digest(plan)) throw new Error('Full related runner did not verify the planned test inventory');
      AgentRelatedPlan.output('covered', covered);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
}

const ci = new RelatedAgentCi();
if (process.argv[2] === 'plan') await ci.plan();
else if (process.argv[2] === 'full') ci.runFull();
else throw new Error('Expected plan or full');
