// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentContainerInventoryPort } from './AgentContainerInventory';
import type { AgentContainerJobRegistryPort, AgentContainerPruneExecutionLockPort, AgentContainerPruneLastResultStorePort } from './AgentContainerPrunePersistence';
import type {
  AgentContainerInventoryItem,
  AgentContainerPruneEvidence,
  AgentContainerPruneLastResult,
  AgentContainerPrunePath,
  AgentContainerPruneTrigger,
  DiskUsageProbeOutcome,
  DiskUsageSnapshot,
  AgentWorkspaceSweepReceipt,
  RemovedAgentContainer,
} from './AgentContainerPruneTypes';
import { AgentContainerPruneConfig } from './AgentContainerPruneConfig';
import { AgentContainerPruneEligibilityPolicy } from './AgentContainerPruneEligibilityPolicy';
import type { AgentWorkspaceSweeper, AgentWorkspaceSweepPass } from './AgentWorkspaceSweeper';

export interface AgentContainerPruneLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface AgentContainerDiskUsageProbePort {
  read(simulateUsagePercent?: number): Promise<DiskUsageSnapshot>;
}

export interface AgentContainerPrunerDependencies {
  inventory: AgentContainerInventoryPort;
  jobs: AgentContainerJobRegistryPort;
  policy: AgentContainerPruneEligibilityPolicy;
  usage: AgentContainerDiskUsageProbePort;
  results: AgentContainerPruneLastResultStorePort;
  lock: AgentContainerPruneExecutionLockPort;
  logger: AgentContainerPruneLogger;
  config: AgentContainerPruneConfig;
  /** Conversation-workspace sweep run in the same single-flight pass; absent keeps container-only behavior. */
  workspaces?: AgentWorkspaceSweeper;
  now?: () => number;
}

interface EvaluatedContainer {
  container: AgentContainerInventoryItem;
  jobId: string;
  taskIndex?: number;
  finishedAtMs: number;
}

/** Owns one prune pass and all destructive-operation rechecks. */
export class AgentContainerPruner {
  private readonly now: () => number;

  constructor(private readonly dependencies: AgentContainerPrunerDependencies) {
    this.now = dependencies.now ?? Date.now;
  }

  runScheduledPass(): Promise<AgentContainerPruneLastResult> {
    return this.runPass('timer', false);
  }

  runManualPass(options: { dryRun?: boolean; simulateUsagePercent?: number } = {}): Promise<AgentContainerPruneLastResult> {
    const usesSimulatedUsage = options.simulateUsagePercent !== undefined;
    const dryRun = usesSimulatedUsage ? true : options.dryRun ?? true;

    return this.runPass('manual', dryRun, options.simulateUsagePercent);
  }

  private async runPass(
    requestedTrigger: 'timer' | 'manual',
    dryRun: boolean,
    simulatedUsagePercent?: number,
  ): Promise<AgentContainerPruneLastResult> {
    const startedAt = this.now();
    const acquired = await this.dependencies.lock.tryAcquire();
    if (!acquired) {
      this.dependencies.logger.info(`Another agent-container prune pass is active; trigger=${ requestedTrigger }; skipping this caller.`);
      return this.emptyResult(requestedTrigger, 'timer', 'skipped-concurrent', dryRun, startedAt, 'Another prune pass is active.');
    }

    try {
      if (requestedTrigger === 'manual' && simulatedUsagePercent !== undefined &&
        (!Number.isFinite(simulatedUsagePercent) || simulatedUsagePercent < 0 || simulatedUsagePercent > 100)) {
        const failure = this.emptyResult('manual', 'timer', 'failed', dryRun, startedAt,
          `Invalid simulated disk usage percentage: ${ String(simulatedUsagePercent) }`);
        this.dependencies.logger.warn(`Agent-container prune rejected invalid simulated usage: ${ String(simulatedUsagePercent) }`);
        await this.persistResult(failure);
        return failure;
      }
      const before = await this.readUsage(simulatedUsagePercent);
      const pressure = this.isPressureReading(before);
      const path: AgentContainerPrunePath = pressure ? 'pressure' : 'timer';
      const trigger: AgentContainerPruneTrigger = requestedTrigger === 'manual'
        ? 'manual'
        : pressure ? 'pressure' : 'timer';
      const result = await this.pruneContainers({ trigger, path, dryRun, startedAt, before, simulatedUsagePercent });
      await this.persistResult(result);
      return result;
    } catch (error) {
      this.dependencies.logger.error(`Agent-container prune pass failed: ${ String(error) }`);
      const failure = this.emptyResult(requestedTrigger, 'timer', 'failed', dryRun, startedAt, String(error));
      await this.persistResult(failure);
      return failure;
    } finally {
      await this.dependencies.lock.release().catch(error => {
        this.dependencies.logger.error(`Agent-container prune lock release failed: ${ String(error) }`);
      });
    }
  }

