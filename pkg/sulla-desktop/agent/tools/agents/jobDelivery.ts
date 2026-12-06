// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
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
import type { PendingCompletion } from '../../app/Services/AgentCompletionInboxService';
import { OrphanedChildResultService, type OrphanedChildCapture, type OrphanedChildJobStore, type OrphanedTerminalManager } from '../../services/OrphanedChildResultService';
import { OrphanedChildRerouter } from '../../services/OrphanedChildRerouter';
import { contractResultOutput, contractReturnStatus, normalizeContract } from './contract';
import { AgentResultCardBuilder, subconsciousResultModel } from '../../services/agentResults/AgentResultCardBuilder';

import type { AgentResultCardData } from '../../../shared/agentResults/AgentResultCard';

import type { AgentJob, AgentJobResult, AgentJobTask } from './jobRegistry';

interface AcceptedCompletionRoute {
  channel: string;
  threadId: string;
  completion: PendingCompletion;
}

interface AcceptedCompletionQueue {
  enqueue(channel: string, threadId: string, completion: PendingCompletion): boolean;
}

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
  options: { acceptedResult?: boolean; queuedAtMs?: number } = {},
): Promise<boolean> {
  if (!parentThreadId) return false;

  return enqueueAgentCompletion(parentChannel, parentThreadId, {
    jobId, taskIndex, results, failureReason, terminal, acceptedResult: options.acceptedResult, queuedAtMs: options.queuedAtMs,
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

  constructor(
    jobs: OrphanedChildJobStore,
    private readonly cards = new AgentResultCardBuilder(subconsciousResultModel),
    private readonly completionQueue: AcceptedCompletionQueue = { enqueue: enqueueAgentCompletion },
  ) {
    this.orphanedChildResults = new OrphanedChildResultService(jobs);
    this.orphanedChildRerouter = new OrphanedChildRerouter();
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

  async deliver(job: AgentJob, results: AgentJobResult[], taskIndex = 0, failureReason?: string): Promise<boolean> {
    const task = job.tasks[taskIndex];
    const isAcceptedReturn = task?.returnedAt !== undefined;
    const deliveryResults = isAcceptedReturn
      ? [task.acceptedResult ?? returnedJobResult(task, task.label || task.agentId, task.threadId ?? '')]
      : results;
    // A post-return provider/runner error cannot replace the first accepted contract.
    const deliveryFailureReason = isAcceptedReturn ? undefined : failureReason;
    // A task stop captured a durable lifecycle outbox entry before aborting.
    // Keep any late result in agent_jobs, but let that stop notice own the
    // parent wake instead of racing the ordinary completion handoff.
    if (task?.parentLifecycleWakeOwner === 'lifecycle') return true;
    const terminal = this.terminalNotice(job, taskIndex, deliveryFailureReason);
    // Intentional stops are audit state, not completions. Never notify or wake
    // the parent; the repository marks them consumed before runtime abort.
    if (terminal?.status === 'stopped' && terminal.stoppedBy) return true;
    const routing = await this.orphanedChildResults.resolve(job, deliveryResults, taskIndex);
    if (routing.kind === 'unavailable') return false;
    if (routing.capture) {
      const orphanResults = this.orphanedChildRerouter.results(routing.capture, deliveryResults);
      const orphanReason = this.orphanFailureReason(job, routing.capture);
      return wakeParentGraph(routing.route.channel, routing.route.threadId, job.jobId, orphanResults, orphanReason, taskIndex, terminal, {
        acceptedResult: isAcceptedReturn,
        queuedAtMs: task?.returnedAt,
      });
    }
    const { channel, threadId } = routing.route;
    // Bounded (a few seconds at most) and never fatal: a plain card is the fallback.
    const card = deliveryResults.length && !deliveryFailureReason
      ? await this.cards.build(job, deliveryResults, taskIndex).catch(() => undefined)
      : undefined;
    await emitProactiveCompletion(channel, job.jobId, deliveryResults, deliveryFailureReason, threadId, terminal, card);
    return wakeParentGraph(channel, threadId, job.jobId, deliveryResults, deliveryFailureReason, taskIndex, terminal, {
      acceptedResult: isAcceptedReturn,
      queuedAtMs: task?.returnedAt,
    });
  }

  /**
   * Offers a validated return_result value without waiting for its runner to
   * settle. The durable task return is written before this is called; the
   * parent inbox's job/task key coalesces this with later runner settlement.
   */
  async deliverAccepted(job: AgentJob, taskIndex: number): Promise<boolean> {
    const route = await this.routeAccepted(job, taskIndex);
    if (!route) return false;
    return this.completionQueue.enqueue(route.channel, route.threadId, route.completion);
  }

  /** Resolves the durable accepted result to its live recipient for recovery and first delivery. */
  async routeAccepted(job: AgentJob, taskIndex: number, acceptedResult?: AgentJobResult): Promise<AcceptedCompletionRoute | undefined> {
    const task = job.tasks[taskIndex];
    if (!task || task.returnedAt === undefined) return undefined;

    const result = acceptedResult ?? task.acceptedResult ?? returnedJobResult(task, task.label || task.agentId, task.threadId ?? '');
    // Accepted returns use this fast path before runner settlement, but they
    // still need the same terminal-manager routing as ordinary completions.
    // Otherwise an already-finished manager receives the result instead of
    // its live ancestor, and later settlement is suppressed by inbox dedupe.
    const routing = await this.orphanedChildResults.resolve(job, [result], taskIndex);
    if (routing.kind === 'unavailable') return undefined;
    return {
      channel: routing.route.channel,
      threadId: routing.route.threadId,
      completion: {
        jobId: job.jobId,
        taskIndex,
        results: routing.capture ? this.orphanedChildRerouter.results(routing.capture, [result]) : [result],
        ...(routing.capture ? { failureReason: this.orphanFailureReason(job, routing.capture) } : {}),
        acceptedResult: true,
        queuedAtMs: task.returnedAt,
      },
    };
  }

  private orphanFailureReason(job: AgentJob, capture: OrphanedChildCapture): string {
    const managers: OrphanedTerminalManager[] = capture.terminalManagers?.length ? capture.terminalManagers : [{
      job: capture.manager,
      taskIndex: capture.managerTaskIndex,
      jobStatus: capture.manager.status,
      taskStatus: capture.notice.managerTaskStatus ?? 'error',
    }];
    const path = managers.map(manager => `${ manager.job.jobId }#${ manager.taskIndex } (${ manager.jobStatus}/${ manager.taskStatus })`).join(' -> ');
    return `orphaned child result: job ${ job.jobId } routed past terminal manager path ${ path }`;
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
