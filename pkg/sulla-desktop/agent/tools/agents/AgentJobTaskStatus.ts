// SPDX-License-Identifier: GPL-2.0-or-later

export const AGENT_JOB_TASK_STATUSES = ['queued', 'running', 'parked', 'lost', 'completed', 'blocked', 'error', 'stopped'] as const;
export type AgentJobTaskStatus = typeof AGENT_JOB_TASK_STATUSES[number];
