// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { PoolClient } from 'pg';

import { MachineWorkflowAdmissionRepository, type WorkflowAdmissionRun } from './Repositories/MachineWorkflowAdmissionRepository.js';

export interface MachineWorkflowBudgetPolicyReader {
  readBudgetPolicy(client?: PoolClient): Promise<unknown>;
}

export interface MachineWorkflowAdmissionClock {
  setInterval(callback: () => void, milliseconds: number): ReturnType<typeof setInterval>;
  clearInterval(timer: ReturnType<typeof setInterval>): void;
}

export interface MachineWorkflowAdmissionSnapshot {
  cap: number | null;
  running: number;
  queued: number;
}

export interface MachineWorkflowStartDecision {
  status: 'running' | 'queued';
  cap: number | null;
}

export type MachineWorkflowEventEmitter = (
  executionId: string,
  workflowId: string,
  eventType: string,
  payload: Record<string, unknown>,
) => Promise<void>;

export type WorkflowRunLauncher = (executionId: string) => Promise<string>;

const DEFAULT_DRAIN_INTERVAL_MS = 3_000;
const UNLIMITED_PROMOTION_BATCH = 2_147_483_647;

/** Serializes machine-wide starts and drains persistent queued workflow executions. */
export class MachineWorkflowAdmission {
  #timer: ReturnType<typeof setInterval> | null = null;
  #draining = false;
  #drainPending = false;

  constructor(
    private readonly repository: MachineWorkflowAdmissionRepository,
    private readonly settingsReader: MachineWorkflowBudgetPolicyReader,
    private readonly launcher: WorkflowRunLauncher,
    private readonly emit: MachineWorkflowEventEmitter,
    private readonly clock: MachineWorkflowAdmissionClock = { setInterval, clearInterval },
    private readonly intervalMs = DEFAULT_DRAIN_INTERVAL_MS,
    private readonly onError: (error: unknown) => void = error => console.error('[workflow-manager] admission drain failed:', error),
  ) {}

  async cap(client?: PoolClient): Promise<number | null> {
    const policy = await this.settingsReader.readBudgetPolicy(client);
    if (!policy || typeof policy !== 'object' || Array.isArray(policy)) return null;
    const machine = (policy as Record<string, unknown>).machine;
    if (!machine || typeof machine !== 'object' || Array.isArray(machine)) return null;
    const configured = (machine as Record<string, unknown>).max_concurrent_workers;
    return typeof configured === 'number' && Number.isSafeInteger(configured) && configured >= 0 ? configured : null;
  }

  /** Caller holds the workflow-specific admission lock and transaction. */
  async decideStart(client: PoolClient, parentExecutionId?: string | null): Promise<MachineWorkflowStartDecision> {
    if (parentExecutionId) return { status: 'running', cap: null };
    await this.repository.lockMachine(client);
    const cap = await this.cap(client);
    const queued = await this.repository.hasEligibleQueuedTopLevel(client);
    if (cap === null) return { status: queued ? 'queued' : 'running', cap };
    const running = await this.repository.countRunningTopLevel(client);
    return { status: running >= cap || queued ? 'queued' : 'running', cap };
  }

  async snapshot(): Promise<MachineWorkflowAdmissionSnapshot> {
    const [cap, counts] = await Promise.all([this.cap(), this.repository.counts()]);
    return { cap, ...counts };
  }

  /** Promote oldest persistent queue entries while capacity is available, then launch them. */
  async drain(): Promise<void> {
    if (this.#draining) {
      this.#drainPending = true;
      return;
    }

    this.#draining = true;
    let failure: unknown;
    let failed = false;
    try {
      do {
        this.#drainPending = false;
        try {
          await this.drainOnce();
        } catch (error) {
          if (!failed) {
            failure = error;
            failed = true;
          }
        }
      } while (this.#drainPending);
    } finally {
      this.#draining = false;
    }
    if (failed) throw failure;
  }

  private async drainOnce(): Promise<void> {
    const { invalid, promoted } = await this.repository.withTransaction(async(client) => {
      await this.repository.lockMachine(client);
      const cap = await this.cap(client);
      const invalid = await this.repository.failUnlaunchableQueued(client);
      const running = await this.repository.countRunningTopLevel(client);
      const available = cap === null
        ? UNLIMITED_PROMOTION_BATCH
        : Math.min(UNLIMITED_PROMOTION_BATCH, Math.max(0, cap - running));
      const promoted = available > 0 ? await this.repository.promoteQueued(client, available) : [];
      return { invalid, promoted };
    });

    for (const run of invalid) await this.emitSafely(run, 'workflow_failed', { error: 'workflow_unavailable' });
    for (const run of promoted) {
      await this.emitSafely(run, 'workflow_started', { workflowName: run.workflow_name ?? '' });
      try {
        // Submit in FIFO order without blocking manager startup on runner handshakes.
        void this.launcher(run.execution_id).catch(error => {
          void this.handleLaunchFailure(run.execution_id, error).catch(failure => this.onError(failure));
        });
      } catch (error) {
        void this.handleLaunchFailure(run.execution_id, error).catch(failure => this.onError(failure));
      }
    }
  }

  async start(): Promise<void> {
    if (this.#timer) return;
    await this.drain();
    this.#timer = this.clock.setInterval(() => {
      void this.drain().catch(error => this.onError(error));
    }, this.intervalMs);
    (this.#timer as ReturnType<typeof setInterval> & { unref?: () => void }).unref?.();
  }

  stop(): void {
    if (!this.#timer) return;
    this.clock.clearInterval(this.#timer);
    this.#timer = null;
  }

  private async emitSafely(run: WorkflowAdmissionRun, type: string, payload: Record<string, unknown>): Promise<void> {
    try {
      await this.emit(run.execution_id, run.workflow_id, type, payload);
    } catch (error) {
      this.onError(error);
    }
  }

  private async handleLaunchFailure(executionId: string, error: unknown): Promise<void> {
    this.onError(error);
    try {
      const failed = await this.repository.failUnownedRunnerLaunch(executionId);
      if (failed) await this.emitSafely(failed, 'workflow_failed', { error: 'runner_launch_failed' });
    } catch (settleError) {
      this.onError(settleError);
    }
    try {
      await this.drain();
    } catch (drainError) {
      this.onError(drainError);
    }
  }
}
