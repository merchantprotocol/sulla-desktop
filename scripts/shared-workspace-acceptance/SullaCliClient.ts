// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { WorkspaceGuestCommands } from '../../pkg/sulla-desktop/agent/services/workspaces/SharedWorkspaceTypes';

const JOB_ID = /agent-job-\d+-\d+/;
const TERMINAL_STATUSES: readonly string[] = Object.freeze(['completed', 'failed', 'stopped', 'cancelled', 'canceled', 'error', 'aborted']);

export interface JobTaskState { taskIndex: number; lifecycleStatus: string; status: string }
export interface JobState { jobId: string; status: string; terminal: boolean; tasks: JobTaskState[] }

/**
 * The `sulla` CLI (Sulla tool API) as the harness uses it: payloads go on
 * stdin so prompts with quotes never break a shell, and `result` strings are
 * parsed when they hold JSON.
 */
export class SullaCliClient {
  constructor(private readonly guest: WorkspaceGuestCommands, private readonly binary = 'sulla', private readonly timeoutMs = 120_000) {}

  async call(tool: string, payload: unknown): Promise<unknown> {
    const raw = await this.guest.run([this.binary, tool, '-'], JSON.stringify(payload), this.timeoutMs);
    let envelope: { success?: boolean; result?: unknown; error?: { message?: string } | string };
    try {
      envelope = JSON.parse(raw);
    } catch {
      throw new Error(`sulla ${ tool } returned non-JSON output: ${ raw.slice(0, 300) }`);
    }
    if (envelope.success === false) {
      const message = typeof envelope.error === 'string' ? envelope.error : envelope.error?.message;
      throw new Error(`sulla ${ tool } failed: ${ (message ?? 'unknown error').slice(0, 600) }`);
    }
    if (typeof envelope.result !== 'string') return envelope.result;
    try {
      return JSON.parse(envelope.result);
    } catch {
      return envelope.result;
    }
  }

  /** Launches hidden async tasks (spawn_agent takes at most 10 per call) and returns the job id. */
  async spawnHidden(tasks: Record<string, unknown>[]): Promise<string> {
    if (!tasks.length || tasks.length > 10) throw new Error(`spawn_agent takes 1-10 tasks per call, got ${ tasks.length }`);
    const result = await this.call('meta/spawn_agent', { tasks, parallel: true, async: true });
    const jobId = (result && typeof result === 'object' ? (result as { jobId?: unknown }).jobId : undefined) ?? JSON.stringify(result).match(JOB_ID)?.[0];
    if (typeof jobId !== 'string' || !JOB_ID.test(jobId)) throw new Error(`spawn_agent returned no jobId: ${ JSON.stringify(result).slice(0, 300) }`);
    return jobId;
  }

  async job(jobId: string): Promise<JobState> {
    const result = await this.call('agents/check_agent_jobs', { jobId }) as { status?: string; tasks?: { taskIndex?: number; lifecycleStatus?: string; status?: string }[] };
    const status = String(result?.status ?? 'unknown');
    return {
      jobId,
      status,
      terminal: TERMINAL_STATUSES.includes(status),
      tasks:    (result?.tasks ?? []).map((task, index) => ({
        taskIndex:       task.taskIndex ?? index,
        lifecycleStatus: String(task.lifecycleStatus ?? task.status ?? 'unknown'),
        status:          String(task.status ?? 'unknown'),
      })),
    };
  }

  async stop(jobId: string): Promise<void> {
    await this.call('agents/stop_agent_job', { jobId });
  }
}

/** True for a task that is running a turn right now (parked/queued/finished tasks are not load). */
export class ActiveTaskPolicy {
  isActive(task: JobTaskState): boolean {
    return task.lifecycleStatus === 'running' && !TERMINAL_STATUSES.includes(task.status);
  }

  isTerminal(job: JobState): boolean {
    return job.terminal || (job.tasks.length > 0 && job.tasks.every(task => TERMINAL_STATUSES.includes(task.lifecycleStatus) || TERMINAL_STATUSES.includes(task.status)));
  }
}