  private async pruneContainers(input: {
    trigger: AgentContainerPruneTrigger;
    path: AgentContainerPrunePath;
    dryRun: boolean;
    startedAt: number;
    before: DiskUsageSnapshot;
    simulatedUsagePercent?: number;
  }): Promise<AgentContainerPruneLastResult> {
    const { trigger, path, dryRun, startedAt, before, simulatedUsagePercent } = input;
    this.dependencies.logger.info(`Agent-container prune started: trigger=${ trigger }, path=${ path }, dryRun=${ dryRun }, before=${ JSON.stringify(before) }`);
    if (before.simulated) {
      this.dependencies.logger.info(`Agent-container prune is using simulated initial usage ${ String(simulatedUsagePercent) }%.`);
    }
    if (!this.allUsageReadingsAvailable(before)) {
      this.dependencies.logger.warn(`Disk probe failed; pressure pruning is disabled for this pass: ${ this.snapshotFailures(before).join('; ') }`);
    }

    let inventory: AgentContainerInventoryItem[];
    try {
      inventory = await this.dependencies.inventory.listAgentContainers();
    } catch (error) {
      const after = dryRun ? before : await this.readUsage();
      const result = this.finishResult({
        trigger, path, status: 'failed', dryRun, startedAt, before, after,
        removed: [], planned: [], sizeRwBytes: 0, estimatedBytesFreed: 0,
        skippedCounts: { inventoryFailed: 1 }, activeContainerCount: 0,
        simulatedUsagePercent, message: `Agent container inventory failed: ${ String(error) }`,
      });
      this.dependencies.logger.error(`Agent-container inventory failed: trigger=${ trigger }, before=${ JSON.stringify(before) }, after=${ JSON.stringify(after) }, skipped=${ JSON.stringify(result.skippedCounts) }`);
      return result;
    }

    const skippedCounts: Record<string, number> = {};
    const initial: EvaluatedContainer[] = [];
    let activeContainerCount = 0;
    for (const container of inventory) {
      const evidence = await this.readPruneEvidence(container);
      if (this.isActive(container, evidence)) activeContainerCount++;
      const decision = this.dependencies.policy.assess(container, evidence, this.now(), path);
      if (!decision.eligible || decision.finishedAtMs === undefined || !decision.jobId) {
        this.increment(skippedCounts, decision.reason);
        continue;
      }
      initial.push({ container, jobId: decision.jobId, taskIndex: decision.taskIndex, finishedAtMs: decision.finishedAtMs });
    }
    initial.sort((left, right) => left.finishedAtMs - right.finishedAtMs);

    const planned: RemovedAgentContainer[] = [];
    const removed: RemovedAgentContainer[] = [];
    let sizeRwBytes = 0;
    let estimatedBytesFreed = 0;
    let after = before;
    let message: string | undefined;
    const workspaces = this.dependencies.workspaces?.beginPass({ dryRun, path });

    if (dryRun) {
      for (const candidate of initial) {
        const record = this.removalRecord(candidate);
        planned.push(record);
        estimatedBytesFreed += candidate.container.sizeRwBytes ?? 0;
        await this.sweepPrunedWorkspace(workspaces, candidate.container);
      }
      if (path === 'pressure' && planned.length === 0) {
        message = this.noPressureCandidatesMessage(before, activeContainerCount);
        this.dependencies.logger.warn(message);
      }
    } else {
      for (const candidate of initial) {
        const current = await this.recheck(candidate, path, skippedCounts);
        if (!current) continue;
        await this.reportWorkspaceBeforeRemoval(workspaces, current.container);
        try {
          await this.dependencies.inventory.removeStopped(current.container.id);
        } catch (error) {
          this.increment(skippedCounts, 'remove-failed');
          this.dependencies.logger.warn(`Skipped ${ current.container.name}: docker rm -v failed: ${ String(error) }`);
          continue;
        }
        const record = this.removalRecord(current);
        removed.push(record);
        sizeRwBytes += current.container.sizeRwBytes ?? 0;
        this.dependencies.logger.info(`Removed agent container name=${ record.name } job=${ record.jobId } task=${ record.taskIndex ?? 'chat' } finishedAt=${ record.finishedAt } SizeRw=${ String(record.sizeRwBytes) }`);
        await this.sweepPrunedWorkspace(workspaces, current.container);

        if (path === 'pressure') {
          after = await this.readUsage(simulatedUsagePercent);
          if (!this.allUsageReadingsAvailable(after)) {
            this.dependencies.logger.warn(`Stopped pressure pruning after a removal because disk usage became unavailable: ${ this.snapshotFailures(after).join('; ') }`);
            break;
          }
          if (!this.isPressureReading(after)) break;
        }
      }
      if (path === 'pressure' && removed.length === 0) {
        message = this.noPressureCandidatesMessage(before, activeContainerCount + this.recheckedActiveCount(skippedCounts));
        this.dependencies.logger.warn(message);
      }
    }
    const workspaceReceipt = await this.sweepOrphanWorkspaces(workspaces);
    if (!dryRun && (path === 'timer' || removed.length === 0 || (workspaceReceipt?.removed.length ?? 0) > 0)) {
      after = await this.readUsage(simulatedUsagePercent);
    }

    const vmDiskBytesFreed = this.positiveFreeDelta(before.dockerRoot, after.dockerRoot);
    const macDiskBytesFreed = this.positiveFreeDelta(before.macData, after.macData);
    const result = this.finishResult({
      trigger, path, status: 'completed', dryRun, startedAt, before, after, removed, planned,
      sizeRwBytes, estimatedBytesFreed, vmDiskBytesFreed, macDiskBytesFreed,
      skippedCounts, activeContainerCount, simulatedUsagePercent, message, workspaces: workspaceReceipt,
    });
    this.dependencies.logger.info(`Agent-container prune finished: trigger=${ trigger }, path=${ path }, before=${ JSON.stringify(before) }, after=${ JSON.stringify(after) }, SizeRw=${ sizeRwBytes }, VM df delta=${ vmDiskBytesFreed }, Mac statfs delta=${ macDiskBytesFreed }, total bytes freed=${ result.totalBytesFreed }, skipped=${ JSON.stringify(skippedCounts) }`);

    return result;
  }

