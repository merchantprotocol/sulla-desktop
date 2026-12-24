// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { AgentLoadDriver, LoadLevelStatus, RunMode } from './AgentLoadDriver';
import type { DiskFloorGuard } from './DiskFloorGuard';
import type { FirstTokenSample, ReferenceChatProbe } from './ReferenceChatProbe';
import { SampleStats } from './SampleStats';

export const W1_MAX_RATIO = 1.2;

export interface W1Level {
  agents:  number;
  load:    Omit<LoadLevelStatus, 'jobIds'> & { jobs: number };
  samples: FirstTokenSample[];
  errors:  string[];
  firstVisibleTextMs: ReturnType<SampleStats['summary']>;
  modelFirstTokenMs:  ReturnType<SampleStats['summary']>;
  /** median(this level) / median(baseline level). */
  ratio:   number | null;
  pass:    boolean | null;
  drained: boolean;
  /** W2 joins measured while this level's load was running (W2 "at N"). */
  underLoad?: unknown;
}

export interface W1Result {
  pass:      boolean;
  mode:      RunMode;
  maxRatio:  number;
  baseline:  number;
  levels:    W1Level[];
  notes:     string[];
}

/**
 * W1 (and W7 with --levels 10,150,500): first-token latency of the same
 * reference turn with N agents active. For each level: ramp N load agents,
 * take K reference samples while they all run, stop and drain the level,
 * then compare each level's median firstVisibleTextMs to the first level's.
 * A level whose load never reached N is reported as failed, not as passing
 * at a lower N.
 */
export class W1LatencyScenario {
  constructor(
    private readonly load: AgentLoadDriver,
    private readonly probe: ReferenceChatProbe,
    private readonly guard: DiskFloorGuard,
    private readonly log: (line: string) => void,
  ) {}

  async run(levels: number[], samplesPerLevel: number, mode: RunMode, deadlineFor: () => number, rampTimeoutMs: number,
    underLoad?: (agents: number) => Promise<unknown>): Promise<W1Result> {
    const results: W1Level[] = [];
    for (const agents of levels) {
      await this.guard.assertRoom(`start the ${ agents }-agent W1 level`);
      this.log(`[acceptance] W1 level ${ agents } (${ mode })`);
      const status = await this.load.rampTo(agents, mode, deadlineFor(), rampTimeoutMs);
      const samples: FirstTokenSample[] = [];
      const errors: string[] = [];
      let loaded: unknown;
      try {
        if (status.reached) {
          for (let index = 0; index < samplesPerLevel; index++) {
            try {
              samples.push(await this.probe.sample(`w1-${ agents }-${ index }`));
            } catch (error) {
              errors.push(error instanceof Error ? error.message : String(error));
            }
          }
          if (underLoad) {
            loaded = await underLoad(agents).catch(error => ({ error: error instanceof Error ? error.message : String(error) }));
          }
        } else {
          errors.push(`load reached only ${ status.peakActive }/${ agents } running agents within ${ Math.round(rampTimeoutMs / 1000) } s`);
        }
      } finally {
        const stop = await this.load.stopAll(status.jobIds);
        const { jobIds, ...rest } = status;
        results.push({
          agents,
          load:               { ...rest, jobs: jobIds.length },
          samples,
          errors,
          firstVisibleTextMs: new SampleStats(samples.map(sample => sample.firstVisibleTextMs)).summary(),
          modelFirstTokenMs:  new SampleStats(samples.map(sample => sample.modelFirstTokenMs ?? NaN)).summary(),
          ratio:              null,
          pass:               null,
          drained:            stop.drained,
          ...(loaded === undefined ? {} : { underLoad: loaded }),
        });
      }
    }
    const baseline = results[0];
    for (const level of results.slice(1)) {
      const base = baseline.firstVisibleTextMs.median;
      const current = level.firstVisibleTextMs.median;
      level.ratio = base && current !== null ? Math.round(current / base * 1000) / 1000 : null;
      level.pass = level.load.reached && level.ratio !== null && level.ratio <= W1_MAX_RATIO;
    }
    baseline.pass = baseline.load.reached && baseline.samples.length > 0;
    return {
      pass:     results.length > 1 && results.every(level => level.pass === true),
      mode,
      maxRatio: W1_MAX_RATIO,
      baseline: baseline.agents,
      levels:   results,
      notes:    [
        'Metric: [TurnTiming] firstVisibleTextMs (agent/services/TurnTiming.ts markFirstVisibleText), turn start to first visible streamed text; modelFirstTokenMs is the provider-request share.',
        'Load: hidden spawn_agent jobs, each repeating a bounded `git status` loop in its working directory until stopped.',
      ],
    };
  }
}
