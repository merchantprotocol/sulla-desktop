// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentJobRemoteLink, AgentJobRemoteLinkRepository } from '../../Repositories/AgentJobRemoteLinkRepository';
import type { AgentJob, AgentJobTask, CreateJobOptions } from '../../../tools/agents/jobRegistry';
import { MAX_SUBAGENT_DEPTH } from '../../../tools/agents/jobRegistry';
import type { AgentJobService } from '../AgentJobService';
import type { RemoteJobInboxProcessor } from './RemoteJobInboxProcessor';
import type { RemoteJobInboxRecord } from '../../Repositories/RemoteJobInboxRepository';
import type { RemoteJobSpawnBody, RemoteJobMessageBody, RemoteJobAcceptedBody, RemoteJobRejectedBody, RemoteJobSyncBody } from './RemoteJobProtocol';
import { RemoteJobProtocol } from './RemoteJobProtocol';
import type { RemoteJobEnvelopeSender } from './RemoteJobEnvelopeSender';
import { RemoteJobEnvelopeId } from './RemoteJobEnvelopeId';
import { RemoteParentThreadId } from './RemoteParentThreadId';
import type { RemoteJobExecutorRepositoryPort } from '../../Repositories/RemoteJobExecutorRepository';
import { RemoteJobPrincipal } from './RemoteJobPrincipal';
import type { RemoteJobStopHandler } from './RemoteJobStopHandler';
import { normalizeContract, assertContractSchema } from '../../../tools/agents/contract';
import type { RemoteJobPeerBinding } from './RemoteJobPeerAuthorization';
import { RemoteJobPeerGrant } from './RemoteJobPeerGrant';
import { RemoteJobChannelPolicy } from './RemoteJobChannelPolicy';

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

export interface RemoteJobSyncReplayer {
  replayTerminal(job: AgentJob, taskIndex: number, link: AgentJobRemoteLink): Promise<void>;
}

export interface RemoteAgentResolver {
  findBySlug(slug: string): Promise<RemoteAgentDefinition | null>;
}
export interface RemoteDefaultAgentResolver {
  resolve(): Promise<string>;
}

/** Uses the executor Mac's live Sulla graph channel, as local spawn_agent inherits its parent channel. */
export class GraphRegistryRemoteDefaultAgentResolver implements RemoteDefaultAgentResolver {
  async resolve(): Promise<string> {
    const [{ GraphRegistry }, { SULLA_DESKTOP_CHANNEL_ID }] = await Promise.all([
      import('../../../services/GraphRegistry'),
      import('../../../services/ChatAgentRouting'),
    ]);
    const threadId = GraphRegistry.findThreadByChannel(SULLA_DESKTOP_CHANNEL_ID);
    const channel = threadId ? (GraphRegistry.get(threadId)?.state.metadata as any)?.wsChannel : undefined;
    return String(channel ?? SULLA_DESKTOP_CHANNEL_ID).trim() || SULLA_DESKTOP_CHANNEL_ID;
  }
}
export interface RemoteAgentDefinition {
  slug: string;
  enabled: boolean;
  status: string;
  channel?: unknown;
  config?: Record<string, unknown>;
}

