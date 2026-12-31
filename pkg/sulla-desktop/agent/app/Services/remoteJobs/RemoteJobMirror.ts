// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { randomUUID } from 'node:crypto';
import type { MacLink, MacLinkEvent } from '../../../../main/macLink/MacLinkContract';
import { RemoteJobInbox } from './RemoteJobInbox';
import { RemoteJobInboxProcessor, type RemoteJobInboxHandler, type RemoteJobInboxRecordFilter } from './RemoteJobInboxProcessor';
import type { RemoteJobInboxRecord } from '../../Repositories/RemoteJobInboxRepository';
import type { AgentJobRemoteLink, AgentJobRemoteLinkStore } from '../../Repositories/AgentJobRemoteLinkRepository';
import { RemoteJobPayloadCodec } from './RemoteJobPayloadCodec';
import {
  RemoteJobProtocol,
  type RemoteJobAcceptedBody,
  type RemoteJobCheckinBody,
  type RemoteJobMessageType,
  type RemoteJobRejectedBody,
  type RemoteJobResultBody,
  type RemoteJobStateBody,
  type RemoteJobStoppedBody,
  type RemoteJobSyncBody,
} from './RemoteJobProtocol';
import { RemoteMirrorAbortScope } from './RemoteMirrorAbortScope';
import { StopPrincipal } from '../../ValueObjects/StopPrincipal';
import { ReportProgressParentNotifier } from '../../../services/ReportProgressParentNotifier';
import { contractCandidate, contractReturnStatus, normalizeContract, validateContractResult } from '../../../tools/agents/contract';
import { returnedJobResult } from '../../../tools/agents/jobDelivery';
import type { AgentJob, AgentJobResult, AgentJobTask } from '../../../tools/agents/jobRegistry';
import type { AgentJobMessage } from '../../../database/models/AgentJobMessagingModel';
import type { AgentJobMessagingRepository } from '../../Repositories/AgentJobMessagingRepository';
import type { AgentJobService } from '../AgentJobService';
import type { AgentStateService } from '../AgentStateService';
import type { JobCompletionDelivery } from '../../../tools/agents/jobDelivery';
import type { JobRuntimeRegistry } from '../JobRuntimeRegistry';
import type { JobStopService } from '../JobStopService';
import { RemoteJobPeerAuthorization } from './RemoteJobPeerAuthorization';
import { RemoteJobPeerGrant } from './RemoteJobPeerGrant';
import { RemoteJobChannelPolicy } from './RemoteJobChannelPolicy';

export interface RemoteJobMirrorDependencies {
  link: MacLink | (() => MacLink);
  inbox: RemoteJobInbox;
  processor: RemoteJobInboxProcessor;
  links: Pick<AgentJobRemoteLinkStore,
    'findByLocalTask' | 'findByRequest' | 'findByRemoteJob' | 'setAccepted' | 'setLinkState'
    | 'bindPeerEpoch' | 'recordCheckin' | 'recordStopReceipt' | 'recordStopSent' | 'listForPeer' | 'listMirrors'>;
  jobs: Pick<AgentJobService, 'getJob' | 'updateJobTask' | 'recordTaskReturn' | 'recordTaskCompletionOnce' | 'completeJob'>;
  states: Pick<AgentStateService, 'mutateJob' | 'notifyPresentationChange'>;
  messaging: Pick<AgentJobMessagingRepository, 'appendRemoteCheckin' | 'messagesForTask' | 'markMessagesDelivered'>;
  delivery: Pick<JobCompletionDelivery, 'deliver'>;
  runtime: Pick<JobRuntimeRegistry, 'abortScopes'>;
  stops: Pick<JobStopService, 'stopTask'>;
  codec?: RemoteJobPayloadCodec;
  notifier?: ReportProgressParentNotifier;
  now?: () => number;
  createId?: () => string;
}

