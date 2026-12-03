// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { DataDiskHealthStatus } from '@pkg/backend/sullaRuntime/DataDiskHealthService';
import type { ToolExecutionContext } from '../tools/executionContext';

import type { AgentContainerRuntimeBinding, AgentContainerRuntimeRegistry } from './AgentContainerRuntimeRegistry';

export const MAX_LIVE_AGENT_CONTAINERS = 24;
export const MIN_FREE_AGENT_DISK_BYTES = 3 * 1024 ** 3;
export const AGENT_CONTAINER_INVENTORY_LABEL = 'com.sulla.workload=agent';
export const AGENT_ADMISSION_PROBE_TIMEOUT_MS = 5_000;

export interface AgentContainerAdmissionRuntime {
  list(label?: string, signal?: AbortSignal, timeoutMs?: number): Promise<any[]>;
  inspect(id: string, signal?: AbortSignal, timeoutMs?: number): Promise<any>;
}

export interface AgentContainerDiskReader {
  read(signal?: AbortSignal): Promise<DataDiskHealthStatus>;
}

/** A retryable, resource-free deferral; callers sleep outside the lifecycle attempt. */
export class AgentContainerAdmissionDeferredError extends Error {
  readonly retryable = true;

  constructor(readonly reason: string, readonly detail: string) {
    super(reason);
    this.name = 'AgentContainerAdmissionDeferredError';
  }
}

/** Non-retryable: an admission deferral whose launch-owned prep was not confirmed released. */
export class AgentContainerAdmissionCleanupError extends Error {
  readonly retryable = false;

  constructor(readonly reason: string) {
    super(`Agent-container admission stopped because launch cleanup could not confirm release: ${ reason }`);
    this.name = 'AgentContainerAdmissionCleanupError';
  }
}

/** Stateless checks against guest Docker inventory and a fresh guest /mnt/data df sample. */
export class AgentContainerLaunchAdmission {
  constructor(
    private readonly runtime: AgentContainerAdmissionRuntime,
    private readonly disk: AgentContainerDiskReader,
    private readonly registry: AgentContainerRuntimeRegistry,
  ) {}

  async assertInitialAdmission(signal?: AbortSignal, parentContext?: ToolExecutionContext): Promise<void> {
    this.throwIfAborted(signal);
    const [inventoryResult, diskResult] = await Promise.allSettled([
      this.runtime.list(AGENT_CONTAINER_INVENTORY_LABEL, signal, AGENT_ADMISSION_PROBE_TIMEOUT_MS),
      this.disk.read(signal),
    ]);
    this.throwIfAborted(signal);

    const reasons: string[] = [];
    if (inventoryResult.status === 'rejected') {
      reasons.push('agent-container inventory is unavailable');
    } else {
      const liveCount = inventoryResult.value.filter(container => this.isRelevantContainer(container)).length;
      if (liveCount >= MAX_LIVE_AGENT_CONTAINERS && !await this.hasVerifiedRunningParent(signal, parentContext)) {
        reasons.push(`all ${ MAX_LIVE_AGENT_CONTAINERS } agent-container slots are occupied`);
      }
    }

    const disk = diskResult.status === 'fulfilled' ? diskResult.value : undefined;
    const diskReason = this.diskWaitReason(disk);
    if (diskReason) reasons.push(diskReason);
    this.throwIfAborted(signal);
    if (reasons.length) {
      throw new AgentContainerAdmissionDeferredError(reasons.join(' and '), 'Initial agent-container admission was not proven safe.');
    }
  }

  /** Fresh disk-only guard immediately before each agent Docker create dispatch. */
  async assertDiskBeforeCreate(signal?: AbortSignal): Promise<void> {
    this.throwIfAborted(signal);
    let disk: DataDiskHealthStatus | undefined;
    try {
      disk = await this.disk.read(signal);
    } catch { /* An unreadable sample is a deferral, never evidence of free space. */ }
    this.throwIfAborted(signal);
    const reason = this.diskWaitReason(disk);
    if (reason) throw new AgentContainerAdmissionDeferredError(reason, 'Fresh pre-create VM data-disk sample was not safe.');
  }

