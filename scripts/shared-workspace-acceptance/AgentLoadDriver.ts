// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { CleanupLedger } from './CleanupLedger';
import type { HarnessClock } from './SampleStats';
import { ActiveTaskPolicy, type SullaCliClient } from './SullaCliClient';

export type RunMode = 'shared' | 'sandboxed';

export interface LoadDriverOptions {
  agentId:       string;
  /** Extra spawn task fields (e.g. the repo the S2 wiring needs), merged into every task. */
  taskExtra:     Record<string, unknown>;
  runToken:      string;
  pollMs?:       number;
  /** One shell command run per model turn; bounded so a tool timeout never cuts it. */
  chunkSeconds?: number;
}

export interface LoadLevelStatus {
  requested:   number;
  launched:    number;
  peakActive:  number;
  rampMs:      number;
  reached:     boolean;
  jobIds:      string[];
  launchErrors: string[];
}

/**
 * Drives N concurrent agents as hidden lightweight `spawn_agent` jobs (10
 * tasks per call). Each load agent repeats one cheap bounded command in its
 * working directory (`git status`, then a pause) until a deadline, so it is
 * a real, active agent process in its workspace for the whole level while
 * spending one short model turn per chunk. Every job is registered for
 * `stop_agent_job` the moment it exists.
 */
export class AgentLoadDriver {
  private readonly policy = new ActiveTaskPolicy();
  private readonly cleanupIds = new Map<string, number>();
  private readonly pollMs: number;
  private readonly chunkSeconds: number;

  constructor(
    private readonly cli: SullaCliClient,
    private readonly ledger: CleanupLedger,
    private readonly clock: HarnessClock,
    private readonly options: LoadDriverOptions,
    private readonly log: (line: string) => void,
  ) {
    this.pollMs = options.pollMs ?? 15_000;
    this.chunkSeconds = options.chunkSeconds ?? 90;
  }

  /** Launches `count` agents in `mode`, then waits until that many run at once (or the ramp times out). */
  async rampTo(count: number, mode: RunMode, deadlineEpochSeconds: number, rampTimeoutMs: number): Promise<LoadLevelStatus> {
    const started = this.clock.now();
    const jobIds: string[] = [];
    const launchErrors: string[] = [];
    let launched = 0;
    for (let offset = 0; offset < count; offset += 10) {
      const size = Math.min(10, count - offset);
      const tasks = Array.from({ length: size }, (_, index) => this.task(offset + index, mode, deadlineEpochSeconds));
      try {
        const jobId = await this.cli.spawnHidden(tasks);
        jobIds.push(jobId);
        launched += size;
        this.cleanupIds.set(jobId, this.ledger.add(`stop load job ${ jobId }`, () => this.cli.stop(jobId)));
      } catch (error) {
        launchErrors.push(error instanceof Error ? error.message : String(error));
        if (launchErrors.length >= 3 && launched === 0) break;
      }
    }
    this.log(`[acceptance] launched ${ launched }/${ count } ${ mode } load agents in ${ jobIds.length } job(s); waiting for them to run`);
    let peakActive = 0;
    let reached = false;
    while (this.clock.now() - started < rampTimeoutMs && launched > 0) {
      const active = await this.activeCount(jobIds);
      peakActive = Math.max(peakActive, active);
      if (active >= count) {
        reached = true;
        break;
      }
      this.log(`[acceptance] ${ active }/${ count } load agents running`);
      await this.clock.pause(this.pollMs);
    }
    return { requested: count, launched, peakActive, rampMs: Math.round(this.clock.now() - started), reached, jobIds, launchErrors };
  }

  async activeCount(jobIds: string[]): Promise<number> {
    let active = 0;
    for (const jobId of jobIds) {
      const job = await this.cli.job(jobId).catch(() => null);
      active += job ? job.tasks.filter(task => this.policy.isActive(task)).length : 0;
    }
    return active;
  }

  /** Stops every job of a level and waits (bounded) until none is still running. */
  async stopAll(jobIds: string[], drainTimeoutMs = 180_000): Promise<{ stopped: number; drained: boolean }> {
    for (const jobId of jobIds) {
      const id = this.cleanupIds.get(jobId);
      this.cleanupIds.delete(jobId);
      if (id !== undefined) await this.ledger.runOne(id);
    }
    const started = this.clock.now();
    while (this.clock.now() - started < drainTimeoutMs) {
      let open = 0;
      for (const jobId of jobIds) {
        const job = await this.cli.job(jobId).catch(() => null);
        if (job && !this.policy.isTerminal(job)) open++;
      }
      if (open === 0) return { stopped: jobIds.length, drained: true };
      await this.clock.pause(5_000);
    }
    return { stopped: jobIds.length, drained: false };
  }

  private task(index: number, mode: RunMode, deadlineEpochSeconds: number): Record<string, unknown> {
    const command = [
      `end=${ deadlineEpochSeconds }; chunk=$(( $(date +%s) + ${ this.chunkSeconds } ))`,
      'while [ "$(date +%s)" -lt "$end" ] && [ "$(date +%s)" -lt "$chunk" ]; do git status --short >/dev/null 2>&1; sleep 5; done',
      'if [ "$(date +%s)" -ge "$end" ]; then echo LOAD-FINISHED; else echo LOAD-CONTINUE; fi',
    ].join('; ');
    return {
      ...this.options.taskExtra,
      ...(mode === 'sandboxed' ? { sandboxed: true } : {}),
      agentId:    this.options.agentId,
      label:      `acceptance load ${ this.options.runToken } #${ index }`,
      visibility: 'hidden',
      contract:   { name: 'result', description: 'Load agent finished' },
      prompt:     [
        `You are acceptance load agent ${ this.options.runToken }-${ index } for a capacity measurement. Use as few tokens as possible.`,
        'Do exactly this and nothing else. Do not read files, do not report progress, do not ask questions.',
        '1. Run this one shell command in your current working directory with your shell tool:',
        command,
        '2. If it printed LOAD-CONTINUE, run the exact same command again. Repeat until it prints LOAD-FINISHED.',
        '3. Then call sulla agents/return_result with status "completed" and summary "load done".',
        'If you are stopped at any point, just stop.',
      ].join('\n'),
    };
  }
}