  private async reportWorkspaceBeforeRemoval(
    workspaces: AgentWorkspaceSweepPass | undefined,
    container: AgentContainerInventoryItem,
  ): Promise<void> {
    if (!workspaces) return;
    try {
      await workspaces.reportBeforeContainerRemoval(container);
    } catch (error) {
      this.dependencies.logger.warn(`Could not read git state before removing ${ container.name }: ${ String(error) }`);
    }
  }

  private async sweepPrunedWorkspace(
    workspaces: AgentWorkspaceSweepPass | undefined,
    container: AgentContainerInventoryItem,
  ): Promise<void> {
    if (!workspaces) return;
    try {
      await workspaces.sweepPrunedContainer(container);
    } catch (error) {
      this.dependencies.logger.warn(`Agent workspace sweep for ${ container.name } failed: ${ String(error) }`);
    }
  }

  private async sweepOrphanWorkspaces(workspaces: AgentWorkspaceSweepPass | undefined): Promise<AgentWorkspaceSweepReceipt | undefined> {
    if (!workspaces) return undefined;
    try {
      await workspaces.sweepOrphans();
    } catch (error) {
      this.dependencies.logger.warn(`Agent workspace orphan sweep failed: ${ String(error) }`);
    }
    const receipt = workspaces.receipt();
    this.dependencies.logger.info(`Agent workspace sweep finished: dryRun=${ receipt.dryRun }, removed=${ receipt.removed.length }, planned=${ receipt.planned.length }, bytes=${ receipt.totalBytes }, warnings=${ receipt.warnings.length }, skipped=${ JSON.stringify(receipt.skippedCounts) }`);

    return receipt;
  }

