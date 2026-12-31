// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentJobRemoteLink, AgentJobRemoteLinkRepository } from './AgentJobRemoteLinkRepository';
import type { AgentJob, AgentJobTask, CreateJobOptions } from '../../../tools/agents/jobRegistry';
import { MAX_SUBAGENT_DEPTH } from '../../../tools/agents/jobRegistry';
import type { AgentJobService } from '../AgentJobService';
import type { RemoteJobInboxProcessor } from './RemoteJobInboxProcessor';
import type { RemoteJobInboxRecord } from './RemoteJobInboxRepository';
import type { RemoteJobSpawnBody, RemoteJobMessageBody, RemoteJobAcceptedBody, RemoteJobRejectedBody } from './RemoteJobProtocol';
import { RemoteJobProtocol } from './RemoteJobProtocol';
import type { RemoteJobEnvelopeSender } from './RemoteJobEnvelopeSender';
import { RemoteJobEnvelopeId } from './RemoteJobEnvelopeId';
import { RemoteParentThreadId } from './RemoteParentThreadId';
import type { RemoteJobExecutorRepositoryPort } from './RemoteJobExecutorRepository';
import { RemoteJobPrincipal } from './RemoteJobPrincipal';
import type { RemoteJobStopHandler } from './RemoteJobStopHandler';
import { normalizeContract, assertContractSchema } from '../../../tools/agents/contract';

export interface RemoteTaskLaunchRequest {
  job: AgentJob;
  task: RemoteJobSpawnBody['task'];
  taskIndex: number;
  threadId: string;
  parentThreadId: string;
  parentDepth: number;
}

/** Must use HiddenTaskLauncher and hand off admission without awaiting runner/container completion. */
export interface RemoteTaskLaunchAdapter {
  launch(request: RemoteTaskLaunchRequest): Promise<void>;
}

export interface RemoteJobMessageRouter {
  /** Must persist by messageId with conflict-ignore semantics before using the local send_job_message wake route. */
  route(input: { jobId: string; taskIndex?: number; messageId: string; text: string; fromLabel: string }): Promise<void>;
}

export interface RemoteAgentResolver {
  findBySlug(slug: string): Promise<unknown>;
}

type RemoteJobStore = Pick<AgentJobService, 'createJob' | 'getJob' | 'updateJobTask' | 'failJob' | 'stopJobTask' | 'stopJobCascade'>;
type RemoteLinkStore = Pick<AgentJobRemoteLinkRepository, 'create' | 'findByRequest' | 'findByLocalTask' | 'listForPeer'>;

/** E-side inbox consumer. It persists idempotent identity before detached launch and scopes every command to its parent peer. */
export class RemoteJobExecutor {
  private readonly parents = new RemoteParentThreadId();
  private readonly ids = new RemoteJobEnvelopeId();
  private readonly launching = new Set<string>();
  private unregister: Array<() => void> = [];

  constructor(
    private readonly jobs: RemoteJobStore,
    private readonly links: RemoteLinkStore,
    private readonly executorRepository: RemoteJobExecutorRepositoryPort,
    private readonly launcher: RemoteTaskLaunchAdapter,
    private readonly messages: RemoteJobMessageRouter,
    private readonly stops: RemoteJobStopHandler,
    private readonly sender: RemoteJobEnvelopeSender,
    private readonly agentResolver: RemoteAgentResolver,
    private readonly now: () => number = Date.now,
    private readonly peerName: (deviceId: string) => string = deviceId => deviceId,
    private readonly isPeerPaired: (deviceId: string) => boolean = () => true,
  ) {}

  start(processor: RemoteJobInboxProcessor): void {
    if (this.unregister.length) return;
    this.unregister = [
      processor.register('job.spawn', record => this.handleSpawn(record)),
      processor.register('job.message', record => this.handleMessage(record)),
      processor.register('job.stop', record => this.stops.handle(record)),
    ];
    void this.recoverPendingLaunches().catch(error => {
      console.error('[RemoteJobExecutor] queued executor launch recovery failed:', error);
    });
  }

  stop(): void {
    for (const unregister of this.unregister.splice(0)) unregister();
    this.launching.clear();
  }

  /** Relaunches durable queued executor rows left between inbox ack and runner admission by a restart. */
  async recoverPendingLaunches(): Promise<void> {
    for (const pending of await this.executorRepository.pendingExecutorTasks()) {
      const job = await this.jobs.getJob(pending.jobId);
      const task = job?.tasks[pending.taskIndex];
      const parent = this.parents.parse(pending.parentThreadId);
      if (!job || !task || task.status !== 'queued' || !parent || parent.deviceId !== pending.peerDeviceId ||
        !this.isPeerPaired(parent.deviceId) || job.parentChannel !== 'remote' || job.parentThreadId !== pending.parentThreadId) continue;
      const body: RemoteJobSpawnBody = {
        v: 1,
        requestId: pending.requestId,
        parent: {
          deviceId: parent.deviceId,
          jobId: parent.jobId,
          taskIndex: parent.taskIndex,
          threadId: pending.parentThreadId,
          depth: Math.max(0, (Number(task.depth) || 1) - 1),
        },
        task: {
          taskIndex: pending.taskIndex,
          ...(task.agentId ? { agentId: task.agentId } : {}),
          ...(task.label ? { label: task.label } : {}),
          prompt: task.prompt,
          ...(task.contract ? { contract: task.contract } : {}),
          ...(task.model ? { model: task.model } : {}),
          ...(task.provider ? { provider: task.provider } : {}),
          ...(task.runLocation ? { runLocation: task.runLocation } : {}),
        },
      };
      this.scheduleLaunch(job, pending.taskIndex, body, pending.parentThreadId);
    }
  }