/** Applies remote executor events to the local durable mirror and its parent wake path. */
export class RemoteJobMirror {
  private readonly channelPolicy = new RemoteJobChannelPolicy();
  private readonly codec: RemoteJobPayloadCodec;
  private readonly notifier: ReportProgressParentNotifier;
  private readonly now: () => number;
  private readonly createId: () => string;
  private readonly authorization: RemoteJobPeerAuthorization;
  private readonly peerGrant: RemoteJobPeerGrant;
  private started = false;
  private readonly unsubs: Array<() => void> = [];
  private activeLink?: MacLink;
  private linkUnsubscribe?: () => void;
  private readonly pendingMessageThreads = new Map<string, string>();

  constructor(private readonly deps: RemoteJobMirrorDependencies) {
    this.codec = deps.codec ?? new RemoteJobPayloadCodec();
    this.notifier = deps.notifier ?? new ReportProgressParentNotifier();
    this.now = deps.now ?? Date.now;
    this.createId = deps.createId ?? randomUUID;
    this.authorization = new RemoteJobPeerAuthorization(deps.link);
    this.peerGrant = new RemoteJobPeerGrant(deps.link);
  }

  /** Registers handlers before the durable link handler starts, then repairs mirror state. */
  async start(): Promise<void> {
    const firstStart = !this.started;
    if (firstStart) {
      this.started = true;
      this.registerHandlers();
    }
    const linkChanged = this.bindLink();
    this.deps.inbox.start(this.deps.processor);
    if (firstStart || linkChanged) await this.rehydrate();
  }

  stop(): void {
    for (const unsubscribe of this.unsubs.splice(0)) unsubscribe();
    this.linkUnsubscribe?.();
    this.linkUnsubscribe = undefined;
    this.activeLink = undefined;
    this.deps.inbox.stop();
    this.deps.processor.stop();
    this.started = false;
  }

  /** Sends a durable orchestrator message to the executor using the message row id as idempotency key. */
  async sendMessage(jobId: string, taskIndex: number, message: AgentJobMessage, fromLabel: string): Promise<void> {
    const link = await this.deps.links.findByLocalTask(jobId, taskIndex);
    if (!link || link.role !== 'mirror') throw new Error(`Remote mirror link for ${ jobId }#${ taskIndex } was not found.`);
    this.requireOutboundGrant(link.peerDeviceId);
    this.pendingMessageThreads.set(message.id, '');
    try {
      const body = this.codec.encode('job.message', {
        v: 1,
        parentDeviceId: this.link().localDeviceId(),
        requestId: link.requestId,
        ...(link.remoteJobId ? { remoteJobId: link.remoteJobId } : {}),
        ...(link.remoteTaskIndex !== null ? { taskIndex: link.remoteTaskIndex } : {}),
        messageId: message.id,
        text: message.message,
        fromLabel,
      })[0];
      await this.link().send(link.peerDeviceId, 'jobs', body.type, body.body, { id: message.id });
    } catch (error) {
      this.pendingMessageThreads.delete(message.id);
      throw error;
    }
  }

  private registerHandlers(): void {
    const register = (type: RemoteJobMessageType, handler: RemoteJobInboxHandler, accepts?: RemoteJobInboxRecordFilter): void => {
      this.unsubs.push(this.deps.processor.register(type, async record => {
        if (!await this.authorizeRecord(record)) return;
        await handler(record);
      }, accepts));
    };
    register('job.accepted', row => this.accepted(row));
    register('job.rejected', row => this.rejected(row));
    register('job.state', row => this.state(row));
    register('job.checkin', row => this.checkin(row));
    register('job.result', row => this.result(row));
    register('job.stopped', row => this.stopped(row));
    // The executor's job.sync probe handler shares this type; this Mirror only takes the executor's answers.
    register('job.sync', row => this.sync(row), row => this.channelPolicy.isSyncReply(row.body));
    this.unsubs.push(this.deps.processor.registerDeadLetterHandler('job.result', record => this.deadLetterResult(record)));
  }

  private async deadLetterResult(record: RemoteJobInboxRecord): Promise<void> {
    if (!await this.authorizeRecord(record)) return;
    const body = RemoteJobProtocol.parse('job.result', record.body);
    if (!body || !('remoteJobId' in body)) return;
    const link = await this.deps.links.findByRemoteJob(record.peerDeviceId, body.remoteJobId);
    if (!link || link.role !== 'mirror' || (link.remoteTaskIndex !== null && link.remoteTaskIndex !== body.taskIndex)) return;
    await this.failMirror(link, 'Remote job result could not be processed after five attempts; the payload was withheld.');
  }

