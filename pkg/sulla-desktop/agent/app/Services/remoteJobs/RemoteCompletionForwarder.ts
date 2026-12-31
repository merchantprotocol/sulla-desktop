// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentJob, AgentJobResult } from '../../../tools/agents/jobRegistry';
import type { AgentJobRemoteLinkRepository } from './AgentJobRemoteLinkRepository';
import { MacLinkError } from '../../../../main/macLink/MacLinkContract';
import { RemoteJobEnvelopeId } from './RemoteJobEnvelopeId';
import type { RemoteJobEnvelopeSender } from './RemoteJobEnvelopeSender';
import { RemoteParentThreadId } from './RemoteParentThreadId';

export interface RemoteCompletionMarker {
  markTaskCompletionDelivered(jobId: string, taskIndex: number): Promise<void>;
  markTaskResultWithheld?(jobId: string, taskIndex: number, result: AgentJobResult): Promise<void>;
}

/** Serializes one durable task result into the remote parent's jobs channel. */
export class RemoteCompletionForwarder {
  private readonly parents = new RemoteParentThreadId();

  constructor(
    private readonly links: Pick<AgentJobRemoteLinkRepository, 'findByLocalTask'>,
    private readonly sender: RemoteJobEnvelopeSender,
    private readonly marker: RemoteCompletionMarker,
    private readonly ids: RemoteJobEnvelopeId = new RemoteJobEnvelopeId(),
    private readonly now: () => number = Date.now,
  ) {}

  async forward(job: AgentJob, taskIndex: number, result: AgentJobResult | undefined, failureReason?: string): Promise<boolean | undefined> {
    if (job.parentChannel !== 'remote') return undefined;
    const parent = this.parents.parse(job.parentThreadId);
    if (!parent || !job.tasks[taskIndex]) return false;
    const link = await this.links.findByLocalTask(job.jobId, taskIndex);
    if (!link || link.role !== 'executor' || link.peerDeviceId !== parent.deviceId) return false;

    const task = job.tasks[taskIndex];
    const output = result?.output ?? task.acceptedResult?.output ?? task.completion?.output ?? failureReason;
    const structuredResult = result?.result !== undefined
      ? result.result
      : task.acceptedResult?.result !== undefined
        ? task.acceptedResult.result
        : task.completion?.result !== undefined
          ? task.completion.result
          : task.result;
    const status = result?.status ?? task.acceptedResult?.status ?? task.completion?.status ?? (failureReason ? 'error' : task.status);
    const returnedAt = task.returnedAt ?? task.finishedAt ?? this.now();
    const body = {
      v: 1 as const,
      remoteJobId: job.jobId,
      taskIndex,
      status: this.resultStatus(status),
      summary: (task.summary?.trim() || output || '').slice(0, 8_000),
      // The wire codec chunks one payload field at a time; send either the structured
      // contract result or rendered output, never both, so large results stay lossless.
      ...(structuredResult !== undefined ? { result: structuredResult } : output !== undefined ? { output } : {}),
      returnedAt: new Date(returnedAt).toISOString(),
    };
    const envelopeId = this.ids.result(job.jobId, taskIndex);
    let persisted: boolean;
    try {
      persisted = await this.sender.send(link.peerDeviceId, 'job.result', body, { id: envelopeId });
    } catch (error) {
      if (!(error instanceof MacLinkError) || error.code !== 'secret_detected') throw error;
      const safeResult: AgentJobResult = {
        label: task.label,
        status: 'error',
        output: 'The result was withheld because it matched the credential safety guard.',
        threadId: task.threadId ?? '',
        contract: task.contract?.name ?? 'result',
      };
      await this.marker.markTaskResultWithheld?.(job.jobId, taskIndex, safeResult);
      persisted = await this.sender.send(link.peerDeviceId, 'job.result', {
        v: 1,
        remoteJobId: job.jobId,
        taskIndex,
        status: 'error',
        summary: 'Result withheld by the credential safety guard.',
        output: safeResult.output,
        returnedAt: new Date(returnedAt).toISOString(),
      }, { id: envelopeId });
    }
    if (persisted) await this.marker.markTaskCompletionDelivered(job.jobId, taskIndex);
    return persisted;
  }

  private resultStatus(value: unknown): 'completed' | 'blocked' | 'error' | 'stopped' {
    return value === 'completed' || value === 'blocked' || value === 'stopped' ? value : 'error';
  }
}
