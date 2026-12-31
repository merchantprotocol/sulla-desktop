// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentJobTaskTarget } from '../../../database/models/AgentJobMessagingModel';
import type { RemoteJobMessageStore } from '../../Repositories/RemoteJobMessageIngressRepository';
import type { RemoteJobMessageRouter } from './RemoteJobExecutor';
import { RemoteJobEnvelopeId } from './RemoteJobEnvelopeId';

export interface RemoteJobMessageTargets {
  targetsForJob(jobId: string, taskIndex?: number): Promise<AgentJobTaskTarget[]>;
}

/** Routes a persisted message by id; replays must be safe and deduplicated by messageId. */
export interface RemoteQueuedMessageRoute {
  routeQueuedMessage(input: { jobId: string; taskIndex: number; messageId: string; text: string; fromLabel: string }): Promise<void>;
}

/** Idempotent E-side ingress: persist first, then invoke the local queue/wake route by the stored id. */
export class RemoteJobMessageIngress implements RemoteJobMessageRouter {
  constructor(
    private readonly messages: RemoteJobMessageStore,
    private readonly targets: RemoteJobMessageTargets,
    private readonly localRoute: RemoteQueuedMessageRoute,
    private readonly ids = new RemoteJobEnvelopeId(),
  ) {}

  async route(input: { jobId: string; taskIndex?: number; messageId: string; text: string; fromLabel: string }): Promise<void> {
    const targets = await this.targets.targetsForJob(input.jobId, input.taskIndex);
    for (const target of targets) {
      // Remote executor jobs are normally one task. When a wire message broadcasts to a multi-task job,
      // derive a stable per-task key; a task-specific wire message keeps its inbound id exactly.
      const messageId = input.taskIndex === undefined && targets.length > 1
        ? this.ids.create(`${ input.messageId }:task:${ target.taskIndex }`)
        : input.messageId;
      const stored = await this.messages.insertOrGet({
        messageId,
        jobId: target.jobId,
        taskIndex: target.taskIndex,
        text: input.text,
      });
      if (!stored) continue;
      // TODO(manager): bind this port to send_job_message.ts's routeQueuedJobMessage export at composition time.
      // Calling sendJobMessage here would persist a second row with a new random id.
      await this.localRoute.routeQueuedMessage({
        jobId: stored.jobId,
        taskIndex: stored.taskIndex,
        messageId: stored.id,
        text: stored.message,
        fromLabel: input.fromLabel,
      });
    }
  }
}