  private bindLink(): boolean {
    const link = this.link();
    if (this.activeLink === link) return false;
    this.linkUnsubscribe?.();
    this.activeLink = link;
    this.linkUnsubscribe = link.on(event => {
      void this.onLinkEvent(event).catch(error => console.warn('[RemoteJobMirror] device link event handling failed:', (error as Error).message));
    });
    return true;
  }

  private async rehydrate(): Promise<void> {
    const links = (await this.deps.links.listMirrors()).filter(link => link.role === 'mirror');
    for (const link of links) {
      try { await this.rehydrateLink(link) }
      catch (error) {
        const code = (error as { code?: string })?.code;
        if (code === 'revoked' || code === 'not_paired') {
          await this.markLost(link, 'device revoked');
          continue;
        }
        console.warn(`[RemoteJobMirror] rehydrate failed for ${ link.localJobId }#${ link.localTaskIndex }:`, (error as Error).message);
      }
    }
  }

  private async rehydrateLink(link: AgentJobRemoteLink): Promise<void> {
    const peer = this.link().peer(link.peerDeviceId);
    if (!peer || !link.peerKeyFingerprint || link.peerKeyFingerprint !== peer.keyFingerprint || link.peerPairedAt !== peer.pairedAt) {
      await this.markLost(link, 'device pairing changed or was revoked');
      return;
    }
    await this.deps.links.setLinkState(link.peerDeviceId, peer?.online && peer.route !== 'offline' ? peer.route : 'down');
    const job = await this.deps.jobs.getJob(link.localJobId);
    const task = job?.tasks[link.localTaskIndex];
    if (!job || !task) return;
    // A durable stop may have committed just before shutdown, after the task
    // was locally settled; it still needs an abort scope to replay that stop.
    const existingScope = this.deps.runtime.abortScopes.get(job.jobId);
    const scope = existingScope instanceof RemoteMirrorAbortScope
      ? existingScope
      : new RemoteMirrorAbortScope(job.jobId, link.localTaskIndex, this.deps.links, () => this.link(), this.codec, this.now, this.createId);
    const active = ['queued', 'running', 'parked'].includes(task.status) && ['running', 'parked'].includes(job.status);
    const stopPending = Boolean(link.stopId && link.stopSentAt && !link.stopReceipt);
    if ((active || stopPending) && existingScope !== scope) this.deps.runtime.abortScopes.set(job.jobId, scope);
    if (link.stopId && link.stopSentAt && !link.stopReceipt) {
      await scope.resendPendingStop();
    } else if (task.status !== 'stopped' && task.status !== 'lost' && ['running', 'parked'].includes(job.status)) {
      if (link.remoteJobId) await this.sendSync(link);
      else await this.sendSpawn(job, link);
    }
    if (task.status !== 'stopped' && task.status !== 'lost' && ['running', 'parked'].includes(job.status)) {
      const pending = (await this.deps.messaging.messagesForTask(job.jobId, link.localTaskIndex)).filter(message => !message.deliveredAt);
      for (const message of pending) await this.sendMessage(job.jobId, link.localTaskIndex, message, job.parentAgentId ?? job.parentChannel ?? 'orchestrator');
    }
  }

  private async sendSpawn(job: AgentJob, link: AgentJobRemoteLink): Promise<void> {
    const task = job.tasks[link.localTaskIndex];
    const spawnBody = (task.remote as typeof task.remote & { spawnBody?: import('./RemoteJobProtocol').RemoteJobSpawnBody } | undefined)?.spawnBody;
    if (!spawnBody) {
      await this.failMirror(link, 'Remote spawn replay payload is missing; refusing to reconstruct a changed request.');
      return;
    }
    const body = this.codec.encode('job.spawn', spawnBody)[0];
    this.requireOutboundGrant(link.peerDeviceId);
    await this.link().send(link.peerDeviceId, 'jobs', body.type, body.body, { id: link.requestId });
  }

