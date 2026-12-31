// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * One delivery path for every delegation result, hidden or tabbed: the same
 * wake message into the parent's graph, the same proactive card, and the same
 * "delivered" mark once the wake went out. Undelivered completions stay
 * pending in agent_jobs and AgentCompletionRecoveryService re-sends them.
 */

import { getWebSocketClientService } from '../../services/WebSocketClientService';
import { enqueueAgentCompletion, type AgentTerminalNotice } from '../../services/AgentCompletionInbox';
import { OrphanedChildResultService, type OrphanedChildJobStore } from '../../services/OrphanedChildResultService';
import { OrphanedChildRerouter } from '../../services/OrphanedChildRerouter';
import { contractResultOutput, contractReturnStatus, normalizeContract } from './contract';
import { AgentResultCardBuilder, subconsciousResultModel } from '../../services/agentResults/AgentResultCardBuilder';
import { CompletionKey } from '../../app/Services/CompletionKey';
import type { RemoteParentCompletionRouter } from '../../app/Services/remoteJobs/RemoteParentCompletionRouter';

import type { AgentResultCardData } from '../../../shared/agentResults/AgentResultCard';

import type { AgentJob, AgentJobResult, AgentJobTask } from './jobRegistry';

/** A returned contract as the job result the parent reads. */
export function returnedJobResult(task: AgentJobTask, label: string, threadId: string): AgentJobResult {
  const contract = task.contract ?? normalizeContract(undefined);
  const status = contractReturnStatus(contract, task.result);
  return {
    label,
    status:   status === 'failed' ? 'error' : status,
    output:   contractResultOutput(contract, task.result, task.summary),
    threadId,
    contract: contract.name,
    result:   task.result,
  };
}

/** One result as the orchestrator reads it. */
export function formatJobResult(r: AgentJobResult): string {
  const contract = r.contract && r.contract !== 'result' ? ` · contract ${ r.contract }` : '';
  return `### ${ r.label } [${ r.status.toUpperCase() }]${ contract }\n${ r.output }`;
}

/** Format the finished job as an orchestrator-facing input message. */
export function buildWakeContent(
  jobId: string,
  results: AgentJobResult[],
  failureReason?: string,
  terminal?: AgentTerminalNotice,
): string {
  if (terminal?.status === 'stopped') {
    const stoppedBy = terminal.stoppedBy === 'human'
      ? 'human'
      : terminal.stoppedBy && 'agentId' in terminal.stoppedBy
        ? terminal.stoppedBy.agentId
        : terminal.stoppedBy?.system ?? 'unknown';
    return `[sub-agent job ${ jobId } STOPPED by ${ stoppedBy }: ${ terminal.reason }]\n\n` +
      'The task was intentionally stopped before returning a result. Decide whether to relaunch or continue without it.';
  }
  if (terminal?.status === 'failed') failureReason = terminal.reason;
  if (failureReason) {
    return `[sub-agent job ${ jobId } FAILED] ${ failureReason }\n\n` +
      (failureReason.startsWith('orphaned child result:') && results.length
        ? 'The manager failed, but these child results were recovered and routed to you:\n\n' + results.map(formatJobResult).join('\n\n---\n\n')
        : 'Your background sub-agent(s) errored before returning results. Decide how to proceed (retry, adjust, or report back).');
  }

  const formatted = results.map(formatJobResult).join('\n\n---\n\n');

  return `[sub-agent job ${ jobId } complete — ${ results.length } result(s)]\n\n` +
    'These are the results returned by the sub-agent(s) you launched. ' +
    'Continue your orchestration using them (do NOT call check_agent_jobs for this job — the results are below). ' +
    'The user already sees a result card in the chat with each agent\'s outcome, so do not restate it: ' +
    'reply only with your judgment, a decision you need from them, or the next step.\n\n' +
    formatted;
}

