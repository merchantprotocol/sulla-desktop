// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

export interface AgentTaskTabOpenTarget {
  jobId?: string;
  taskIndex?: number;
  threadId?: string;
  parentThreadId?: string;
}

export interface AgentTaskTabThreadReference {
  jobId?: string;
  taskIndex?: number;
  parentThreadId?: string | null;
  /** A retained graph conversation whose operational job row has expired. */
  threadId?: string;
  agentId?: string;
  title?: string;
}

export interface AgentTaskTabOpenIpc {
  invoke(channel: string, ...args: unknown[]): Promise<unknown>;
}

/** Sends every renderer entry point through the same view-only job-tab IPC. */
export class AgentTaskTabOpenClient {
  constructor(private readonly ipc: AgentTaskTabOpenIpc) {}

  async open(target: AgentTaskTabOpenTarget): Promise<boolean> {
    try {
      if (target.jobId && Number.isInteger(target.taskIndex) && (target.taskIndex ?? -1) >= 0) {
        return this.openTask(target.jobId, target.taskIndex!, target.parentThreadId ?? '');
      }
      if (!target.threadId) return false;

      const reference = await this.ipc.invoke('agents:task-for-thread', target.threadId) as AgentTaskTabThreadReference | null;
      if (reference?.jobId && Number.isInteger(reference.taskIndex) && reference.taskIndex! >= 0) {
        return this.openTask(reference.jobId, reference.taskIndex!, reference.parentThreadId ?? '');
      }
      if (!reference?.threadId || !reference.agentId) return false;
      return await this.ipc.invoke('agents:open-thread-in-tab', reference.threadId, reference.agentId, reference.title ?? '') === true;
    } catch {
      return false;
    }
  }

  private async openTask(jobId: string, taskIndex: number, parentThreadId: string): Promise<boolean> {
    try {
      return await this.ipc.invoke('agents:open-job-in-tab', jobId, parentThreadId, taskIndex) === true;
    } catch {
      return false;
    }
  }
}
