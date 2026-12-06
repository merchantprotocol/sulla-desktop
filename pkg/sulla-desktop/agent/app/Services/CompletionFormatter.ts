// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { Service } from '@sulla/foundation';
import type { PendingCompletion } from './AgentCompletionInboxService';

export const COMPLETION_RESULT_LIMIT = 8_000;

export class CompletionFormatter extends Service {
  constructor(private readonly resultLimit: number) {
    super();
  }

  format(entries: PendingCompletion[]): string {
    return entries.map(entry => {
      const content = entry.acceptedResult
        ? this.buildWakeContent(entry)
        : entry.noticeKind === 'stall' && entry.stall?.hungTool
        ? `[Tool still running in ${ entry.stall.label ?? entry.stall.childThread } (job ${ entry.jobId } task ${ entry.taskIndex })] ${ entry.stall.hungTool }, with no other activity. The agent is waiting on that tool, not dead. Check whether the tool is hung before deciding what to do.`
        : entry.noticeKind === 'stall' && entry.stall
        ? `[No progress from ${ entry.stall.label ?? entry.stall.childThread } (job ${ entry.jobId } task ${ entry.taskIndex })] No recent activity and the runtime is not confirmed alive. This does not mean the task has failed or stopped. Check its status before deciding what to do.`
        : entry.notice ?? this.buildWakeContent(entry);
      if (content.length <= this.resultLimit) return content;
      return `${ content.slice(0, this.resultLimit) }\n\n[Result truncated. Use agents/check_agent_jobs for the full text of ${ entry.jobId }.]`;
    }).join('\n\n==========\n\n');
  }

  private buildWakeContent(entry: PendingCompletion): string {
    const failureReason = entry.terminal?.status === 'failed' ? entry.terminal.reason : entry.failureReason;
    const formatted = entry.results.map(result => {
      const contract = result.contract && result.contract !== 'result' ? ` · contract ${ result.contract }` : '';
      return `### ${ result.label } [${ result.status.toUpperCase() }]${ contract }\n${ result.output }`;
    }).join('\n\n---\n\n');
    if (entry.acceptedResult) {
      const audit = failureReason ? `[delivery audit context: ${ failureReason}]\n\n` : '';
      const deliveryNote = entry.notice?.split('\n\n', 1)[0];
      const notice = deliveryNote ? `${ deliveryNote }\n\n` : '';
      return `[sub-agent task ${ entry.taskIndex } contract accepted for job ${ entry.jobId }]\n\n` +
        'This is an individual child result; the runner and any sibling tasks continue on their existing lifecycle.\n\n' +
        formatted + (notice || audit ? `\n\n${ notice }${ audit }` : '');
    }
    if (entry.terminal?.status === 'stopped') {
      const stoppedBy = entry.terminal.stoppedBy === 'human'
        ? 'human'
        : entry.terminal.stoppedBy && 'agentId' in entry.terminal.stoppedBy
          ? entry.terminal.stoppedBy.agentId
          : entry.terminal.stoppedBy?.system ?? 'unknown';
      return `[sub-agent job ${ entry.jobId } STOPPED by ${ stoppedBy }: ${ entry.terminal.reason }]\n\n` +
        'The task was intentionally stopped before returning a result. Decide whether to relaunch or continue without it.';
    }
    if (failureReason) {
      return `[sub-agent job ${ entry.jobId } FAILED] ${ failureReason }\n\n` +
        'Your background sub-agent(s) errored before returning results. Decide how to proceed (retry, adjust, or report back).';
    }
    return `[sub-agent job ${ entry.jobId } complete — ${ entry.results.length } result(s)]\n\n` +
      'These are the results returned by the sub-agent(s) you launched. ' +
      'Continue your orchestration using them (do NOT call check_agent_jobs for this job — the results are below):\n\n' +
      formatted;
  }
}