// ─── Parent-graph wake ───────────────────────────────────────────
// Re-enters the orchestrator's own graph loop with the finished sub-agent
// results as input. The proactive card (below) is display-only — the
// MessageDispatcher 'proactive' handler pushes it to the message list WITHOUT
// calling graph.execute(), so on its own it never wakes the orchestrator.
//
// This sends a `user_message` on the parent channel + thread, which loops back
// through getWebSocketClientService() into BackendGraphWebSocketService and
// runs a fresh turn on the SAME thread (the exact primitive the inter-agent
// `<channel:x wake>` tag uses).
//
// No-op when there is no parent thread to resume (falls back to card-only).
export async function wakeParentGraph(
  parentChannel: string,
  parentThreadId: string | undefined,
  jobId: string,
  results: AgentJobResult[],
  failureReason?: string,
  taskIndex = 0,
  terminal?: AgentTerminalNotice,
  options: { acceptedResult?: boolean; queuedAtMs?: number; detachedFromParentJob?: boolean; notice?: string } = {},
): Promise<boolean> {
  if (!parentThreadId) return false;

  return enqueueAgentCompletion(parentChannel, parentThreadId, {
    jobId, taskIndex, inputProducerId: CompletionKey.inputProducerId({ jobId, taskIndex }),
    results, failureReason, terminal, acceptedResult: options.acceptedResult, queuedAtMs: options.queuedAtMs, notice: options.notice,
    ...(options.detachedFromParentJob ? { detachedFromParentJob: true } : {}),
  });
}

// ─── Proactive completion card ───────────────────────────────────
// A user-facing heads-up in the parent chat that delegated work settled. The
// parent graph is woken separately with the full results.
export async function emitProactiveCompletion(
  parentChannel: string,
  jobId: string,
  results: AgentJobResult[],
  failureReason?: string,
  parentThreadId?: string,
  terminal?: AgentTerminalNotice,
  card?: AgentResultCardData,
  taskFailureNotice?: string,
): Promise<void> {
  try {
    const ws = getWebSocketClientService();

    let headline: string;
    let body: string;
    if (terminal?.status === 'stopped') {
      const stoppedBy = terminal.stoppedBy === 'human'
        ? 'human'
        : terminal.stoppedBy && 'agentId' in terminal.stoppedBy
          ? terminal.stoppedBy.agentId
          : terminal.stoppedBy?.system ?? 'unknown';
      headline = 'Background agent stopped';
      body = `Job ${ jobId } was stopped by ${ stoppedBy }: ${ terminal.reason.slice(0, 200) }`;
    } else if (taskFailureNotice) {
      headline = 'Background task failed — sibling tasks remain open';
      body = taskFailureNotice;
    } else if (failureReason) {
      headline = 'Background agents failed';
      body = `Job ${ jobId } errored: ${ failureReason.slice(0, 200) }`;
    } else {
      const done = results.filter(r => r.status === 'completed').length;
      const blocked = results.filter(r => r.status === 'blocked').length;
      const errored = results.filter(r => r.status === 'error').length;
      const stopped = results.filter(r => r.status === 'stopped').length;
      const labels = results.map(r => r.label).slice(0, 3).join(', ');
      headline = errored > 0 || blocked > 0 || stopped > 0
        ? `Background agents finished — ${ done } done, ${ blocked } blocked, ${ errored } failed, ${ stopped } stopped`
        : `Background agents finished — ${ done }/${ results.length } complete`;
      body = results.length === 1
        ? `Task "${ results[0].label }" is ready. Check \`check_agent_jobs("${ jobId }")\` for the full result.`
        : `Tasks: ${ labels }${ results.length > 3 ? `, +${ results.length - 3 } more` : '' }. Check \`check_agent_jobs("${ jobId }")\` for results.`;
    }

    ws.send(parentChannel, {
      type: 'chat_message',
      data: {
        ...(parentThreadId ? { threadId: parentThreadId } : {}),
        kind: 'proactive',
        agentReporting: 'brief',
        role: 'assistant',
        headline,
        body,
        content: body,
        ...(card?.items.length ? { result: card } : {}),
      },
    });
  } catch (e) {
    console.warn('[jobDelivery] proactive emit failed:', e);
  }
}

