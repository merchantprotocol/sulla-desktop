// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { writeFileSync, writeSync } from 'node:fs';
import { relative } from 'node:path';
import { BaseSequencer } from 'vitest/node';
import { AgentRelatedPlan } from './agent-related-plan.mjs';

class ShardAnnotation {
  static emit(title, message) {
    // Commit the line to the inherited job stream before the test process can
    // be killed. Telemetry failure must not affect the test outcome.
    try { writeSync(1, `::notice title=${title}::processElapsedMs=${Math.floor(process.uptime() * 1000)} ${message}\n`) } catch {}
  }

  static moduleId(moduleId) {
    const name = relative(process.cwd(), moduleId).replace(/\\/g, '/');
    return !name.startsWith('../') && /^[A-Za-z0-9_./-]{1,200}$/.test(name) ? name : 'unavailable';
  }
}

export class AgentShardSequencer extends BaseSequencer {
  async shard(specifications) {
    const selected = await super.shard(specifications);
    const { index, count } = this.ctx.config.shard;
    ShardAnnotation.emit('PR-test-shard-inventory',
      `shard=${index}/${count} groupPoolCandidateCount=${specifications.length} selectedCount=${selected.length}`);
    return selected;
  }
}

export default class AgentShardProgressReporter {
  #started = 0;
  #completed = 0;
  #lastStarted = 'none';
  #lastCompleted = 'none';

  onTestRunStart(specs) {
    const serialized = process.env.SULLA_AGENT_TEST_PLAN;
    if (!serialized) return;
    const plan = AgentRelatedPlan.parse(serialized, process.env.GITHUB_SHA);
    if (plan.route !== 'overflow') return;
    const lane = process.env.SULLA_AGENT_TEST_LANE;
    AgentRelatedPlan.verifyInventory(plan, lane, process.cwd(), specs);
    if (lane === 'full') writeFileSync(process.env.SULLA_AGENT_TEST_RECEIPT, AgentRelatedPlan.digest(plan), { flag: 'wx' });
  }

  onTestModuleStart(testModule) {
    this.#lastStarted = ShardAnnotation.moduleId(testModule.moduleId);
    this.#reportCheckpoint('start', ++this.#started);
  }

  onTestModuleEnd(testModule) {
    this.#lastCompleted = ShardAnnotation.moduleId(testModule.moduleId);
    this.#reportCheckpoint('end', ++this.#completed);
  }

  onTestRunEnd() {
    this.#emit('run-end');
  }

  #reportCheckpoint(event, count) {
    // Bounded samples even for a very large shard; no timer or teardown
    // required to see the initial tests and later evidence of progress.
    if (count === 3 || (count <= 1024 && (count & (count - 1)) === 0)) this.#emit(event);
  }

  #emit(event) {
    ShardAnnotation.emit('PR-test-shard-progress',
      `event=${event} started=${this.#started} completed=${this.#completed} lastStarted=${this.#lastStarted} lastCompleted=${this.#lastCompleted}`);
  }
}