  private async sendSync(link: AgentJobRemoteLink): Promise<void> {
    if (!link.remoteJobId) return;
    this.requireOutboundGrant(link.peerDeviceId);
    const body = this.codec.encode('job.sync', {
      v: 1,
      requestId: link.requestId,
      remoteJobId: link.remoteJobId,
      parentDeviceId: this.link().localDeviceId(),
      parentJobId: link.localJobId,
      parentTaskIndex: link.localTaskIndex,
    })[0];
    await this.link().send(link.peerDeviceId, 'jobs', body.type, body.body, { id: this.createId() });
  }

  private async accepted(record: RemoteJobInboxRecord): Promise<void> {
    const body = this.body<RemoteJobAcceptedBody>(record);
    const link = await this.deps.links.findByRequest(record.peerDeviceId, body.requestId);
    if (!link || link.role !== 'mirror') return;
    await this.deps.links.setAccepted(link.localJobId, link.localTaskIndex, body.remoteJobId, body.remoteTaskIndex);
    const accepted = await this.deps.links.findByLocalTask(link.localJobId, link.localTaskIndex);
    if (!accepted || accepted.remoteJobId !== body.remoteJobId) {
      console.warn(`[RemoteJobMirror] conflicting accept for ${ link.localJobId }#${ link.localTaskIndex } was ignored.`);
      return;
    }
    const job = await this.deps.jobs.getJob(link.localJobId);
    if (!job || !job.tasks[link.localTaskIndex] || job.tasks[link.localTaskIndex].status === 'stopped') return;
    await this.deps.jobs.updateJobTask(link.localJobId, link.localTaskIndex, {
      remote: { ...job.tasks[link.localTaskIndex].remote, deviceId: link.peerDeviceId, requestId: link.requestId,
        remoteJobId: body.remoteJobId, remoteTaskIndex: body.remoteTaskIndex },
    });
    this.deps.states.notifyPresentationChange();
  }

  private async rejected(record: RemoteJobInboxRecord): Promise<void> {
    const body = this.body<RemoteJobRejectedBody>(record);
    const link = await this.deps.links.findByRequest(record.peerDeviceId, body.requestId);
    if (link?.role === 'mirror') await this.failMirror(link, `${ body.code }: ${ body.message }`);
  }

  private async state(record: RemoteJobInboxRecord): Promise<void> {
    const body = this.body<RemoteJobStateBody>(record);
    const link = await this.deps.links.findByRemoteJob(record.peerDeviceId, body.remoteJobId);
    if (!link || link.role !== 'mirror' || (link.remoteTaskIndex !== null && link.remoteTaskIndex !== body.taskIndex)) return;
    const status = this.taskStatus(body.status);
    if (status === 'stopped' || body.lifecycleStatus === 'stopped') {
      await this.applyRemoteStop(link, 'remote executor reported stopped');
      return;
    }
    if (status === 'lost' || body.lifecycleStatus === 'lost') {
      await this.markLost(link, body.stateReason || 'remote executor reported lost');
      return;
    }
    // Job terminal rollups are not task results; only job.result may settle a
    // mirror as completed or failed. Task-level blocked/queued/running states
    // remain useful while the executor job itself is still running.
    if (!status || status === 'completed' || status === 'error') return;
    const patch: Partial<AgentJobTask> = {
      status,
      lifecycleStatus: body.lifecycleStatus,
      ...(body.stateReason !== undefined ? { stateReason: body.stateReason } : {}),
      ...(body.waitReason !== undefined ? { waitReason: body.waitReason } : {}),
      ...(body.wakeAt && Number.isFinite(Date.parse(body.wakeAt)) ? { wakeAt: Date.parse(body.wakeAt) } : {}),
      ...(Number.isFinite(Date.parse(body.at)) ? { lastActivityAt: Date.parse(body.at) } : {}),
    };
    await this.deps.jobs.updateJobTask(link.localJobId, link.localTaskIndex, patch);
    this.deps.states.notifyPresentationChange();
  }

