// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentJobResult } from '../tools/agents/jobRegistry';
import type { OrphanedChildCapture, OrphanedTerminalManager } from './OrphanedChildResultService';
import { COMPLETION_RESULT_LIMIT } from '../app/Services/CompletionFormatter';

/** Builds a parent-facing result annotated with the terminal manager path it bypassed. */
export class OrphanedChildRerouter {
  private static readonly MAX_CONTEXT_CHARS = 2_000;
  private static readonly FORMATTER_ENVELOPE_CHARS = 320;

  constructor(private readonly resultLimit = COMPLETION_RESULT_LIMIT) {}

  results(capture: OrphanedChildCapture, results: AgentJobResult[]): AgentJobResult[] {
    const managers = capture.terminalManagers?.length ? capture.terminalManagers : [this.fallbackManager(capture)];
    const bodyLength = results.reduce((length, result) => length + result.output.length, 0);
    const headingsLength = results.reduce((length, result) => length + result.label.length + result.status.length + (result.contract?.length ?? 0) + 24, 0);
    const envelopeLength = OrphanedChildRerouter.FORMATTER_ENVELOPE_CHARS + capture.notice.childJobId.length +
      String(capture.notice.taskIndex).length + headingsLength;
    const contextBudget = Math.min(OrphanedChildRerouter.MAX_CONTEXT_CHARS,
      Math.max(0, this.resultLimit - bodyLength - envelopeLength - 8));
    const prefix = 'orphaned from ';
    const context = this.formatManagers(managers, Math.max(0, contextBudget - prefix.length));
    const annotation = context ? `\n\n[${ prefix }${ context }]` : '';

    // Keep the child result first. CompletionFormatter truncates from the end,
    // so manager diagnostics can be clipped without displacing accepted content.
    return results.map((result, index) => ({
      ...result,
      output: index === results.length - 1 ? `${ result.output }${ annotation }` : result.output,
    }));
  }

  private formatManagers(managers: OrphanedTerminalManager[], limit: number): string {
    let formatted = '';
    for (const manager of managers) {
      const separator = formatted ? '; then past ' : '';
      const available = limit - formatted.length - separator.length;
      if (available <= 0) break;
      const detail = this.formatManager(manager);
      formatted += separator + this.truncate(detail, available);
      if (detail.length > available) break;
    }
    return formatted;
  }

  private truncate(value: string, limit: number): string {
    if (value.length <= limit) return value;
    if (limit < 2) return value.slice(0, limit);
    return `${ value.slice(0, limit - 1) }…`;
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
    const reason = this.truncate(task?.completion?.output ?? manager.job.error ?? manager.job.stopReason ?? manager.taskStatus, 512);
    const lastCheckIn = task?.waitReason ? `; last check-in: ${ this.truncate(task.waitReason, 256) }` : '';
    const failed = manager.jobStatus === 'failed' || manager.jobStatus === 'stopped' ||
      manager.taskStatus === 'error' || manager.taskStatus === 'stopped';
    const kind = failed ? 'failed manager' : 'terminal manager';
    const status = failed ? '' : ` (${ manager.taskStatus })`;
    return `${ kind } ${ this.truncate(manager.job.jobId, 128) }#${ manager.taskIndex }${ status }: ${ reason }${ lastCheckIn }`;
  }
}
