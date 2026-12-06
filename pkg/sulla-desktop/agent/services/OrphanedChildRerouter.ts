// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentJobResult } from '../tools/agents/jobRegistry';
import type { OrphanedChildCapture, OrphanedTerminalManager } from './OrphanedChildResultService';

/** Builds a parent-facing result annotated with the terminal manager path it bypassed. */
export class OrphanedChildRerouter {
  results(capture: OrphanedChildCapture, results: AgentJobResult[]): AgentJobResult[] {
    const managers = capture.terminalManagers?.length ? capture.terminalManagers : [this.fallbackManager(capture)];
    const context = managers.map(manager => this.formatManager(manager)).join('; then past ');
    const header = `orphaned from ${ context }`;
    return results.map(result => ({ ...result, output: `[${ header }]\n\n${ result.output }` }));
  }

  private fallbackManager(capture: OrphanedChildCapture): OrphanedTerminalManager {
    return {
      job: capture.manager,
      taskIndex: capture.managerTaskIndex,
      jobStatus: capture.manager.status,
      taskStatus: capture.manager.tasks[capture.managerTaskIndex]?.status ?? capture.notice.managerTaskStatus ?? 'error',
    };
  }

  private formatManager(manager: OrphanedTerminalManager): string {
    const task = manager.job.tasks[manager.taskIndex];
    const reason = task?.completion?.output ?? manager.job.error ?? manager.job.stopReason ?? manager.taskStatus;
    const lastCheckIn = task?.waitReason ? `; last check-in: ${ task.waitReason }` : '';
    const failed = manager.jobStatus === 'failed' || manager.jobStatus === 'stopped' ||
      manager.taskStatus === 'error' || manager.taskStatus === 'stopped';
    const kind = failed ? 'failed manager' : 'terminal manager';
    const status = failed ? '' : ` (${ manager.taskStatus })`;
    return `${ kind } ${ manager.job.jobId }#${ manager.taskIndex }${ status }: ${ reason }${ lastCheckIn }`;
  }
}