  private async checkin(record: RemoteJobInboxRecord): Promise<void> {
    const body = this.body<RemoteJobCheckinBody>(record);
    const link = await this.deps.links.findByRemoteJob(record.peerDeviceId, body.remoteJobId);
    if (!link || link.role !== 'mirror' || (link.remoteTaskIndex !== null && link.remoteTaskIndex !== body.taskIndex)) return;
    await this.deps.links.recordCheckin(link.localJobId, link.localTaskIndex, body.at);
    const receipt = await this.deps.messaging.appendRemoteCheckin(link.localJobId, link.localTaskIndex, record.peerDeviceId, body.checkinId, {
      step: 'remote progress', summary: body.summary, blockers: body.blockers, filesTouched: body.filesTouched,
    });
    if (receipt) await this.notifier.notify(receipt);
    this.deps.states.notifyPresentationChange();
  }

  private async result(record: RemoteJobInboxRecord): Promise<void> {
    const body = this.body<RemoteJobResultBody>(record);
    const link = await this.deps.links.findByRemoteJob(record.peerDeviceId, body.remoteJobId);
    if (!link || link.role !== 'mirror' || (link.remoteTaskIndex !== null && link.remoteTaskIndex !== body.taskIndex)) return;
    const job = await this.deps.jobs.getJob(link.localJobId);
    const task = job?.tasks[link.localTaskIndex];
    if (!job || !task || task.returnedAt || task.status === 'lost') return;
    if (task.status === 'stopped') {
      if (link.stopReceipt?.partial) await this.storePartialResult(link, task, body);
      return;
    }
    if (body.status === 'error' || body.status === 'failed') {
      await this.failMirror(link, body.summary || this.outputText(body.output));
      return;
    }
    const contract = normalizeContract(task.contract);
    const candidate = body.result !== undefined
      ? contractCandidate(contract, { result: body.result })
      : contractCandidate(contract, { status: body.status, summary: body.summary, output: body.output });
    const mismatch = validateContractResult(contract, candidate);
    if (mismatch) {
      await this.failMirror(link, `Remote result did not match contract "${ contract.name }": ${ mismatch }`);
      return;
    }
    const resultStatus = contractReturnStatus(contract, candidate);
    const result = returnedJobResult({ ...task, result: candidate, summary: body.summary }, task.label || task.agentId, '');
    const recorded = await this.deps.jobs.recordTaskReturn(link.localJobId, link.localTaskIndex, {
      result: candidate,
      summary: body.summary,
      status: resultStatus === 'failed' ? 'error' : resultStatus,
      acceptedResult: result,
    });
    await this.deps.jobs.completeJob(link.localJobId, [result]);
    const completed = await this.deps.jobs.getJob(link.localJobId) ?? recorded;
    await this.deps.delivery.deliver(completed, [result], link.localTaskIndex);
    this.deps.states.notifyPresentationChange();
  }

  private async storePartialResult(link: AgentJobRemoteLink, task: AgentJobTask, body: RemoteJobResultBody): Promise<void> {
    const value = body.result ?? body.output;
    const result: AgentJobResult = {
      label: task.label || task.agentId,
      status: 'stopped',
      output: body.summary || this.outputText(value),
      threadId: '',
      contract: task.contract?.name ?? 'result',
      ...(value !== undefined ? { result: value } : {}),
    };
    await this.deps.states.mutateJob(link.localJobId, current => {
      const currentTask = current.tasks[link.localTaskIndex];
      if (!currentTask || currentTask.status !== 'stopped' || currentTask.completion) return undefined;
      const tasks = current.tasks.map((candidate, index) => index === link.localTaskIndex
        ? { ...candidate, result: value, summary: body.summary, completion: result }
        : candidate);
      const results = [...current.results];
      results[link.localTaskIndex] = result;
      return { ...current, results, tasks };
    });
    this.deps.states.notifyPresentationChange();
  }

  private async stopped(record: RemoteJobInboxRecord): Promise<void> {
    const body = this.body<RemoteJobStoppedBody>(record);
    const link = await this.deps.links.findByRequest(record.peerDeviceId, body.requestId);
    if (!link || link.role !== 'mirror') return;
    if (link.stopId === body.stopId && link.stopSentAt) {
      await this.deps.links.recordStopReceipt(record.peerDeviceId, body.remoteJobId, body.stopId, {
        durationMs: Math.max(0, this.now() - Date.parse(link.stopSentAt)),
        partial: body.partial,
      });
    }
    await this.applyRemoteStop(link, 'remote executor stopped the task');
    this.deps.runtime.abortScopes.delete(link.localJobId);
    this.deps.states.notifyPresentationChange();
  }

