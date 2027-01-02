// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'node:crypto';

import { AgentContainerMountCompatibilityError, AgentContainerWorkspacePolicy } from './AgentContainerWorkspacePolicy';
import { AgentProviderWorkspaceResolver } from './AgentProviderWorkspace';

import type { ContainerRuntimeDriver } from '@pkg/runtime/containerRuntime';

const CANONICAL_IMAGE_ID = /^sha256:[a-f0-9]{64}$/i;

export interface RetainedAgentContainerIdentity {
  jobId: string;
  taskIndex: number;
  threadId: string;
  subject: string;
  deviceId: string;
  launchKind: 'chat' | 'delegated';
  agentId?: string;
  orgId?: string;
  expectedImageId?: string;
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

/** Receives the reason a retained container was passed over for a fresh launch. */
export interface AgentContainerRecoveryLog {
  warn(message: string): void;
}

/**
 * Resolves only stopped, identity-matched containers that own a local workspace layer.
 * A newest match with an older mount or workspace layout is never started: it is
 * reported as "no retained workspace" so the caller launches a fresh verified
 * container, and the old one is left untouched for the 24 h prune.
 */
export class AgentContainerWorkspaceRecovery {
  constructor(
    private readonly runtime: ContainerRuntimeDriver,
    private readonly workspaceResolver = new AgentProviderWorkspaceResolver(),
    private readonly workspacePolicy = new AgentContainerWorkspacePolicy(),
    private readonly log: AgentContainerRecoveryLog = { warn: message => console.warn(message) },
  ) {}

  async find(identity: RetainedAgentContainerIdentity): Promise<RetainedAgentContainer | undefined> {
    const entries = await this.runtime.list('com.sulla.workload=agent');
    const candidates: RetainedAgentContainer[] = [];
    const unsupported: Array<{ name: string; reason: string; details: any }> = [];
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
      if (!this.matchesIdentity(labels, identity)) continue;

      const name = details.Name?.replace(/^\//, '') ?? entry.Names;
      if (!name) continue;
      if (details?.State?.Running === true || details?.State?.Status === 'running' || details?.State?.Restarting === true) {
        throw new AgentContainerAlreadyRunningError(name);
      }
      if (labels['com.sulla.workspace-mode'] !== 'container-local-v1') {
        unsupported.push({ name, reason: 'legacy workspace mode', details });
        continue;
      }

      try {
        this.workspacePolicy.assertContainerMounts(details);
      } catch (error) {
        if (!(error instanceof AgentContainerMountCompatibilityError)) throw error;
        unsupported.push({ name, reason: error.message, details });
        continue;
      }

      const workingDir = details?.Config?.WorkingDir ?? '';
      try {
        this.workspaceResolver.containerLocalPathFromInventory(workingDir);
      } catch {
        unsupported.push({ name, reason: 'working directory is not container-local', details });
        continue;
      }
      const mountedWorkspace = details?.Mounts?.some((mount: any) => {
        const destination = mount.Destination ?? '';
        return destination === workingDir || workingDir.startsWith(`${ destination }/`) || destination.startsWith(`${ workingDir }/`);
      });
      if (mountedWorkspace) {
        unsupported.push({ name, reason: 'working directory is a mount', details });
        continue;
      }

      if (identity.launchKind === 'chat' && identity.expectedImageId && CANONICAL_IMAGE_ID.test(identity.expectedImageId)) {
        const containerImageId = typeof details?.Image === 'string' ? details.Image.trim().toLowerCase() : '';
        if (containerImageId !== identity.expectedImageId.trim().toLowerCase()) {
          unsupported.push({ name, reason: 'base image changed', details });
          continue;
        }
      }

      candidates.push({ id: details.Id ?? listedId, name, capabilityJti: labels['com.sulla.capability-jti'], details });
    }

    const running = candidates.find(candidate => candidate.details?.State?.Running === true || candidate.details?.State?.Status === 'running');
    if (running) throw new AgentContainerAlreadyRunningError(running.name);
    const retained = candidates
      .filter(candidate => candidate.details?.State?.Running === false && candidate.details?.State?.Status === 'exited' && candidate.details?.State?.Restarting !== true)
      .sort((left, right) => String(right.details?.Created ?? '').localeCompare(String(left.details?.Created ?? '')))[0];
    const newestUnsupported = unsupported.sort((left, right) => String(right.details?.Created ?? '').localeCompare(String(left.details?.Created ?? '')))[0];
    if (newestUnsupported && (!retained || String(newestUnsupported.details?.Created ?? '') >= String(retained.details?.Created ?? ''))) {
      this.log.warn(`[AgentContainer] Retained container ${ newestUnsupported.name } uses an unsupported layout (${ newestUnsupported.reason }); `
        + 'leaving it untouched for pruning and starting a fresh container');
      return undefined;
    }
    return retained;
  }

  /**
   * Removes every RUNNING container that matches this task identity. Only the
   * task's live owner (the spawn_agent runner resuming after a park) may call
   * this: a matching container that is still running while the owner was
   * parked is a stray duplicate copy (for example a dormant wake turn that
   * raced the park). It is force-removed, not stopped, so the stray turn's own
   * later close finds nothing to stop and can never take down the owner's
   * resumed container. Exited (retained) containers are left untouched so the
   * owner can resume its own checkout. Returns the removed container names.
   */
  async evictRunningDuplicates(identity: RetainedAgentContainerIdentity): Promise<string[]> {
    const removed: string[] = [];
    for (const entry of await this.runtime.list('com.sulla.workload=agent')) {
      const listedId = entry.ID ?? entry.Id;
      if (!listedId) continue;
      let details: any;
      try {
        details = await this.runtime.inspect(listedId);
      } catch (error) {
        if (/no such (container|object)|not found/i.test(String(error))) continue;
        throw error;
      }
      if (!this.matchesIdentity(details?.Config?.Labels ?? {}, identity)) continue;
      const running = details?.State?.Running === true || details?.State?.Status === 'running' || details?.State?.Restarting === true;
      if (!running) continue;
      const name = details.Name?.replace(/^\//, '') ?? entry.Names ?? listedId;
      this.log.warn(`[AgentContainer] DUPLICATE AGENT COPY: job ${ identity.jobId } task ${ identity.taskIndex } thread ${ identity.threadId } `
        + `has a second running container ${ name } while its owner resumes; force-removing the stray copy so exactly one copy survives`);
      await this.runtime.remove(details.Id ?? listedId, true);
      removed.push(name);
    }
    return removed;
  }

  private matchesIdentity(labels: Record<string, string>, identity: RetainedAgentContainerIdentity): boolean {
    return labels['com.sulla.workload'] === 'agent' && labels['com.sulla.launch-kind'] === identity.launchKind &&
      labels['com.sulla.job-id'] === identity.jobId && labels['com.sulla.task-index'] === String(identity.taskIndex) &&
      Boolean(labels['com.sulla.capability-jti']) && labels['com.sulla.thread-id'] === identity.threadId &&
      labels['com.sulla.subject'] === identity.subject && labels['com.sulla.device-id'] === identity.deviceId &&
      (!identity.agentId || labels['com.sulla.agent-id'] === identity.agentId) &&
      (labels['com.sulla.org-id'] ?? '') === (identity.orgId ?? '');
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