/**
 * Card + wake for a settled job, then the durable delivered mark. Returns
 * whether the wake went out; a false return leaves the completion pending
 * for the recovery pass.
 */
/** The single classifier/emitter used by live settlement and recovery. */
export class JobCompletionDelivery {
  private readonly orphanedChildResults: OrphanedChildResultService;
  private readonly orphanedChildRerouter: OrphanedChildRerouter;
  private remoteParentRouter?: RemoteParentCompletionRouter;

  constructor(jobs: OrphanedChildJobStore, private readonly cards = new AgentResultCardBuilder(subconsciousResultModel)) {
    this.orphanedChildResults = new OrphanedChildResultService(jobs);
    this.orphanedChildRerouter = new OrphanedChildRerouter();
  }

  registerRemoteParentRouter(router: RemoteParentCompletionRouter): void {
    this.remoteParentRouter = router;
  }

  private terminalNotice(job: AgentJob, taskIndex: number, failureReason?: string): AgentTerminalNotice | undefined {
    const task = taskIndex >= 0 ? job.tasks[taskIndex] : undefined;
    if (task?.status === 'stopped' || job.status === 'stopped') {
      return {
        status: 'stopped',
        stoppedBy: task?.stoppedBy ?? job.stoppedBy,
        reason: task?.stopReason ?? job.stopReason ?? 'no reason recorded',
      };
    }
    return failureReason ? { status: 'failed', reason: failureReason } : undefined;
  }

  private taskFailureNotice(job: AgentJob, taskIndex: number, results: AgentJobResult[], failureReason?: string): string | undefined {
    const hasOpenSibling = job.tasks.some((sibling, index) => index !== taskIndex && (
      ['queued', 'running', 'parked'].includes(sibling.status) ||
      (sibling.status === 'blocked' && !sibling.returnedAt && !sibling.finishedAt)
    ));
    if (taskIndex < 0 || !hasOpenSibling) return undefined;
    const reason = results.find(result => result.status === 'error')?.output ?? failureReason;
    if (!reason) return undefined;
    return `[sub-agent task ${ taskIndex } of job ${ job.jobId } failed] ${ reason }\n\n` +
      `The job remains ${ job.status } while sibling task(s) remain open. Check agents/check_agent_jobs for the current per-task status.`;
  }

