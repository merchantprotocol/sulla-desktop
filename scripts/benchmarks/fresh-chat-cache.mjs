// SPDX-License-Identifier: GPL-2.0-or-later

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

class FreshChatCacheStudy {
  static VERSION = 'fresh-chat-cache-v1';
  static cohorts = ['provider', 'model', 'authCohort', 'toolSchemaDigest', 'timingSource', 'version'];
  static metrics = ['inputTokens', 'uncachedInputTokens', 'cacheReadTokens', 'cacheCreationTokens', 'firstTextMs'];
  static orderings = ['A1 A2 B1 B2', 'A1 B1 A2 B2', 'A1 B1 B2 A2', 'B1 A1 A2 B2', 'B1 A1 B2 A2', 'B1 B2 A1 A2'];

  digest(value) {
    return createHash('sha256').update(value).digest('hex');
  }

  plan(seed, count) {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(seed ?? '') || !Number.isInteger(count) || count < 1 || count > 200) {
      throw new Error('Use a synthetic study seed and 1–200 replicates.');
    }
    const trials = [];
    const studyId = this.digest(seed).slice(0, 16);
    const offset = parseInt(studyId.slice(0, 4), 16) % FreshChatCacheStudy.orderings.length;
    for (let replicate = 1; replicate <= count; replicate++) {
      const offsetReplicate = offset + replicate - 1;
      const order = FreshChatCacheStudy.orderings[offsetReplicate % FreshChatCacheStudy.orderings.length].split(' ');
      for (const [index, arm] of order.entries()) {
        const lane = arm[0];
        const marker = arm === 'B2' ? 'blue' : 'gold';
        const salt = this.digest(`${ studyId }:${ replicate }:${ lane }`);
        const body = Array.from({ length: 140 }, (_, line) => `Reference entry ${ line + 1 }: this synthetic catalog uses numbered rows and contains no real records.`).join('\n');
        const prefix = `Synthetic marker ${ marker }; batch ${ salt }.\n${ body }`;
        trials.push({ replicate, order: index + 1, arm, prefixDigest: this.digest(prefix), prefix });
      }
    }
    return { version: FreshChatCacheStudy.VERSION, studyId, userMessage: 'Reply with the word ready.', trials };
  }

  parseRows(text) {
    return text.split(/\r?\n/).filter(line => line.trim()).map((line, i) => {
      try {
        const row = JSON.parse(line);
        if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error();
        return row;
      } catch {
        throw new Error(`Invalid observation JSON at line ${ i + 1 }.`);
      }
    });
  }

  metric(row, name) {
    const value = (key) => {
      const number = row[key];
      return Number.isFinite(number) && number >= 0 && (key === 'firstTextMs' || Number.isSafeInteger(number)) ? number : null;
    };
    if (name !== 'uncachedInputTokens') return value(name);
    const input = value('inputTokens');
    if (row.provider === 'claude-code') return input;
    const read = value('cacheReadTokens');
    return input !== null && read !== null && read <= input ? input - read : null;
  }

  analyze(plan, rows) {
    if (plan?.version !== FreshChatCacheStudy.VERSION || !Array.isArray(plan.trials)) throw new Error('Invalid study plan version.');
    const planned = new Map();
    for (const trial of plan.trials) {
      const set = planned.get(trial.replicate) ?? [];
      set.push(trial);
      planned.set(trial.replicate, set);
    }
    const replicates = new Map();
    const labels = new Map();
    let rejectedRows = 0;
    for (const row of rows) {
      if (row.studyId !== plan.studyId || !planned.has(row.replicate)) { rejectedRows++; continue }
      const set = replicates.get(row.replicate) ?? [];
      set.push(row);
      replicates.set(row.replicate, set);
      labels.set(row.runLabel, (labels.get(row.runLabel) ?? 0) + 1);
    }
    const cohorts = new Map();
    let ineligibleReplicates = 0;
    for (const [replicate, trials] of planned) {
      const set = replicates.get(replicate) ?? [];
      const observations = new Map(set.map(row => [row.arm, row]));
      if (!this.eligible(trials, set, observations, labels)) { ineligibleReplicates++; continue }
      const first = set[0];
      const key = JSON.stringify(FreshChatCacheStudy.cohorts.map(field => first[field]));
      const record = cohorts.get(key) ?? { provider: first.provider, comparisons: [] };
      record.comparisons.push(observations);
      cohorts.set(key, record);
    }
    return {
      version: plan.version, plannedReplicates: planned.size, ineligibleReplicates, rejectedRows,
      cohorts: [...cohorts.values()].map(({ provider, comparisons }) => ({
        provider, eligibleReplicates: comparisons.length,
        primaryA2MinusB2: this.summarize(comparisons, 'A2', 'B2'),
        secondaryA2MinusA1: this.summarize(comparisons, 'A2', 'A1'),
        secondaryB2MinusB1: this.summarize(comparisons, 'B2', 'B1'),
      })),
    };
  }

  eligible(trials, set, observations, labels) {
    const arms = ['A1', 'A2', 'B1', 'B2'];
    if (set.length !== 4 || trials.length !== 4 || !arms.every(arm => observations.has(arm))) return false;
    const first = set[0];
    if (!['codex', 'claude-code'].includes(first.provider) || first.version !== FreshChatCacheStudy.VERSION) return false;
    const digest = /^[a-f0-9]{64}$/;
    if (!digest.test(first.toolSchemaDigest ?? '')) return false;
    for (const row of set) {
      const expected = trials.find(trial => trial.arm === row.arm);
      if (!expected || row.prefixDigest !== expected.prefixDigest || row.order !== expected.order ||
          row.freshChat !== true || row.distinctChatAndProviderSession !== true || row.sessionMode !== 'new' ||
          row.wirePrefixVerified !== true || !digest.test(row.wirePrefixDigest ?? '') ||
          typeof row.runLabel !== 'string' || !/^[\w-]{8,64}$/.test(row.runLabel) || labels.get(row.runLabel) !== 1 ||
          !FreshChatCacheStudy.cohorts.every(field => typeof row[field] === 'string' && row[field].length > 0 && row[field] === first[field])) return false;
    }
    return observations.get('A1').wirePrefixDigest === observations.get('A2').wirePrefixDigest &&
      observations.get('B1').wirePrefixDigest !== observations.get('B2').wirePrefixDigest &&
      observations.get('A1').wirePrefixDigest !== observations.get('B1').wirePrefixDigest &&
      observations.get('A1').wirePrefixDigest !== observations.get('B2').wirePrefixDigest;
  }

  summarize(comparisons, leftArm, rightArm) {
    return Object.fromEntries(FreshChatCacheStudy.metrics.map(name => {
      const pairs = comparisons.map(set => [this.metric(set.get(leftArm), name), this.metric(set.get(rightArm), name)])
        .filter(([left, right]) => left !== null && right !== null);
      return [name, {
        eligiblePairs: pairs.length, unknown: comparisons.length - pairs.length,
        left: this.stats(pairs.map(([value]) => value)), right: this.stats(pairs.map(([, value]) => value)),
        delta: this.stats(pairs.map(([left, right]) => left - right)),
      }];
    }));
  }

  stats(values) {
    const sorted = values.sort((a, b) => a - b);
    const n = sorted.length;
    const middle = Math.floor(n / 2);
    return { n, median: n === 0 ? null : (n % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2),
      p95: n ? sorted[Math.ceil(n * 0.95) - 1] : null };
  }

  run([command, first, second]) {
    if (command === 'plan') return this.plan(first, second === undefined ? 12 : Number(second));
    if (command === 'analyze' && first && second) {
      return this.analyze(JSON.parse(readFileSync(first, 'utf8')), this.parseRows(readFileSync(second, 'utf8')));
    }
    throw new Error('Usage: fresh-chat-cache.mjs plan <synthetic-seed> [replicates] | analyze <plan.json> <observations.jsonl>');
  }
}

try {
  console.log(JSON.stringify(new FreshChatCacheStudy().run(process.argv.slice(2)), null, 2));
} catch {
  console.error('Invalid input. See fresh-chat-cache.md for usage and required observation fields.');
  process.exitCode = 1;
}
