// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

/** The shared durable job/task status vocabulary for container and workspace retention. */
export class AgentTaskTerminalStatusRule {
  private static readonly TERMINAL_JOB_STATUSES: ReadonlySet<string> = new Set([
    'completed', 'stopped', 'failed', 'cancelled', 'canceled',
  ]);

  private static readonly TERMINAL_TASK_STATUSES: ReadonlySet<string> = new Set([
    'completed', 'error', 'stopped', 'failed', 'cancelled', 'canceled',
  ]);

  private static readonly WORKSPACE_TERMINAL_TASK_STATUSES: ReadonlySet<string> = new Set([
    'completed', 'blocked', 'error', 'stopped', 'lost', 'failed',
  ]);

  private static readonly REOPENABLE_TASK_STATUSES: ReadonlySet<string> = new Set(['completed', 'blocked']);
  private static readonly FAILED_JOB_STATUSES: ReadonlySet<string> = new Set(['failed', 'cancelled', 'canceled']);
  private static readonly FAILED_TASK_STATUSES: ReadonlySet<string> = new Set(['error', 'failed', 'cancelled', 'canceled']);

  isTerminalJobStatus(status: string): boolean {
    return AgentTaskTerminalStatusRule.TERMINAL_JOB_STATUSES.has(status);
  }

  /** A blocked worker return is terminal only when the durable job has itself ended. */
  isTerminalTaskStatus(jobStatus: string, taskStatus: string): boolean {
    return AgentTaskTerminalStatusRule.TERMINAL_TASK_STATUSES.has(taskStatus) ||
      (taskStatus === 'blocked' && this.isTerminalJobStatus(jobStatus));
  }

  /** Workspaces retain their existing wider terminal vocabulary, including lost and blocked. */
  isWorkspaceTerminalTaskStatus(status: string): boolean {
    return AgentTaskTerminalStatusRule.WORKSPACE_TERMINAL_TASK_STATUSES.has(status);
  }

  isWorkspaceReopenableTaskStatus(status: string): boolean {
    return AgentTaskTerminalStatusRule.REOPENABLE_TASK_STATUSES.has(status);
  }

  isCompleted(jobStatus: string, taskStatus: string): boolean {
    return jobStatus === 'completed' && taskStatus === 'completed';
  }

  isReturnedBlocked(jobStatus: string, taskStatus: string): boolean {
    return taskStatus === 'blocked' && this.isTerminalJobStatus(jobStatus);
  }

  isFailed(jobStatus: string, taskStatus: string): boolean {
    return AgentTaskTerminalStatusRule.FAILED_JOB_STATUSES.has(jobStatus) ||
      AgentTaskTerminalStatusRule.FAILED_TASK_STATUSES.has(taskStatus);
  }

  isStopped(jobStatus: string, taskStatus: string): boolean {
    return jobStatus === 'stopped' || taskStatus === 'stopped';
  }
}
