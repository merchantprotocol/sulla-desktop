// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createHash } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

export class DirectTestImports {
  constructor({ platform = process.platform } = {}) { this.platform = platform }

  async read(spec) {
    const { project, moduleId } = spec;
    // Follow the same transformed edge normalization as Vitest 3.2.7's
    // Specifications.getTestDependencies, but do not recurse.
    const cached = project.vite.moduleGraph.getModuleById(moduleId)?.ssrTransformResult;
    const transformed = cached ?? await project.vitenode.transformRequest(moduleId);
    if (!transformed) throw new Error('Could not resolve direct test imports');
    return [...(transformed.deps ?? []), ...(transformed.dynamicDeps ?? [])].map(dependency =>
      dependency.startsWith('/@fs/') ? dependency.slice(this.platform === 'win32' ? 5 : 4)
        : join(project.config.root, dependency));
  }
}

export const AGENT_TEST_DIRECT_EXCLUDED_PATH = 'pkg/sulla-desktop/agent/tests/Unit/Services/BackendGraphWebSocketService.chat-heartbeat.spec.ts';

export class AgentRelatedPlan {
  static limit = 120;
  // Linux permits 128 KiB per argv/env string on 4 KiB-page runners;
  // GitHub permits 1 MiB (UTF-16) per job's total outputs.
  static manifestByteLimit = 64 * 1024;

  static repositoryPath(root, moduleId) {
    const path = relative(root, moduleId).replace(/\\/g, '/');
    // Vitest CLI's filename filters must be literal paths, not options or
    // test-location filters. Fail closed rather than broadening a selection.
    if (!/^[A-Za-z0-9_][A-Za-z0-9_./-]*$/.test(path) || path.split('/').includes('..')) {
      throw new Error('Invalid agent-test inventory path');
    }
    return path;
  }

  static inventory(root, specs) {
    const paths = specs.map(spec => this.repositoryPath(root, spec.moduleId)).sort();
    if (new Set(paths).size !== paths.length) throw new Error('Ambiguous agent-test inventory');
    return paths;
  }

  static async create({ sha, root, changed, specs, imports = new DirectTestImports() }) {
    const related = this.inventory(root, specs);
    if (related.length <= this.limit) return { sha, route: 'native', relatedCount: related.length, related };
    const changedPaths = new Set(changed);
    const changedAbsolute = new Set(changed.map(path => resolve(root, path)));
    const direct = [];
    const eligibleChanged = related.filter(path => changedPaths.has(path));
    await Promise.all(specs.map(async spec => {
      const path = this.repositoryPath(root, spec.moduleId);
      if (changedPaths.has(path) || (await imports.read(spec)).some(dep => changedAbsolute.has(resolve(dep)))) {
        direct.push(path);
      }
    }));
    return { sha, route: 'overflow', related, direct: direct.filter(path => path !== AGENT_TEST_DIRECT_EXCLUDED_PATH).sort(), eligibleChangedCount: eligibleChanged.length };
  }

  static serialize(plan) {
    const serialized = JSON.stringify(plan);
    if (Buffer.byteLength(serialized) > this.manifestByteLimit) {
      throw new Error('Agent-test inventory exceeds the CI transport limit; no tests were truncated');
    }
    return serialized;
  }

  static parse(serialized, expectedSha) {
    const plan = JSON.parse(serialized);
    if (!/^[a-f0-9]{40}$/.test(expectedSha ?? '') || plan.sha !== expectedSha) {
      throw new Error('Agent-test plan is missing or belongs to a different commit');
    }
    if (plan.route === 'native') {
      if (plan.related !== undefined && (!Array.isArray(plan.related) || plan.related.length > this.limit
        || !plan.related.every(path => typeof path === 'string'
          && /^[A-Za-z0-9_][A-Za-z0-9_./-]*$/.test(path) && !path.split('/').includes('..'))
        || new Set(plan.related).size !== plan.related.length)) {
        throw new Error('Untrusted agent-test native plan');
      }
      return plan;
    }
    if (plan.route !== 'overflow' || !Array.isArray(plan.related) || plan.related.length <= this.limit
      || !Array.isArray(plan.direct) || !plan.related.every(path => typeof path === 'string'
        && /^[A-Za-z0-9_][A-Za-z0-9_./-]*$/.test(path) && !path.split('/').includes('..'))
      || new Set(plan.related).size !== plan.related.length || new Set(plan.direct).size !== plan.direct.length
      || !plan.direct.every(path => plan.related.includes(path))) {
      throw new Error('Untrusted agent-test overflow plan');
    }
    return plan;
  }

  static digest(plan) {
    return createHash('sha256').update(JSON.stringify(plan)).digest('hex');
  }

  static verifyInventory(plan, lane, root, specs) {
    const expected = lane === 'full' ? plan.related : lane === 'direct' ? plan.direct : undefined;
    if (!expected || JSON.stringify(this.inventory(root, specs)) !== JSON.stringify([...expected].sort())) {
      throw new Error('Vitest evaluated a different agent-test selection than the plan');
    }
  }

  static requireSuccess({ planResult, shardsResult, fullResult, plan, covered }) {
    if (planResult !== 'success' || shardsResult !== 'success') throw new Error('Agent test planning or shards did not pass');
    if (plan.route === 'overflow' && (fullResult !== 'success' || covered !== this.digest(plan))) {
      throw new Error('Required overflow lane did not pass for the planned commit and selection');
    }
  }

  static output(name, value) {
    appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
  }
}
