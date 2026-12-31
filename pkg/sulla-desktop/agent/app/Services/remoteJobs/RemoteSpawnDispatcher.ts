// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { randomUUID } from 'node:crypto';
import type { MacLink } from '../../../../main/macLink/MacLinkContract';
import { MacLinkRegistry } from '../../../../main/macLink/MacLinkRegistry';
import { normalizeContract } from '../../../tools/agents/contract';
import { completeJob, createJob, getJob, recordTaskCompletionOnce, type AgentJob, type AgentJobResult, type AgentJobTask } from '../../../tools/agents/jobRegistry';
import { agentJobProvider } from '../../Providers/AgentJobServiceProvider';
import { RemoteMirrorAbortScope } from './RemoteMirrorAbortScope';
import { RemoteDeviceDirectory, type RemoteDeviceSummary } from './RemoteDeviceDirectory';
import type { AgentJobRemoteLinkStore, RemoteJobLinkState } from '../../Repositories/AgentJobRemoteLinkRepository';
import { AgentJobRemoteLinkRepository } from './AgentJobRemoteLinkRepository';
import { RemoteJobPayloadCodec } from './RemoteJobPayloadCodec';
import type { RemoteSpawnTask } from './RemoteJobProtocol';

export interface RemoteSpawnParent { parentChannel: string; parentThreadId?: string; parentAgentId?: string; parentDepth: number }
export type RemoteSpawnInput = Omit<RemoteSpawnTask, 'contract' | 'taskIndex'> & { targetDevice: string; contract?: unknown };
export interface RemoteSpawnDispatchResult { job: AgentJob; device: RemoteDeviceSummary; requestId: string; error?: string }
type CreateMirrorJob = typeof createJob;

/** Creates one durable mirror per remote task and records the request before first send. */
export class RemoteSpawnDispatcher {
  constructor(
    private readonly devices: RemoteDeviceDirectory = new RemoteDeviceDirectory(),
    private readonly links: Pick<AgentJobRemoteLinkStore, 'create' | 'findByLocalTask' | 'recordStopSent'> = new AgentJobRemoteLinkRepository(),
    private readonly link: MacLink = MacLinkRegistry.instance(),
    private readonly codec: RemoteJobPayloadCodec = new RemoteJobPayloadCodec(),
    private readonly createMirrorJob: CreateMirrorJob = createJob,
    private readonly now: () => number = Date.now,
    private readonly createId: () => string = randomUUID,
  ) {}

  async dispatch(task: RemoteSpawnInput, parent: RemoteSpawnParent): Promise<RemoteSpawnDispatchResult> {
    if (!task.targetDevice) throw new Error('targetDevice is required for remote dispatch.');
    await agentJobProvider.startRemoteJobs();
    const resolution = this.devices.resolve(task.targetDevice);
    if (!resolution.ok) throw new Error(resolution.error);
    if (resolution.device.self) throw new Error('The current Mac is a local target; use the normal hidden spawn path.');
    const requestId = this.createId();
    const device = resolution.device;
    const pairedPeer = this.link.peer(device.deviceId);
    if (!pairedPeer) throw new Error(`Device "${ device.name }" is no longer paired. Use agents/list_devices to refresh the paired Macs.`);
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
    const job = await this.createMirrorJob([taskRecord], parent.parentChannel, parent.parentThreadId, { visibility: 'hidden', parentAgentId: parent.parentAgentId });
    const linkState: RemoteJobLinkState = device.route === 'offline' ? 'down' : device.route;
    try {
      await this.links.create({
        localJobId: job.jobId, localTaskIndex: 0, role: 'mirror', peerDeviceId: device.deviceId, peerDeviceName: device.name,
        requestId, parentThreadId: parent.parentThreadId ?? '', peerKeyFingerprint: pairedPeer.keyFingerprint, peerPairedAt: pairedPeer.pairedAt, linkState,
      });
    } catch (error) {
      const message = `Could not persist remote-job link: ${(error as Error).message}`;
      await this.failMirror(job, message);
      return { job: await getJob(job.jobId) ?? job, device, requestId, error: message };
    }
    agentJobProvider.runtime.abortScopes.set(job.jobId, new RemoteMirrorAbortScope(job.jobId, 0, this.links, this.link, this.codec, this.now, this.createId));
    try {
      const payloads = this.codec.encode('job.spawn', {
        v: 1,
        requestId,
        parent: { deviceId: this.link.localDeviceId(), jobId: job.jobId, taskIndex: 0, threadId: parent.parentThreadId ?? '', depth: parent.parentDepth },
        task: { taskIndex: 0, ...(task.agentId ? { agentId: task.agentId } : {}), ...(task.label ? { label: task.label } : {}), prompt: task.prompt,
          ...(task.contract !== undefined ? { contract: normalizeContract(task.contract) } : {}), ...(task.model ? { model: task.model } : {}), ...(task.provider ? { provider: task.provider } : {}), ...(task.runLocation ? { runLocation: task.runLocation } : {}) },
      });
      for (const payload of payloads) await this.link.send(device.deviceId, 'jobs', payload.type, payload.body, { id: requestId });
      return { job, device, requestId };
    } catch (error) {
      const message = (error as { code?: string; message?: string })?.code === 'secret_detected'
        ? 'Remote spawn was blocked because Mac Link detected sensitive data; no raw retry was attempted.'
        : `Could not send remote spawn request: ${(error as Error).message}`;
      await this.failMirror(job, message);
      return { job: await getJob(job.jobId) ?? job, device, requestId, error: message };
    }
  }

  private async failMirror(job: AgentJob, message: string): Promise<void> {
    const task = job.tasks[0];
    const result: AgentJobResult = { label: task?.label ?? 'remote task', status: 'error', output: message, threadId: '', contract: task?.contract?.name ?? 'result' };
    if (!await recordTaskCompletionOnce(job.jobId, 0, result)) return;
    await completeJob(job.jobId, [result]);
    const completed = await getJob(job.jobId);
    if (completed) await agentJobProvider.delivery.deliver(completed, [result], 0, message);
  }
}