  private async sync(record: RemoteJobInboxRecord): Promise<void> {
    const body = this.body<RemoteJobSyncBody>(record);
    if (body.known !== false || body.parentDeviceId !== this.link().localDeviceId()) return;
    const link = await this.deps.links.findByRequest(record.peerDeviceId, body.requestId);
    if (!link || link.role !== 'mirror' || link.localJobId !== body.parentJobId || link.localTaskIndex !== body.parentTaskIndex) return;
    await this.markLost(link, 'remote job missing after executor restart');
  }

  private async applyRemoteStop(link: AgentJobRemoteLink, reason: string): Promise<void> {
    const job = await this.deps.jobs.getJob(link.localJobId);
    const task = job?.tasks[link.localTaskIndex];
    if (!job || !task || !['running', 'parked'].includes(job.status) || !['queued', 'running', 'parked'].includes(task.status)) return;
    const scope = this.deps.runtime.abortScopes.get(job.jobId);
    if (scope instanceof RemoteMirrorAbortScope) scope.suppressNextStop(link.localTaskIndex);
    await this.deps.stops.stopTask(job.jobId, link.localTaskIndex, StopPrincipal.system('remote-device'), reason);
  }

  private async markLost(link: AgentJobRemoteLink, reason: string): Promise<void> {
    const job = await this.deps.jobs.getJob(link.localJobId);
    const task = job?.tasks[link.localTaskIndex];
    if (!job || !task || !['running', 'parked'].includes(job.status) || !['queued', 'running', 'parked'].includes(task.status)) return;
    const result: AgentJobResult = {
      label: task.label || task.agentId,
      status: 'error',
      output: reason,
      threadId: task.threadId ?? '',
      contract: task.contract?.name ?? 'result',
    };
    if (!await this.deps.jobs.recordTaskCompletionOnce(job.jobId, link.localTaskIndex, result)) return;
    let changed = false;
    await this.deps.states.mutateJob(link.localJobId, current => {
      const task = current.tasks[link.localTaskIndex];
      if (!task || !task.completion || !['running', 'parked'].includes(current.status)) return undefined;
      changed = true;
      const tasks = current.tasks.map((item, index) => index === link.localTaskIndex
        ? { ...item, status: 'lost' as const, stateReason: reason, lifecycleStatus: 'lost', finishedAt: this.now() }
        : item);
      const results = [...current.results];
      results[link.localTaskIndex] = result;
      return { ...current, status: 'failed', finishedAt: this.now(), error: reason, results, tasks };
    });
    if (changed) {
      this.deps.runtime.abortScopes.delete(link.localJobId);
      const lost = await this.deps.jobs.getJob(link.localJobId);
      if (lost) await this.deps.delivery.deliver(lost, [result], link.localTaskIndex, reason);
      this.deps.states.notifyPresentationChange();
    }
  }

  private async authorizeRecord(record: RemoteJobInboxRecord): Promise<AgentJobRemoteLink | undefined> {
    const body = RemoteJobProtocol.parse(record.type, record.body);
    if (!body || !this.authorization.isCurrent(record)) return undefined;
    const requestId = 'requestId' in body ? body.requestId : undefined;
    const remoteJobId = 'remoteJobId' in body ? body.remoteJobId : undefined;
    const link = requestId
      ? await this.deps.links.findByRequest(record.peerDeviceId, requestId)
      : remoteJobId ? await this.deps.links.findByRemoteJob(record.peerDeviceId, remoteJobId) : undefined;
    if (!this.authorization.isCurrent(record) || !link || link.role !== 'mirror' ||
      link.peerKeyFingerprint !== record.peerKeyFingerprint || link.peerPairedAt !== record.peerPairedAt) return undefined;
    if (link.peerEpoch) return link.peerEpoch === record.peerEpoch ? link : undefined;
    if (!record.peerEpoch || !await this.deps.links.bindPeerEpoch(link.localJobId, link.localTaskIndex, record.peerEpoch)) return undefined;
    return { ...link, peerEpoch: record.peerEpoch };
  }

