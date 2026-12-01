// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentJob } from '../tools/agents/jobRegistry';

export interface AgentTaskTabOpenPorts {
  /** Must be a read-only lookup; opening a transcript cannot write job state. */
  getJob(jobId: string): Promise<AgentJob | undefined>;
  openHiddenTaskTab(job: AgentJob, taskIndex: number, focus: boolean): boolean | Promise<boolean>;
}

/** Human-authorized view open for any durable task thread; never promotes or restarts it. */
export class AgentTaskTabOpenService {
  private readonly opening = new Map<string, Promise<boolean>>();

  constructor(private readonly ports: AgentTaskTabOpenPorts) {}

  open(jobId: string, taskIndex: number): Promise<boolean> {
    if (!jobId || !Number.isInteger(taskIndex) || taskIndex < 0) return Promise.resolve(false);
    const contractId = `${ jobId }#${ taskIndex }`;
    const existing = this.opening.get(contractId);
    if (existing) return existing;

    const pending = Promise.resolve().then(async() => {
      const job = await this.ports.getJob(jobId);
      if (!job?.tasks[taskIndex]?.threadId) return false;
      return await this.ports.openHiddenTaskTab(job, taskIndex, true);
    });
    this.opening.set(contractId, pending);
    void pending.finally(() => {
      if (this.opening.get(contractId) === pending) this.opening.delete(contractId);
    }).catch(() => undefined);
    return pending;
  }
}