type RemoteJobStore = Pick<AgentJobService, 'createJob' | 'getJob' | 'claimQueuedRemoteTaskLaunch' | 'ensureTaskAbortSignal' | 'failJob' | 'stopJobTask' | 'stopJobCascade'>;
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
    private readonly isPeerPaired: (deviceId: string) => boolean = () => false,
    private readonly isPairBindingCurrent: (binding: RemoteJobPeerBinding) => boolean = () => false,
    private readonly syncReplayer?: RemoteJobSyncReplayer,
    private readonly defaultAgentResolver: RemoteDefaultAgentResolver = new GraphRegistryRemoteDefaultAgentResolver(),
    private readonly peerGrant: Pick<RemoteJobPeerGrant, 'allowsJobs'> = new RemoteJobPeerGrant(),
  ) {}

  private readonly channelPolicy = new RemoteJobChannelPolicy();

  start(processor: RemoteJobInboxProcessor): void {
    if (this.unregister.length) return;
    this.unregister = [
      processor.register('job.spawn', record => this.handleSpawn(record)),
      processor.register('job.message', record => this.handleMessage(record)),
      processor.register('job.stop', record => this.stops.handle(record)),
      processor.register('job.sync', record => this.handleSync(record), record => !this.channelPolicy.isSyncReply(record.body)),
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
      const link = await this.links.findByLocalTask(pending.jobId, pending.taskIndex);
      if (!job || !task || task.status !== 'queued' || !parent || parent.deviceId !== pending.peerDeviceId || !link ||
        link.requestId !== pending.requestId || !this.isPeerPaired(parent.deviceId) || !this.isPairBindingCurrent(link) ||
        !this.peerGrant.allowsJobs(parent.deviceId) ||
        job.parentChannel !== 'remote' || job.parentThreadId !== pending.parentThreadId) continue;
      this.scheduleLaunch(job, pending.taskIndex, link);
    }
  }

  private async handleSpawn(record: RemoteJobInboxRecord): Promise<void> {
    if (!this.isPairAuthorized(record)) return;
    if (!this.peerGrant.allowsJobs(record.peerDeviceId)) {
      await this.rejectNotGranted(record);
      return;
    }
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
    const requestFingerprint = RemoteJobProtocol.spawnRequestFingerprint(body);
    const existing = await this.links.findByRequest(record.peerDeviceId, body.requestId);
    const stoppedBeforeLaunch = await this.executorRepository.hasStopTombstone(record.peerDeviceId, body.requestId, record.peerEpoch ?? '');
    if (existing) {
      const job = await this.jobs.getJob(existing.localJobId);
      if (!this.matchesLink(record, existing) || existing.requestFingerprint !== requestFingerprint || existing.parentThreadId !== parentThreadId) {
        await this.reject(record.peerDeviceId, body.requestId, 'request_conflict', 'This requestId is already bound to a different parent, task, or pairing epoch.');
        return;
      }
      if (!job || !this.matchesParent(job, parentThreadId, record.peerDeviceId)) return;
      const task = job.tasks[existing.localTaskIndex];
      if (task?.remoteRequestFingerprint !== requestFingerprint) {
        await this.reject(record.peerDeviceId, body.requestId, 'request_conflict', 'The durable task does not match this requestId payload.');
        return;
      }
      if (stoppedBeforeLaunch && task?.status === 'queued') {
        await this.stops.stopUnlaunched(record.peerDeviceId, body.requestId, existing, job);
        await this.reject(record.peerDeviceId, body.requestId, 'stopped', 'This remote spawn was stopped before it launched.');
        return;
      }
      if (task?.status === 'stopped') {
        await this.reject(record.peerDeviceId, body.requestId, 'stopped', 'This remote spawn was stopped before it launched.');
        return;
      }
      if (!this.matchesLink(record, existing)) return;
      await this.accept(record.peerDeviceId, body.requestId, job, existing.localTaskIndex);
      this.scheduleLaunch(job, existing.localTaskIndex, existing);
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
    const requestedAgentId = body.task.agentId?.trim();
    const agentId = requestedAgentId || await this.defaultAgentResolver.resolve();
    const admission = requestedAgentId ? await this.admitAgent(agentId) : await this.admitDefaultAgent(agentId);
    if (admission) {
      await this.reject(record.peerDeviceId, body.requestId, admission.code, admission.message);
      return;
    }
    try { assertContractSchema(normalizeContract(body.task.contract)) }
    catch { await this.reject(record.peerDeviceId, body.requestId, 'invalid_contract', 'The supplied return contract is invalid.'); return; }
    if (!this.isAuthorized(record)) return;

    const priorJobId = await this.executorRepository.findJobIdForRequest(parentThreadId, body.requestId);
    let job = priorJobId ? await this.jobs.getJob(priorJobId) : undefined;
    if (job && job.tasks[0]?.remoteRequestFingerprint !== requestFingerprint) {
      await this.reject(record.peerDeviceId, body.requestId, 'request_conflict', 'The durable task does not match this requestId payload.');
      return;
    }
    if (!this.isAuthorized(record)) return;
    if (!job) job = await this.jobs.createJob([this.task(body, requestFingerprint, agentId)], 'remote', parentThreadId, this.jobOptions(record.peerDeviceId));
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
      requestFingerprint,
      peerEpoch: record.peerEpoch ?? undefined,
      peerKeyFingerprint: record.peerKeyFingerprint ?? undefined,
      peerPairedAt: record.peerPairedAt ?? undefined,
      linkState: 'down',
    });

    // A stop may have entered the urgent lane while createJob was being persisted.
    if (await this.executorRepository.hasStopTombstone(record.peerDeviceId, body.requestId, record.peerEpoch ?? '')) {
      await this.stops.stopUnlaunched(record.peerDeviceId, body.requestId, link, job);
      await this.reject(record.peerDeviceId, body.requestId, 'stopped', 'This remote spawn was stopped before it launched.');
      return;
    }
    if (!this.matchesLink(record, link)) {
      await this.stops.stopUnlaunched(record.peerDeviceId, body.requestId, link, job);
      return;
    }
    await this.accept(record.peerDeviceId, body.requestId, job, taskIndex);
    this.scheduleLaunch(job, taskIndex, link);
  }

  private async handleMessage(record: RemoteJobInboxRecord): Promise<void> {
    if (!this.isPairAuthorized(record)) return;
    if (!this.peerGrant.allowsJobs(record.peerDeviceId)) {
      await this.rejectNotGranted(record);
      return;
    }
    if (!RemoteJobProtocol.validate(record.type, record.body)) return;
    const body = record.body as RemoteJobMessageBody;
    if (body.parentDeviceId !== record.peerDeviceId) return;
    const link = await this.links.findByRequest(record.peerDeviceId, body.requestId);
    if (!link || !this.matchesLink(record, link) || link.role !== 'executor' ||
      (body.remoteJobId !== undefined && body.remoteJobId !== link.localJobId) ||
      (body.taskIndex !== undefined && body.taskIndex !== link.localTaskIndex)) {
      console.warn('[RemoteJobExecutor] dropped message for a job without a matching remote parent.');
      return;
    }
    const job = await this.jobs.getJob(link.localJobId);
    const parent = this.parents.parse(job?.parentThreadId);
    if (!job || job.parentChannel !== 'remote' || parent?.deviceId !== record.peerDeviceId ||
      !new RemoteJobPrincipal(link.peerDeviceId).authorizes(link, record.peerDeviceId)) return;
    if (!this.matchesLink(record, link)) return;
    await this.messages.route({
      jobId: link.localJobId,
      taskIndex: link.localTaskIndex,
      messageId: body.messageId,
      text: body.text,
      fromLabel: body.fromLabel,
    });
  }

  private async handleSync(record: RemoteJobInboxRecord): Promise<void> {
    if (!this.isPairAuthorized(record)) return;
    if (!this.peerGrant.allowsJobs(record.peerDeviceId)) {
      await this.rejectNotGranted(record);
      return;
    }
    if (!RemoteJobProtocol.validate(record.type, record.body)) return;
    const body = record.body as RemoteJobSyncBody;
    if (body.parentDeviceId !== record.peerDeviceId) return;
    const link = await this.links.findByRequest(record.peerDeviceId, body.requestId);
    if (!link || link.role !== 'executor' || !this.matchesLink(record, link) ||
      body.remoteJobId !== link.localJobId || body.parentJobId !== link.remoteJobId || body.parentTaskIndex !== link.remoteTaskIndex) return;
    const job = await this.jobs.getJob(link.localJobId);
    const task = job?.tasks[link.localTaskIndex];
    if (!job || !task || !this.matchesParent(job, link.parentThreadId, record.peerDeviceId)) {
      await this.replyUnknown(record.peerDeviceId, body);
      return;
    }
    if (!this.matchesLink(record, link)) return;
    if (this.syncReplayer && (['completed', 'failed', 'stopped'].includes(job.status) ||
      ['completed', 'blocked', 'error', 'stopped', 'lost'].includes(task.status))) {
      await this.syncReplayer.replayTerminal(job, link.localTaskIndex, link);
    }
  }

  private async replyUnknown(peerDeviceId: string, body: RemoteJobSyncBody): Promise<void> {
    await this.sender.sendReply(peerDeviceId, 'job.sync', {
      v: 1,
      requestId: body.requestId,
      remoteJobId: body.remoteJobId,
      parentDeviceId: body.parentDeviceId,
      parentJobId: body.parentJobId,
      parentTaskIndex: body.parentTaskIndex,
      known: false,
    }, { id: this.ids.create(`${ peerDeviceId }:${ body.requestId }:sync:unknown:${ body.remoteJobId }`) });
  }

  private isPairAuthorized(record: RemoteJobInboxRecord): boolean {
    return this.isPeerPaired(record.peerDeviceId) && this.isPairBindingCurrent(record);
  }

  private isAuthorized(record: RemoteJobInboxRecord): boolean {
    return this.isPairAuthorized(record) && this.peerGrant.allowsJobs(record.peerDeviceId);
  }

  private async rejectNotGranted(record: RemoteJobInboxRecord): Promise<void> {
    const requestId = this.requestId(record);
    if (!requestId) return;
    const name = this.peerName(record.peerDeviceId).trim() || record.peerDeviceId;
    await this.reject(record.peerDeviceId, requestId, 'not_granted',
      `This device hasn't allowed ${ name } to use it. Allow it in Settings on this device.`);
  }

  private requestId(record: RemoteJobInboxRecord): string | undefined {
    if (!record.body || typeof record.body !== 'object' || Array.isArray(record.body)) return undefined;
    const value = (record.body as Record<string, unknown>).requestId;
    return typeof value === 'string' && value.length > 0 && value.length <= 256 ? value : undefined;
  }

  private async admitAgent(slug: string): Promise<{ code: string; message: string } | undefined> {
    if (slug.trim().toLocaleLowerCase() === 'heartbeat') {
      return { code: 'heartbeat_singleton', message: 'Heartbeat is a singleton; a remote spawn cannot start another instance.' };
    }
    const definition = await this.agentResolver.findBySlug(slug);
    if (!definition || !definition.enabled || definition.status !== 'production') {
      return { code: 'unknown_agent', message: `Agent "${ slug }" is not enabled on the executor device.` };
    }
    const channel = definition.channel ?? definition.config?.channel;
    if (definition.slug === 'heartbeat' || channel === 'heartbeat') {
      return { code: 'heartbeat_singleton', message: 'Heartbeat is a singleton; a remote spawn cannot start another instance.' };
    }
    return undefined;
  }

  private async admitDefaultAgent(slug: string): Promise<{ code: string; message: string } | undefined> {
    const normalized = slug.trim();
    if (!normalized) return { code: 'unknown_agent', message: 'The executor device default agent could not be resolved.' };
    if (normalized.toLocaleLowerCase() === 'heartbeat') {
      return { code: 'heartbeat_singleton', message: 'Heartbeat is a singleton; a remote spawn cannot start another instance.' };
    }
    const definition = await this.agentResolver.findBySlug(normalized);
    const channel = definition?.channel ?? definition?.config?.channel;
    if (definition && (definition.slug === 'heartbeat' || channel === 'heartbeat')) {
      return { code: 'heartbeat_singleton', message: 'Heartbeat is a singleton; a remote spawn cannot start another instance.' };
    }
    return undefined;
  }

  private matchesLink(record: RemoteJobInboxRecord, link: AgentJobRemoteLink): boolean {
    return this.isAuthorized(record) && record.peerDeviceId === link.peerDeviceId
      && record.peerEpoch === link.peerEpoch
      && record.peerKeyFingerprint === link.peerKeyFingerprint
      && record.peerPairedAt === link.peerPairedAt;
  }

  private task(body: RemoteJobSpawnBody, requestFingerprint: string, agentId: string): AgentJobTask {
    const taskIndex = 0;
    const threadId = `remote-agent-${ body.requestId }-${ taskIndex }`;
    return {
      agentId,
      label: body.task.label?.trim() || agentId || 'Remote agent',
      prompt: body.task.prompt,
      status: 'queued',
      spawnMode: 'async',
      visibility: 'hidden',
      threadId,
      inputProducerId: `remote-job-spawn:${ body.requestId }`,
      remoteRequestFingerprint: requestFingerprint,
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
    await this.sender.sendReply(peerDeviceId, 'job.accepted', body, { id: this.ids.create(`${ peerDeviceId }:${ requestId }:accepted`) });
  }

  private async reject(peerDeviceId: string, requestId: string, code: string, message: string): Promise<void> {
    const body: RemoteJobRejectedBody = { v: 1, requestId, code, message: message.slice(0, 400) };
    const options = { id: this.ids.create(`${ peerDeviceId }:${ requestId }:rejected:${ code }`) };
    if (code === 'not_granted') {
      await this.sender.sendTerminalNotice(peerDeviceId, 'job.rejected', body, options);
      return;
    }
    await this.sender.sendReply(peerDeviceId, 'job.rejected', body, options);
  }

  private scheduleLaunch(job: AgentJob, taskIndex: number, link: AgentJobRemoteLink): void {
    const key = `${ job.jobId }:${ taskIndex }`;
    if (this.launching.has(key) || job.tasks[taskIndex]?.status !== 'queued') return;
    this.launching.add(key);
    void (async() => {
      if (!this.isPairBindingCurrent(link) || await this.executorRepository.hasStopTombstone(link.peerDeviceId, link.requestId, link.peerEpoch ?? '')) {
        await this.stops.stopUnlaunched(link.peerDeviceId, link.requestId, link, job);
        return;
      }
      // The queued -> running transition serializes with JobStopService's terminal mutation.
      // If a stop wins while accepted is in flight, this compare-and-set returns no claim.
      const claimed = await this.jobs.claimQueuedRemoteTaskLaunch(job.jobId, taskIndex, this.now());
      if (!claimed || claimed.tasks[taskIndex]?.status !== 'running') return;
      if (!this.isPairBindingCurrent(link) || await this.executorRepository.hasStopTombstone(link.peerDeviceId, link.requestId, link.peerEpoch ?? '')) {
        await this.stops.stopUnlaunched(link.peerDeviceId, link.requestId, link, claimed);
        return;
      }
      this.jobs.ensureTaskAbortSignal(job.jobId, taskIndex);
      const task = claimed.tasks[taskIndex];
      await this.launcher.launch({
        job: claimed,
        task: {
          taskIndex,
          ...(task.agentId ? { agentId: task.agentId } : {}),
          ...(task.label ? { label: task.label } : {}),
          prompt: task.prompt,
          ...(task.contract ? { contract: task.contract } : {}),
          ...(task.model ? { model: task.model } : {}),
          ...(task.provider ? { provider: task.provider } : {}),
          ...(task.runLocation === 'vm' || task.runLocation === 'container' ? { runLocation: task.runLocation } : {}),
        },
        taskIndex,
        threadId: task.threadId || `remote-agent-${ link.requestId }-${ taskIndex }`,
        parentThreadId: link.parentThreadId,
        parentDepth: Math.max(0, (Number(task.depth) || 1) - 1),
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