  private async hasVerifiedRunningParent(signal?: AbortSignal, parentContext?: ToolExecutionContext): Promise<boolean> {
    const binding = parentContext ? this.registry.admissionParent(parentContext) : this.registry.current();
    if (!binding || !this.isEligibleParentBinding(binding) || !this.registry.isAdmissionParentCurrent(binding)) return false;
    try {
      const details = await this.runtime.inspect(binding.containerId!, signal, AGENT_ADMISSION_PROBE_TIMEOUT_MS);
      this.throwIfAborted(signal);
      if (!this.registry.isAdmissionParentCurrent(binding)) return false;
      const labels = details?.Config?.Labels ?? {};
      return details?.Id === binding.containerId &&
        details?.Name?.replace(/^\//, '') === binding.podId &&
        details?.State?.Running === true && details?.State?.Paused !== true && details?.State?.Restarting !== true &&
        labels['com.sulla.workload'] === 'agent' &&
        labels['com.sulla.job-id'] === binding.jobId &&
        labels['com.sulla.task-index'] === String(binding.taskIndex) &&
        labels['com.sulla.capability-jti'] === binding.generationId &&
        labels['com.sulla.subject'] === binding.subject &&
        labels['com.sulla.device-id'] === binding.deviceId &&
        this.optionalLabelMatches(labels, 'com.sulla.thread-id', binding.threadId) &&
        this.optionalLabelMatches(labels, 'com.sulla.agent-id', binding.agentId) &&
        this.optionalLabelMatches(labels, 'com.sulla.org-id', binding.orgId);
    } catch {
      this.throwIfAborted(signal);
      return false;
    }
  }

  private isEligibleParentBinding(binding: AgentContainerRuntimeBinding): boolean {
    return /^[a-f0-9]{64}$/.test(binding.containerId ?? '') && !!binding.generationId &&
      Number.isSafeInteger(binding.taskIndex) && !!binding.jobId && !!binding.subject && !!binding.deviceId;
  }

  private optionalLabelMatches(labels: Record<string, string>, label: string, expected?: string): boolean {
    return (labels[label] || undefined) === expected;
  }

  private isRelevantContainer(container: any): boolean {
    const state = String(container?.State ?? container?.Status ?? '').trim().toLowerCase();
    if (/^(?:dead|exited)(?:\b|\s|\()/i.test(state)) return false;
    if (/^(?:running|created|restarting|paused|removing)(?:\b|\s|\()/i.test(state)) return true;
    // A labeled row with an unrecognized state is counted conservatively.
    return true;
  }

  private diskWaitReason(disk?: DataDiskHealthStatus): string | undefined {
    if (!disk || disk.state === 'unknown' || disk.freeBytes === null) return 'VM data-disk free space is unavailable';
    if (disk.freeBytes < MIN_FREE_AGENT_DISK_BYTES) return 'VM data disk has less than 3 GiB free';
    return undefined;
  }

  private throwIfAborted(signal?: AbortSignal): void {
    if (!signal?.aborted) return;
    const error = new Error('Agent-container launch was aborted while waiting for capacity.');
    error.name = 'AbortError';
    throw error;
  }
}

/** Abortable exponential jitter used between fresh, stateless admission attempts. */
export class AgentContainerAdmissionBackoff {
  constructor(private readonly random: () => number = Math.random) {}

  wait(attempt: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(this.abortError());
    const ceiling = Math.min(30_000, 1_000 * 2 ** Math.min(5, Math.max(0, attempt)));
    const delay = Math.max(250, Math.round(ceiling * (0.5 + this.random() * 0.5)));
    return new Promise((resolve, reject) => {
      const finish = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        resolve();
      };
      const abort = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        reject(this.abortError());
      };
      const timer = setTimeout(finish, delay);
      signal?.addEventListener('abort', abort, { once: true });
    });
  }

  private abortError(): Error {
    const error = new Error('Agent-container launch was aborted during the admission backoff.');
    error.name = 'AbortError';
    return error;
  }
}
