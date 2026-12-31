// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { randomUUID } from 'node:crypto';
import type { MacLink } from '../../../../main/macLink/MacLinkContract';
import { MacLinkPort } from './MacLinkPort';
import { normalizeContract } from '../../../tools/agents/contract';
import type { AgentJob, AgentJobResult, AgentJobTask } from '../../../tools/agents/jobRegistry';
import type { AgentJobService } from '../AgentJobService';
import type { JobRuntimeRegistry } from '../JobRuntimeRegistry';
import type { JobCompletionDelivery } from '../../../tools/agents/jobDelivery';
import { RemoteMirrorAbortScope } from './RemoteMirrorAbortScope';
import { RemoteDeviceDirectory, type RemoteDeviceSummary } from './RemoteDeviceDirectory';
import type { AgentJobRemoteLinkStore, RemoteJobLinkState } from '../../Repositories/AgentJobRemoteLinkRepository';
import { RemoteJobPayloadCodec } from './RemoteJobPayloadCodec';
import type { RemoteJobSpawnBody, RemoteSpawnTask } from './RemoteJobProtocol';

export interface RemoteSpawnParent { parentChannel: string; parentThreadId?: string; parentAgentId?: string; parentDepth: number }
export type RemoteSpawnInput = Omit<RemoteSpawnTask, 'contract' | 'taskIndex'> & { targetDevice: string; contract?: unknown };
export interface RemoteSpawnDispatchResult { job: AgentJob; device: RemoteDeviceSummary; requestId: string; error?: string }

export interface RemoteSpawnDispatcherDependencies {
  devices: Pick<RemoteDeviceDirectory, 'resolve'>;
  links: Pick<AgentJobRemoteLinkStore, 'create' | 'findByLocalTask' | 'recordStopSent'>;
  jobs: Pick<AgentJobService, 'createJob' | 'getJob' | 'updateJobTask' | 'completeJob' | 'recordTaskCompletionOnce'>;
  runtime: Pick<JobRuntimeRegistry, 'abortScopes'>;
  delivery: Pick<JobCompletionDelivery, 'deliver'>;
  startRemoteJobs: () => Promise<void>;
  link?: MacLink | (() => MacLink);
  codec?: RemoteJobPayloadCodec;
  now?: () => number;
  createId?: () => string;
}
type DurableRemoteTask = NonNullable<AgentJobTask['remote']> & { spawnBody?: RemoteJobSpawnBody };

/** Creates one durable mirror per remote task and records the exact request before first send. */
export class RemoteSpawnDispatcher {
  private readonly linkSource: MacLink | (() => MacLink);
  private readonly codec: RemoteJobPayloadCodec;
  private readonly now: () => number;
  private readonly createId: () => string;

  constructor(private readonly dependencies: RemoteSpawnDispatcherDependencies) {
    this.linkSource = dependencies.link ?? (() => MacLinkPort.instance());
    this.codec = dependencies.codec ?? new RemoteJobPayloadCodec();
    this.now = dependencies.now ?? Date.now;
    this.createId = dependencies.createId ?? randomUUID;
  }