  private async handleSpawn(record: RemoteJobInboxRecord): Promise<void> {
    if (!RemoteJobProtocol.validate(record.type, record.body)) {
      const candidate = record.body && typeof record.body === 'object' && !Array.isArray(record.body)
        ? (record.body as Record<string, unknown>).requestId
        : undefined;
      if (typeof candidate === 'string' && candidate.length > 0 && candidate.length <= 256) {
        await this.reject(record.peerDeviceId, candidate, 'invalid_request', 'The remote spawn request is malformed.');
      }
      return;
    }
    const body = record.body as RemoteJobSpawnBody;
    if (body.parent.deviceId !== record.peerDeviceId) {
      console.warn('[RemoteJobExecutor] dropped spawn whose parent device did not match its authenticated sender.');
      return;
    }
    const parentThreadId = this.parents.create({ deviceId: body.parent.deviceId, jobId: body.parent.jobId, taskIndex: body.parent.taskIndex });
    const existing = await this.links.findByRequest(record.peerDeviceId, body.requestId);
    const stoppedBeforeLaunch = await this.executorRepository.hasStopTombstone(record.peerDeviceId, body.requestId);
    if (existing) {
      const job = await this.jobs.getJob(existing.localJobId);
      if (!job || !this.matchesParent(job, existing.parentThreadId, record.peerDeviceId)) return;
      const task = job.tasks[existing.localTaskIndex];
      if (stoppedBeforeLaunch && task?.status === 'queued') {
        await this.stops.stopUnlaunched(record.peerDeviceId, body.requestId, existing, job);
        await this.reject(record.peerDeviceId, body.requestId, 'stopped', 'This remote spawn was stopped before it launched.');
        return;
      }
      if (task?.status === 'stopped') {
        await this.reject(record.peerDeviceId, body.requestId, 'stopped', 'This remote spawn was stopped before it launched.');
        return;
      }
      await this.accept(record.peerDeviceId, body.requestId, job, existing.localTaskIndex);
      this.scheduleLaunch(job, existing.localTaskIndex, body, parentThreadId);
      return;
    }
    if (stoppedBeforeLaunch) {
      await this.reject(record.peerDeviceId, body.requestId, 'stopped', 'This remote spawn was stopped before it launched.');
      return;
    }
    if (body.parent.depth >= MAX_SUBAGENT_DEPTH) {
      await this.reject(record.peerDeviceId, body.requestId, 'depth_limit', `Maximum sub-agent depth ${ MAX_SUBAGENT_DEPTH } reached.`);
      return;
    }
    if (body.task.agentId && !await this.agentResolver.findBySlug(body.task.agentId)) {
      await this.reject(record.peerDeviceId, body.requestId, 'unknown_agent', `Agent "${ body.task.agentId }" is not available on the executor Mac.`);
      return;
    }
    try { assertContractSchema(normalizeContract(body.task.contract)) }
    catch { await this.reject(record.peerDeviceId, body.requestId, 'invalid_contract', 'The supplied return contract is invalid.'); return; }

    const priorJobId = await this.executorRepository.findJobIdForRequest(parentThreadId, body.requestId);
    let job = priorJobId ? await this.jobs.getJob(priorJobId) : undefined;
    if (!job) job = await this.jobs.createJob([this.task(body)], 'remote', parentThreadId, this.jobOptions(record.peerDeviceId));
    const taskIndex = 0;
    const link = await this.links.create({
      localJobId: job.jobId,
      localTaskIndex: taskIndex,
      role: 'executor',
      peerDeviceId: record.peerDeviceId,
      peerDeviceName: this.peerName(record.peerDeviceId),
      remoteJobId: body.parent.jobId,
      remoteTaskIndex: body.parent.taskIndex,
      requestId: body.requestId,
      parentThreadId,
      linkState: 'down',
    });

    // A stop may have entered the urgent lane while createJob was being persisted.
    if (await this.executorRepository.hasStopTombstone(record.peerDeviceId, body.requestId)) {
      await this.stops.stopUnlaunched(record.peerDeviceId, body.requestId, link, job);
      await this.reject(record.peerDeviceId, body.requestId, 'stopped', 'This remote spawn was stopped before it launched.');
      return;
    }
    await this.accept(record.peerDeviceId, body.requestId, job, taskIndex);
    this.scheduleLaunch(job, taskIndex, body, parentThreadId);
  }

