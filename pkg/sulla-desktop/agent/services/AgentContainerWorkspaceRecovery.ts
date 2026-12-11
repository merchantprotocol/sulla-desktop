// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'node:crypto';

import { AgentProviderWorkspaceResolver } from './AgentProviderWorkspace';

import type { ContainerRuntimeDriver } from '@pkg/runtime/containerRuntime';

export interface RetainedAgentContainerIdentity {
  jobId: string;
  taskIndex: number;
  threadId: string;
  subject: string;
  deviceId: string;
  launchKind: 'chat' | 'delegated';
  agentId?: string;
  orgId?: string;
}

export interface RetainedAgentContainer {
  id: string;
  name: string;
  capabilityJti: string;
  details: any;
}

/** A matching retained container is live, so starting a second resume is unsafe. */
export class AgentContainerAlreadyRunningError extends Error {
  constructor(containerName: string) {
    super(`Matching agent container ${ containerName } is already running`);
    this.name = 'AgentContainerAlreadyRunningError';
  }
}

/** Gives every fresh attempt a new generation name without replacing retained layers. */
export class AgentContainerNameGenerator {
  constructor(private readonly createId: () => string = () => crypto.randomUUID()) {}

  next(jobId: string, taskIndex: number): string {
    const safeJobId = jobId.replace(/[^a-zA-Z0-9_.-]/g, '-').slice(0, 80);
    const generation = this.createId().replace(/[^a-zA-Z0-9]/g, '').slice(0, 12);
    if (!safeJobId || !Number.isSafeInteger(taskIndex) || taskIndex < 0 || generation.length < 8) {
      throw new Error('Invalid worker container generation identity');
    }
    return `sulla-agent-${ safeJobId }-${ taskIndex }-${ generation }`;
  }
}

/** Resolves only stopped, identity-matched containers that own a local workspace layer. */
export class AgentContainerWorkspaceRecovery {
  constructor(
    private readonly runtime: ContainerRuntimeDriver,
    private readonly workspaceResolver = new AgentProviderWorkspaceResolver(),
  ) {}

  async find(identity: RetainedAgentContainerIdentity): Promise<RetainedAgentContainer | undefined> {
    const entries = await this.runtime.list('com.sulla.workload=agent');
    const candidates: RetainedAgentContainer[] = [];
    for (const entry of entries) {
      const listedId = entry.ID ?? entry.Id;
      if (!listedId) continue;
      let details: any;
      try {
        details = await this.runtime.inspect(listedId);
      } catch (error) {
        if (/no such (container|object)|not found/i.test(String(error))) continue;
        throw error;
      }
      const labels = details?.Config?.Labels ?? {};
      if (labels['com.sulla.workload'] !== 'agent' || labels['com.sulla.launch-kind'] !== identity.launchKind ||
        labels['com.sulla.workspace-mode'] !== 'container-local-v1' || labels['com.sulla.job-id'] !== identity.jobId ||
        labels['com.sulla.task-index'] !== String(identity.taskIndex) || !labels['com.sulla.capability-jti'] ||
        labels['com.sulla.thread-id'] !== identity.threadId || labels['com.sulla.subject'] !== identity.subject ||
        labels['com.sulla.device-id'] !== identity.deviceId ||
        (identity.agentId && labels['com.sulla.agent-id'] !== identity.agentId) ||
        (labels['com.sulla.org-id'] ?? '') !== (identity.orgId ?? '')) continue;

      const workingDir = details?.Config?.WorkingDir ?? '';
      try {
        this.workspaceResolver.containerLocalPathFromInventory(workingDir);
      } catch {
        continue;
      }
      const mountedWorkspace = details?.Mounts?.some((mount: any) => {
        const destination = mount.Destination ?? '';
        return destination === workingDir || workingDir.startsWith(`${ destination }/`) || destination.startsWith(`${ workingDir }/`);
      });
      if (mountedWorkspace) continue;

      const name = details.Name?.replace(/^\//, '') ?? entry.Names;
      if (!name) continue;
      candidates.push({ id: details.Id ?? listedId, name, capabilityJti: labels['com.sulla.capability-jti'], details });
    }

    const running = candidates.find(candidate => candidate.details?.State?.Running === true || candidate.details?.State?.Status === 'running');
    if (running) throw new AgentContainerAlreadyRunningError(running.name);
    return candidates
      .filter(candidate => candidate.details?.State?.Running === false && candidate.details?.State?.Status === 'exited' && candidate.details?.State?.Restarting !== true)
      .sort((left, right) => String(right.details?.Created ?? '').localeCompare(String(left.details?.Created ?? '')))[0];
  }

  async findForResume(
    identity: RetainedAgentContainerIdentity,
    messages: Array<{ role?: string; content?: unknown }>,
    missingWorkspaceNotice: string,
  ): Promise<RetainedAgentContainer | undefined> {
    const retained = await this.find(identity);
    if (!retained) this.appendNoticeToPrompt(messages, missingWorkspaceNotice);
    return retained;
  }

  async start(container: RetainedAgentContainer): Promise<void> {
    await this.runtime.start(container.id);
  }

  appendNoticeToPrompt(messages: Array<{ role?: string; content?: unknown }>, notice: string): void {
    const prompt = [...messages].reverse().find(message => message.role === 'user');
    if (typeof prompt?.content !== 'string' || prompt.content.includes(notice)) return;
    prompt.content += `\n\n[Workspace recovery notice] ${ notice }`;
  }
}