  async dispatch(task: RemoteSpawnInput, parent: RemoteSpawnParent): Promise<RemoteSpawnDispatchResult> {
    if (!task.targetDevice) throw new Error('targetDevice is required for remote dispatch.');
    const parentThreadId = parent.parentThreadId?.trim();
    if (!parentThreadId) throw new Error('Cannot launch a remote task without a parent threadId; paired-device jobs need a thread for state and results.');
    await this.dependencies.startRemoteJobs();
    const resolution = this.dependencies.devices.resolve(task.targetDevice);
    if (!resolution.ok) throw new Error(resolution.error);
    if (resolution.device.self) throw new Error('The current device is a local target; use the normal hidden spawn path.');
    const requestId = this.createId();
    const device = resolution.device;
    const link = this.link();
    const pairedPeer = link.peer(device.deviceId);
    if (!pairedPeer) throw new Error(`Device "${ device.name }" is no longer paired. Use agents/list_paired_devices to refresh the paired devices.`);
    if (!pairedPeer.grants.thisMacCanUse) throw new Error(`This device has not been granted permission to use ${ device.name } for remote jobs.`);
    const agentId = task.agentId?.trim() || parent.parentAgentId || parent.parentChannel;
    const taskRecord: AgentJobTask = {
      agentId,
      label: task.label?.trim() || task.agentId?.trim() || agentId || device.name,
      prompt: task.prompt,
      ...(task.contract !== undefined ? { contract: normalizeContract(task.contract) } : {}),
      ...(task.provider ? { provider: task.provider.trim() } : {}),
      ...(task.model ? { model: task.model.trim() } : {}),
      remote: { deviceId: device.deviceId, requestId, ...(task.runLocation ? { runLocation: task.runLocation } : {}) },
      runLocation: 'remote',
      status: 'queued',
      visibility: 'hidden',
      spawnMode: 'async',
      depth: parent.parentDepth + 1,
    };
    const job = await this.dependencies.jobs.createJob([taskRecord], parent.parentChannel, parentThreadId, { visibility: 'hidden', parentAgentId: parent.parentAgentId });
    const spawnBody = this.spawnBody(task, parent, parentThreadId, requestId, job.jobId, link.localDeviceId());
    await this.dependencies.jobs.updateJobTask(job.jobId, 0, {
      remote: { ...taskRecord.remote!, spawnBody } as DurableRemoteTask,
    });
    const durableJob = await this.dependencies.jobs.getJob(job.jobId) ?? job;
    const linkState: RemoteJobLinkState = device.route === 'offline' ? 'down' : device.route;
    try {
      await this.dependencies.links.create({
        localJobId: job.jobId, localTaskIndex: 0, role: 'mirror', peerDeviceId: device.deviceId, peerDeviceName: device.name,
        requestId, parentThreadId, peerKeyFingerprint: pairedPeer.keyFingerprint, peerPairedAt: pairedPeer.pairedAt, linkState,
      });
    } catch (error) {
      const message = `Could not persist remote-job link: ${(error as Error).message}`;
      await this.failMirror(durableJob, message);
      return { job: await this.dependencies.jobs.getJob(job.jobId) ?? durableJob, device, requestId, error: message };
    }
    this.dependencies.runtime.abortScopes.set(job.jobId, new RemoteMirrorAbortScope(job.jobId, 0, this.dependencies.links, () => this.link(), this.codec, this.now, this.createId));
    try {
      const payloads = this.codec.encode('job.spawn', spawnBody);
      for (const payload of payloads) await this.link().send(device.deviceId, 'jobs', payload.type, payload.body, { id: requestId });
      return { job: durableJob, device, requestId };
    } catch (error) {
      const message = (error as { code?: string; message?: string })?.code === 'secret_detected'
        ? 'Remote spawn was blocked because the device link detected sensitive data; no raw retry was attempted.'
        : `Could not send remote spawn request: ${(error as Error).message}`;
      await this.failMirror(durableJob, message);
      return { job: await this.dependencies.jobs.getJob(job.jobId) ?? durableJob, device, requestId, error: message };
    }
  }

  private spawnBody(task: RemoteSpawnInput, parent: RemoteSpawnParent, parentThreadId: string, requestId: string, jobId: string, deviceId: string): RemoteJobSpawnBody {
    const input: RemoteJobSpawnBody = {
      v: 1,
      requestId,
      parent: { deviceId, jobId, taskIndex: 0, threadId: parentThreadId, depth: parent.parentDepth },
      task: { taskIndex: 0, ...(task.agentId ? { agentId: task.agentId } : {}), ...(task.label ? { label: task.label } : {}), prompt: task.prompt,
        ...(task.contract !== undefined ? { contract: normalizeContract(task.contract) } : {}), ...(task.model ? { model: task.model } : {}),
        ...(task.provider ? { provider: task.provider } : {}), ...(task.runLocation ? { runLocation: task.runLocation } : {}) },
    };
    return this.codec.encode('job.spawn', input)[0].body as RemoteJobSpawnBody;
  }

  private async failMirror(job: AgentJob, message: string): Promise<void> {
    const task = job.tasks[0];
    const result: AgentJobResult = { label: task?.label ?? 'remote task', status: 'error', output: message, threadId: '', contract: task?.contract?.name ?? 'result' };
    if (!await this.dependencies.jobs.recordTaskCompletionOnce(job.jobId, 0, result)) return;
    await this.dependencies.jobs.completeJob(job.jobId, [result]);
    const completed = await this.dependencies.jobs.getJob(job.jobId);
    if (completed) await this.dependencies.delivery.deliver(completed, [result], 0, message);
  }

  private link(): MacLink {
    return typeof this.linkSource === 'function' ? this.linkSource() : this.linkSource;
  }
}