  private async recheck(
    candidate: EvaluatedContainer,
    path: AgentContainerPrunePath,
    skippedCounts: Record<string, number>,
  ): Promise<EvaluatedContainer | undefined> {
    let container: AgentContainerInventoryItem;
    try {
      container = await this.dependencies.inventory.inspect(candidate.container.id);
    } catch (error) {
      this.increment(skippedCounts, 'container-disappeared-or-inspect-failed');
      this.dependencies.logger.info(`Container ${ candidate.container.name } was not removed; immediate re-inspection failed: ${ String(error) }`);
      return undefined;
    }
    const evidence = await this.readPruneEvidence(container);
    const decision = this.dependencies.policy.assess(container, evidence, this.now(), path);
    if (!decision.eligible || decision.finishedAtMs === undefined || !decision.jobId) {
      this.increment(skippedCounts, `recheck-${ decision.reason }`);
      this.dependencies.logger.info(`Container ${ container.name } became ineligible before removal: ${ decision.reason }`);
      return undefined;
    }

    return { container, jobId: decision.jobId, taskIndex: decision.taskIndex, finishedAtMs: decision.finishedAtMs };
  }

  private async readPruneEvidence(container: AgentContainerInventoryItem): Promise<AgentContainerPruneEvidence> {
    const jobId = container.labels['com.sulla.job-id'];
    if (jobId?.startsWith('chat-')) return { status: 'chat-lifecycle' };

    const taskText = container.labels['com.sulla.task-index'];
    if (!jobId || taskText === undefined || !/^\d+$/.test(taskText)) return { status: 'unknown' };
    try {
      return await this.dependencies.jobs.getTaskState(jobId, Number(taskText));
    } catch (error) {
      this.dependencies.logger.warn(`Could not read durable state for agent job ${ jobId }; keeping its container: ${ String(error) }`);
      return { status: 'unknown' };
    }
  }

  private isActive(container: AgentContainerInventoryItem, evidence?: AgentContainerPruneEvidence): boolean {
    if (container.running || !evidence || evidence.status === 'unknown') return true;
    if (evidence.status === 'chat-lifecycle' || evidence.status === 'missing-job') return false;
    const terminalJob = ['completed', 'failed', 'stopped'].includes(evidence.jobStatus);
    const terminalTask = ['completed', 'blocked', 'error', 'stopped', 'lost'].includes(evidence.taskStatus);

    return !terminalJob || !terminalTask;
  }

  private async readUsage(simulateUsagePercent?: number): Promise<DiskUsageSnapshot> {
    try {
      return this.validateSnapshot(await this.dependencies.usage.read(simulateUsagePercent));
    } catch (error) {
      const failure = { ok: false as const, error: `Disk usage probe failed: ${ String(error) }` };

      return { vmData: failure, dockerRoot: failure, macData: failure };
    }
  }

  private validateSnapshot(snapshot: DiskUsageSnapshot): DiskUsageSnapshot {
    return {
      ...snapshot,
      vmData:     this.validateOutcome(snapshot.vmData),
      dockerRoot: this.validateOutcome(snapshot.dockerRoot),
      macData:    this.validateOutcome(snapshot.macData),
    };
  }

  private validateOutcome(outcome: DiskUsageProbeOutcome): DiskUsageProbeOutcome {
    if (!outcome?.ok) return { ok: false, error: outcome?.error ?? 'Disk usage probe failed without a reason' };
    const { usedPercent, totalBytes, freeBytes } = outcome.reading;
    if (!Number.isFinite(usedPercent) || usedPercent < 0 || usedPercent > 100 ||
      !Number.isSafeInteger(totalBytes) || totalBytes <= 0 || !Number.isSafeInteger(freeBytes) || freeBytes < 0 || freeBytes > totalBytes) {
      return { ok: false, error: 'Disk usage probe returned a nonsensical reading' };
    }

    return outcome;
  }

  private allUsageReadingsAvailable(snapshot: DiskUsageSnapshot): boolean {
    return snapshot.vmData.ok && snapshot.dockerRoot.ok && snapshot.macData.ok;
  }

  private isPressureReading(snapshot: DiskUsageSnapshot): boolean {
    if (!this.allUsageReadingsAvailable(snapshot)) return false;

    return [snapshot.vmData, snapshot.dockerRoot, snapshot.macData]
      .some(outcome => outcome.ok && outcome.reading.usedPercent >= this.dependencies.config.thresholdPercent);
  }

  private snapshotFailures(snapshot: DiskUsageSnapshot): string[] {
    return [snapshot.vmData, snapshot.dockerRoot, snapshot.macData]
      .filter((outcome): outcome is Extract<DiskUsageProbeOutcome, { ok: false }> => !outcome.ok)
      .map(outcome => outcome.error);
  }