  private async handleMessage(record: RemoteJobInboxRecord): Promise<void> {
    if (!RemoteJobProtocol.validate(record.type, record.body)) return;
    const body = record.body as RemoteJobMessageBody;
    const candidates = await this.links.listForPeer(record.peerDeviceId);
    const candidatesForJob = candidates.filter(link => link.role === 'executor' && link.localJobId === body.remoteJobId &&
      (body.taskIndex === undefined || link.localTaskIndex === body.taskIndex));
    const links: AgentJobRemoteLink[] = [];
    for (const link of candidatesForJob) {
      const job = await this.jobs.getJob(link.localJobId);
      const parent = this.parents.parse(job?.parentThreadId);
      if (job?.parentChannel === 'remote' && parent?.deviceId === record.peerDeviceId &&
        new RemoteJobPrincipal(link.peerDeviceId).authorizes(link, record.peerDeviceId)) links.push(link);
    }
    if (!links.length) {
      console.warn('[RemoteJobExecutor] dropped message for a job without a matching remote parent.');
      return;
    }
    await this.messages.route({
      jobId: body.remoteJobId,
      ...(body.taskIndex !== undefined ? { taskIndex: body.taskIndex } : {}),
      messageId: body.messageId,
      text: body.text,
      fromLabel: body.fromLabel,
    });
  }

  private task(body: RemoteJobSpawnBody): AgentJobTask {
    const taskIndex = 0;
    const threadId = `remote-agent-${ body.requestId }-${ taskIndex }`;
    return {
      agentId: body.task.agentId || 'sulla-desktop',
      label: body.task.label?.trim() || body.task.agentId || 'Remote agent',
      prompt: body.task.prompt,
      status: 'queued',
      spawnMode: 'async',
      visibility: 'hidden',
      threadId,
      inputProducerId: `remote-job-spawn:${ body.requestId }`,
      depth: body.parent.depth + 1,
      contract: normalizeContract(body.task.contract),
      ...(body.task.model ? { model: body.task.model } : {}),
      ...(body.task.provider ? { provider: body.task.provider } : {}),
      ...(body.task.runLocation ? { runLocation: body.task.runLocation } : {}),
    };
  }

  private jobOptions(peerDeviceId: string): CreateJobOptions {
    return { visibility: 'hidden', parentAgentId: `remote:${ peerDeviceId }` };
  }

  private matchesParent(job: AgentJob, parentThreadId: string, peerDeviceId: string): boolean {
    const parent = this.parents.parse(job.parentThreadId);
    return job.parentChannel === 'remote' && parent?.deviceId === peerDeviceId && job.parentThreadId === parentThreadId;
  }

  private async accept(peerDeviceId: string, requestId: string, job: AgentJob, taskIndex: number): Promise<void> {
    const task = job.tasks[taskIndex];
    const body: RemoteJobAcceptedBody = {
      v: 1,
      requestId,
      remoteJobId: job.jobId,
      remoteTaskIndex: taskIndex,
      threadId: task.threadId || `remote-agent-${ requestId }-${ taskIndex }`,
      acceptedAt: new Date(this.now()).toISOString(),
    };
    await this.sender.send(peerDeviceId, 'job.accepted', body, { id: this.ids.create(`${ peerDeviceId }:${ requestId }:accepted`) });
  }

  private async reject(peerDeviceId: string, requestId: string, code: string, message: string): Promise<void> {
    const body: RemoteJobRejectedBody = { v: 1, requestId, code, message: message.slice(0, 400) };
    await this.sender.send(peerDeviceId, 'job.rejected', body, {
      id: this.ids.create(`${ peerDeviceId }:${ requestId }:rejected:${ code }`),
      urgent: true,
    });
  }

  private scheduleLaunch(job: AgentJob, taskIndex: number, body: RemoteJobSpawnBody, parentThreadId: string): void {
    const key = `${ job.jobId }:${ taskIndex }`;
    if (this.launching.has(key) || job.tasks[taskIndex]?.status !== 'queued') return;
    this.launching.add(key);
    void (async() => {
      // Claim the durable queued slot before delegating; a duplicate spawn or restart must not launch twice.
      await this.jobs.updateJobTask(job.jobId, taskIndex, { status: 'running', startedAt: this.now() });
      const claimed = await this.jobs.getJob(job.jobId);
      if (!claimed || claimed.status === 'stopped' || claimed.tasks[taskIndex]?.status !== 'running') return;
      await this.launcher.launch({
        job: claimed,
        task: body.task,
        taskIndex,
        threadId: claimed.tasks[taskIndex].threadId || `remote-agent-${ body.requestId }-${ taskIndex }`,
        parentThreadId,
        parentDepth: body.parent.depth,
      });
    })().catch(async error => {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[RemoteJobExecutor] detached launch failed for ${ job.jobId }#${ taskIndex }:`, message);
      await this.jobs.failJob(job.jobId, message, taskIndex).catch(failure => {
        console.error(`[RemoteJobExecutor] failed to persist launch failure for ${ job.jobId }#${ taskIndex }:`, failure);
      });
    }).finally(() => this.launching.delete(key));
  }
}