  private async failMirror(link: AgentJobRemoteLink, reason: string): Promise<void> {
    const job = await this.deps.jobs.getJob(link.localJobId);
    const task = job?.tasks[link.localTaskIndex];
    if (!job || !task || task.completion || task.returnedAt) return;
    const result: AgentJobResult = {
      label: task.label || task.agentId,
      status: 'error',
      output: reason,
      threadId: '',
      contract: task.contract?.name ?? 'result',
    };
    if (!await this.deps.jobs.recordTaskCompletionOnce(job.jobId, link.localTaskIndex, result)) return;
    await this.deps.jobs.completeJob(job.jobId, [result]);
    const completed = await this.deps.jobs.getJob(job.jobId);
    if (completed) await this.deps.delivery.deliver(completed, [result], link.localTaskIndex, reason);
    this.deps.states.notifyPresentationChange();
  }

  private async onLinkEvent(event: MacLinkEvent): Promise<void> {
    if (event.type === 'dead-letter' && event.channel === 'jobs' && event.error === 'not_granted') {
      const link = await this.deps.links.findByRequest(event.deviceId, event.id);
      if (link?.role === 'mirror') await this.failMirror(link, 'not_granted: the remote device did not allow this jobs request.');
      return;
    }
    if (event.type === 'peer-added' || event.type === 'peer-updated') {
      await this.deps.links.setLinkState(event.peer.deviceId, event.peer.online && event.peer.route !== 'offline' ? event.peer.route : 'down');
      for (const link of await this.deps.links.listForPeer(event.peer.deviceId)) {
        if (link.role === 'mirror' && (link.peerKeyFingerprint !== event.peer.keyFingerprint || link.peerPairedAt !== event.peer.pairedAt)) {
          await this.markLost(link, 'device pairing changed');
        }
      }
      this.deps.states.notifyPresentationChange();
      return;
    }
    if (event.type === 'route-changed') {
      await this.deps.links.setLinkState(event.deviceId, event.to === 'offline' ? 'down' : event.to);
      this.deps.states.notifyPresentationChange();
      return;
    }
    if (event.type === 'peer-revoked') {
      await this.deps.links.setLinkState(event.deviceId, 'down');
      for (const link of await this.deps.links.listForPeer(event.deviceId)) {
        if (link.role === 'mirror') await this.markLost(link, 'device revoked');
      }
      this.deps.states.notifyPresentationChange();
      return;
    }
    if (event.type === 'consumed' && event.channel === 'jobs' && this.pendingMessageThreads.has(event.id)) {
      const threadId = this.pendingMessageThreads.get(event.id) ?? '';
      this.pendingMessageThreads.delete(event.id);
      await this.deps.messaging.markMessagesDelivered([event.id], threadId);
    }
  }

  private requireOutboundGrant(peerDeviceId: string): void {
    if (!this.peerGrant.allowsOutboundJobs(peerDeviceId)) {
      throw new Error(`This device has not been granted permission to use paired device ${ peerDeviceId } for remote jobs.`);
    }
  }

  private body<T>(record: RemoteJobInboxRecord): T {
    const parsed = RemoteJobProtocol.parse(record.type, record.body);
    if (!parsed) throw new TypeError(`Invalid ${ record.type } message in durable remote-job inbox.`);
    return parsed as T;
  }

  private taskStatus(status: string): AgentJobTask['status'] | undefined {
    return ['queued', 'running', 'parked', 'blocked', 'completed', 'error', 'stopped', 'lost'].includes(status)
      ? status as AgentJobTask['status'] : undefined;
  }

  private outputText(value: unknown): string {
    if (typeof value === 'string') return value;
    if (value === undefined) return '';
    try { return JSON.stringify(value) } catch { return String(value) }
  }

  private link(): MacLink {
    return typeof this.deps.link === 'function' ? this.deps.link() : this.deps.link;
  }
}