  private noPressureCandidatesMessage(before: DiskUsageSnapshot, activeCount: number): string {
    const percentages = [before.vmData, before.dockerRoot, before.macData]
      .filter((outcome): outcome is Extract<DiskUsageProbeOutcome, { ok: true }> => outcome.ok)
      .map(outcome => outcome.reading.usedPercent);
    const highest = percentages.length ? Math.max(...percentages) : 0;

    return `disk at ${ highest.toFixed(1) }%: nothing to prune, ${ activeCount } agent containers still running/active`;
  }

  private recheckedActiveCount(skippedCounts: Record<string, number>): number {
    return ['recheck-container-running', 'recheck-job-not-terminal', 'recheck-task-not-terminal', 'recheck-job-state-unknown']
      .reduce((count, reason) => count + (skippedCounts[reason] ?? 0), 0);
  }

  private removalRecord(candidate: EvaluatedContainer): RemovedAgentContainer {
    return {
      id: candidate.container.id,
      name: candidate.container.name,
      jobId: candidate.jobId,
      ...(candidate.taskIndex !== undefined ? { taskIndex: candidate.taskIndex } : {}),
      finishedAt: new Date(candidate.finishedAtMs).toISOString(),
      sizeRwBytes: candidate.container.sizeRwBytes,
    };
  }

  private positiveFreeDelta(before: DiskUsageProbeOutcome, after: DiskUsageProbeOutcome): number {
    if (!before.ok || !after.ok) return 0;

    return Math.max(0, after.reading.freeBytes - before.reading.freeBytes);
  }

  private increment(counts: Record<string, number>, reason: string): void {
    counts[reason] = (counts[reason] ?? 0) + 1;
  }

  private finishResult(input: {
    trigger: AgentContainerPruneTrigger;
    path: AgentContainerPrunePath;
    status: AgentContainerPruneLastResult['status'];
    dryRun: boolean;
    startedAt: number;
    before: DiskUsageSnapshot;
    after: DiskUsageSnapshot;
    removed: RemovedAgentContainer[];
    planned: RemovedAgentContainer[];
    sizeRwBytes?: number;
    estimatedBytesFreed?: number;
    vmDiskBytesFreed?: number;
    macDiskBytesFreed?: number;
    skippedCounts: Record<string, number>;
    activeContainerCount: number;
    simulatedUsagePercent?: number;
    message?: string;
    workspaces?: AgentWorkspaceSweepReceipt;
  }): AgentContainerPruneLastResult {
    const sizeRwBytes = input.sizeRwBytes ?? 0;
    const vmDiskBytesFreed = input.vmDiskBytesFreed ?? this.positiveFreeDelta(input.before.dockerRoot, input.after.dockerRoot);

    return {
      trigger: input.trigger,
      path: input.path,
      status: input.status,
      dryRun: input.dryRun,
      startedAt: new Date(input.startedAt).toISOString(),
      finishedAt: new Date(this.now()).toISOString(),
      before: input.before,
      after: input.after,
      removed: input.removed,
      planned: input.planned,
      sizeRwBytes,
      vmDiskBytesFreed,
      macDiskBytesFreed: input.macDiskBytesFreed ?? this.positiveFreeDelta(input.before.macData, input.after.macData),
      totalBytesFreed: sizeRwBytes + vmDiskBytesFreed,
      estimatedBytesFreed: input.estimatedBytesFreed ?? 0,
      skippedCounts: input.skippedCounts,
      activeContainerCount: input.activeContainerCount,
      simulatedUsagePercent: Number.isFinite(input.simulatedUsagePercent) ? input.simulatedUsagePercent : undefined,
      ...(input.message ? { message: input.message } : {}),
      ...(input.workspaces ? { workspaces: input.workspaces } : {}),
    };
  }

  private emptyResult(
    trigger: AgentContainerPruneTrigger,
    path: AgentContainerPrunePath,
    status: AgentContainerPruneLastResult['status'],
    dryRun: boolean,
    startedAt: number,
    message: string,
  ): AgentContainerPruneLastResult {
    const failed = { ok: false as const, error: message };

    return this.finishResult({
      trigger, path, status, dryRun, startedAt,
      before: { vmData: failed, dockerRoot: failed, macData: failed },
      after: { vmData: failed, dockerRoot: failed, macData: failed },
      removed: [], planned: [], skippedCounts: {}, activeContainerCount: 0, message,
    });
  }

  private async persistResult(result: AgentContainerPruneLastResult): Promise<void> {
    try {
      await this.dependencies.results.save(result);
    } catch (error) {
      this.dependencies.logger.error(`Could not persist agent-container prune result: ${ String(error) }`);
    }
  }
}