  async deliver(job: AgentJob, results: AgentJobResult[], taskIndex = 0, failureReason?: string): Promise<boolean> {
    const task = job.tasks[taskIndex];
    const isAcceptedReturn = task?.returnedAt !== undefined;
    const deliveryResults = isAcceptedReturn
      ? [task.acceptedResult ?? returnedJobResult(task, task.label || task.agentId, task.threadId ?? '')]
      : results;
    // A post-return provider/runner error cannot replace the first accepted contract.
    const deliveryFailureReason = isAcceptedReturn ? undefined : failureReason;
    const taskFailureNotice = this.taskFailureNotice(job, taskIndex, deliveryResults, deliveryFailureReason);
    const jobFailureReason = taskFailureNotice ? undefined : deliveryFailureReason;
    // A task stop captured a durable lifecycle outbox entry before aborting.
    // Keep any late result in agent_jobs, but let that stop notice own the
    // parent wake instead of racing the ordinary completion handoff.
    if (task?.parentLifecycleWakeOwner === 'lifecycle') return true;
    const terminal = this.terminalNotice(job, taskIndex, jobFailureReason);
    // Intentional stops are audit state, not completions. Never notify or wake
    // the parent; the repository marks them consumed before runtime abort.
    if (terminal?.status === 'stopped' && terminal.stoppedBy) return true;
    // A remote parent is not a local graph/WS destination. One router owns both
    // normal settlement and recovery identity; persisted link sends complete it.
    const remoteDelivery = await this.remoteParentRouter?.deliver(job, deliveryResults, taskIndex, jobFailureReason);
    if (remoteDelivery !== undefined) return remoteDelivery;
    const orphan = await this.orphanedChildResults.capture(job, deliveryResults, taskIndex);
    if (orphan) {
      if (orphan.duplicate || !orphan.route) return true;
      const orphanResults = this.orphanedChildRerouter.results(orphan, deliveryResults);
      const orphanReason = `orphaned child result: job ${ job.jobId } settled after its manager became ${ orphan.notice.managerStatus }`;
      return wakeParentGraph(orphan.route.channel, orphan.route.threadId, job.jobId, orphanResults, orphanReason, taskIndex, terminal, {
        acceptedResult: isAcceptedReturn,
        queuedAtMs: task?.returnedAt,
      });
    }
    const channel = job.parentChannel || 'sulla-desktop';
    // Bounded (a few seconds at most) and never fatal: a plain card is the fallback.
    const card = deliveryResults.length && !jobFailureReason
      ? await this.cards.build(job, deliveryResults, taskIndex).catch(() => undefined)
      : undefined;
    await emitProactiveCompletion(channel, job.jobId, deliveryResults, jobFailureReason, job.parentThreadId, terminal, card, taskFailureNotice);
    return wakeParentGraph(channel, job.parentThreadId, job.jobId, deliveryResults, jobFailureReason, taskIndex, terminal, {
      acceptedResult: isAcceptedReturn,
      queuedAtMs: task?.returnedAt,
      detachedFromParentJob: job.parentJobDetached,
      notice: taskFailureNotice,
    });
  }

  /**
   * Offers a validated return_result value without waiting for its runner to
   * settle. The durable task return is written before this is called; the
   * parent inbox's job/task key coalesces this with later runner settlement.
   */
  async deliverAccepted(job: AgentJob, taskIndex: number): Promise<boolean> {
    const task = job.tasks[taskIndex];
    if (!task || task.returnedAt === undefined) return false;

    const remoteDelivery = await this.remoteParentRouter?.deliverAccepted(job, taskIndex);
    if (remoteDelivery !== undefined) return remoteDelivery;

    const result = task.acceptedResult ?? returnedJobResult(task, task.label || task.agentId, task.threadId ?? '');
    return wakeParentGraph(job.parentChannel || 'sulla-desktop', job.parentThreadId, job.jobId, [result], undefined, taskIndex, undefined, {
      acceptedResult: true,
      queuedAtMs: task.returnedAt,
      detachedFromParentJob: job.parentJobDetached,
    });
  }
}

/** Thin owner for the accepted-result seam; the service writes the winning payload before this handoff. */
export class AcceptedResultHandoff {
  constructor(private readonly delivery: Pick<JobCompletionDelivery, 'deliverAccepted'>) {}

  async deliver(job: AgentJob, taskIndex: number): Promise<boolean> {
    const task = job.tasks[taskIndex];
    if (!task || task.returnedAt === undefined) return false;
    try {
      return await this.delivery.deliverAccepted(job, taskIndex);
    } catch {
      // Acceptance is already durable; the recovery sweep will replay it if
      // the process failed before the parent inbox could be woken.
      console.warn(`[AcceptedResultHandoff] Immediate delivery failed for ${ job.jobId }#${ taskIndex }; durable replay will retry.`);
      return false;
    }
  }
}

/** Compatibility entry point for callers not yet constructed by the provider. */
export async function deliverJobCompletion(job: AgentJob, results: AgentJobResult[], taskIndex = 0, failureReason?: string): Promise<boolean> {
  const { agentJobProvider } = await import('../../app/Providers/AgentJobServiceProvider');
  return agentJobProvider.delivery.deliver(job, results, taskIndex, failureReason);
}
