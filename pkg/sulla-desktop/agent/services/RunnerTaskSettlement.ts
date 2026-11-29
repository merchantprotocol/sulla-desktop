// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentJob, AgentJobResult } from '../tools/agents/jobRegistry';

export interface RunnerTaskSettlementPorts {
  /** Compare-and-set: records the completion only if none is recorded yet; true when this call recorded it. */
  recordTaskCompletionOnce(jobId: string, taskIndex: number, result: AgentJobResult): Promise<boolean>;
  getJob(jobId: string): Promise<AgentJob | undefined>;
  deliver(job: AgentJob, results: AgentJobResult[], taskIndex: number, failureReason?: string): Promise<boolean>;
}

/**
 * The live spawn_agent runner's settlement of one finished task. A settler
 * (ReturnedTaskSettlement, driven by the liveness reconciler, a dormant wake
 * turn's end or the startup sweep) can record and deliver the same task first.
 * Delivery is not idempotent, so only the call that wins the compare-and-set
 * delivers; the loser leaves the recorded completion and the parent alone.
 */
export class RunnerTaskSettlement {
  constructor(private readonly ports: RunnerTaskSettlementPorts) {}

  /** True when this runner recorded and offered the completion; false when a settler already had. */
  async settle(jobId: string, taskIndex: number, result: AgentJobResult): Promise<boolean> {
    if (!await this.ports.recordTaskCompletionOnce(jobId, taskIndex, result)) return false;
    const job = await this.ports.getJob(jobId);
    if (job) await this.ports.deliver(job, [result], taskIndex, result.status === 'error' ? result.output : undefined);
    return true;
  }
}
