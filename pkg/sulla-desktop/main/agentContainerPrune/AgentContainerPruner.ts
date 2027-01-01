// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { AgentWorkspaceRemovalGateRegistry } from '@pkg/main/agentContainerLifecycle/AgentWorkspaceRemovalGate';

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
import type { AgentContainerLifecyclePolicy } from './AgentContainerLifecyclePolicy';
import type {
  AgentContainerDependencyReclaimerPort,
  AgentContainerLifecycleCandidate,
  AgentContainerLifecycleMode,
  AgentContainerLifecycleSettings,
} from './AgentContainerLifecycleTypes';
import { AgentContainerPruneWorkQueue } from './AgentContainerPruneWorkQueue';
import { AgentContainerRemover } from './AgentContainerRemover';
import type { AgentContainerGitSafetyPort } from './AgentContainerGitSafetyGate';
import { AgentContainerSupersessionIndex } from './AgentContainerSupersessionIndex';
import { AgentContainerJobIdentity } from './AgentContainerJobIdentity';
import { AgentTaskTerminalStatusRule } from './AgentTaskTerminalStatusRule';
import type {
  AgentContainerRecoveryBackupRetentionPort,
  AgentContainerRecoveryBackupRetentionResult,
} from './AgentContainerRecoveryBackupRetention';
import type { AgentContainerOwnerLivenessGuard } from './AgentContainerOwnerLivenessGuard';
import type { VmDataDiskTrimmerPort } from './VmDataDiskTrimmer';

/** Idle-removal lifecycle (C2'/C4'/C6). No save step; removals go through the remover. */
export interface AgentContainerLifecycleDependencies {
  settings: AgentContainerLifecycleSettings;
  policy: AgentContainerLifecyclePolicy;
  /** The single gated remover; the pruner's legacy path uses the same one. */
  remover: AgentContainerRemover;
  /** The dependency reclaimer; absent = the low-disk pass skips the deps step. */
  reclaimer?: AgentContainerDependencyReclaimerPort;
  /** Timer-path removals in flight at once (low-disk removals run one at a time to re-measure). */
  concurrency?: number;
}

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
  lifecycle?: AgentContainerLifecycleDependencies;
  /** Best-effort bounded cleanup for verified recovery snapshots, run once before this pass reaps containers. */
  recoveryBackupRetention?: AgentContainerRecoveryBackupRetentionPort;
  /** Best-effort VM discard trim; absent keeps existing prune behavior unchanged. */
  diskTrimmer?: VmDataDiskTrimmerPort;
  /**
   * R0 guard over epic B's live-runtime signals, read before every decision and every under-gate
   * recheck. Absent = only durable job/thread state decides (tests and hosts without a launcher).
   */
  liveness?: AgentContainerOwnerLivenessGuard;
  /** Git-safety check for the legacy remover (used when no lifecycle remover is wired). Absent = every container is kept. */
  gitSafety?: AgentContainerGitSafetyPort;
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
  /** Every container removal goes through this one gated remover. */
  private readonly remover: AgentContainerRemover;

  constructor(
    private readonly dependencies: AgentContainerPrunerDependencies,
    private readonly terminalStatusRule = new AgentTaskTerminalStatusRule(),
  ) {
    this.now = dependencies.now ?? Date.now;
    this.remover = dependencies.lifecycle?.remover ?? new AgentContainerRemover({
      inventory: dependencies.inventory,
      gate: AgentWorkspaceRemovalGateRegistry.shared(),
      logger: dependencies.logger,
      gitSafety: dependencies.gitSafety,
    });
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
    const recoveryBackupRetention = await this.retainRecoveryBackups(dryRun, this.isLowDiskPass(path, before), startedAt);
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
      if (!dryRun) {
        await this.trimDataDiskIfNeeded({
          dryRun,
          path,
          before,
          reclaimed: (recoveryBackupRetention?.removedCount ?? 0) > 0,
        });
      }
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

    if (!dryRun) await this.remover.retainRecoveryBackupBackoff(inventory.map(item => item.id));

    if (this.dependencies.lifecycle?.settings.enabled) {
      return this.pruneLifecycle({ ...input, inventory, lifecycle: this.dependencies.lifecycle, recoveryBackupRetention });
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
        const lifecycle = this.dependencies.lifecycle;
        const outcome = await this.remover.remove({
          container: current.container,
          reason: path === 'pressure' ? 'low-disk' : lifecycle?.policy.stateFor(await this.readPruneEvidence(current.container)) ?? 'finished',
          lowDisk: path === 'pressure',
          stillRemovable: async latest => this.dependencies.policy.assess(latest, await this.readPruneEvidence(latest), this.now(), path).eligible,
        });
        if (outcome.status === 'skipped') {
          this.increment(skippedCounts, outcome.reason);
          continue;
        }
        const record = { ...this.removalRecord(current), ...(outcome.backupPath ? { backupPath: outcome.backupPath } : {}) };
        removed.push(record);
        sizeRwBytes += outcome.sizeRwBytes ?? 0;
        this.dependencies.logger.info(`Removed agent container name=${ record.name } job=${ record.jobId } task=${ record.taskIndex ?? 'chat' } freedBytes=${ String(outcome.sizeRwBytes) } backupPath=${ outcome.backupPath ?? 'none (git clean)' }`);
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
    const trimRequested = await this.trimDataDiskIfNeeded({
      dryRun,
      path,
      before,
      reclaimed: removed.length > 0 || (workspaceReceipt?.removed.length ?? 0) > 0 ||
        (recoveryBackupRetention?.removedCount ?? 0) > 0,
    });
    if (!dryRun && (trimRequested || path === 'timer' || removed.length === 0 || (workspaceReceipt?.removed.length ?? 0) > 0)) {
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

  /** C2' idle timer, or C4' low disk when VM free space is under the trigger. */
  private async pruneLifecycle(input: {
    trigger: AgentContainerPruneTrigger;
    path: AgentContainerPrunePath;
    dryRun: boolean;
    startedAt: number;
    before: DiskUsageSnapshot;
    simulatedUsagePercent?: number;
    inventory: AgentContainerInventoryItem[];
    lifecycle: AgentContainerLifecycleDependencies;
    recoveryBackupRetention?: AgentContainerRecoveryBackupRetentionResult;
  }): Promise<AgentContainerPruneLastResult> {
    const { trigger, dryRun, startedAt, before, simulatedUsagePercent, inventory, lifecycle, recoveryBackupRetention } = input;
    const { settings } = lifecycle;
    const freeBefore = this.vmFreeBytes(before);
    const usedBefore = this.vmUsedPercent(before);
    const usedTrigger = settings.lowDiskTriggerUsedPercent;
    const overUsedTrigger = usedTrigger !== undefined && usedBefore !== undefined && usedBefore >= usedTrigger;
    const underTrigger = (freeBefore !== undefined && freeBefore <= settings.lowDiskTriggerFreeBytes) || overUsedTrigger;
    const mode: AgentContainerLifecycleMode = this.isLowDiskPass(input.path, before) ? 'low-disk' : 'timer';
    const path: AgentContainerPrunePath = mode === 'low-disk' || input.path === 'pressure' ? 'pressure' : 'timer';
    const skippedCounts: Record<string, number> = {};
    const candidates: AgentContainerLifecycleCandidate[] = [];
    let activeContainerCount = 0;
    const supersession = new AgentContainerSupersessionIndex(inventory);
    for (const container of inventory) {
      const evidence = await this.readPruneEvidence(container);
      if (this.isActive(container, evidence)) activeContainerCount++;
      const decision = lifecycle.policy.assess(container, evidence, this.now(), mode, { supersededBy: supersession.supersededBy(container) });
      if (decision.action === 'keep') {
        this.increment(skippedCounts, decision.reason);
        continue;
      }
      candidates.push({ container, decision });
    }
    this.orderLifecycleCandidates(candidates);
    if (mode === 'low-disk') {
      const cause = overUsedTrigger ? `VM disk ${ usedBefore }% used >= trigger ${ usedTrigger }%` : underTrigger ? `VM free ${ freeBefore } bytes <= trigger ${ settings.lowDiskTriggerFreeBytes }` : `storage pressure at the 95% tier (VM free ${ freeBefore } bytes)`;
      this.dependencies.logger.warn(`Low disk: ${ cause }; timers overridden until free > ${ settings.lowDiskTargetFreeBytes }.`);
    }

    const planned: RemovedAgentContainer[] = [];
    const removed: RemovedAgentContainer[] = [];
    let sizeRwBytes = 0;
    let estimatedBytesFreed = 0;
    let after = before;
    let message: string | undefined;
    const workspaces = this.dependencies.workspaces?.beginPass({ dryRun, path });

    if (dryRun) {
      for (const candidate of candidates) {
        planned.push(this.lifecycleRecord(candidate));
        estimatedBytesFreed += candidate.container.sizeRwBytes ?? 0;
      }
    } else {
      const targetReached = () => {
        const free = this.vmFreeBytes(after);
        const used = this.vmUsedPercent(after);
        const underUsedTrigger = usedTrigger === undefined || (used !== undefined && used < usedTrigger);
        return mode === 'low-disk' && free !== undefined && free > settings.lowDiskTargetFreeBytes && underUsedTrigger;
      };
      if (mode === 'low-disk') {
        after = await this.reclaimDependencies(inventory, lifecycle, simulatedUsagePercent, after);
        if (targetReached()) message = `Low disk: dependency reclaim reached the target; no containers removed.`;
      }
      const removeOne = async(candidate: AgentContainerLifecycleCandidate): Promise<void> => {
        const freeBeforeRemoval = this.vmFreeBytes(after);
        const outcome = await this.remover.remove({
          container: candidate.container,
          reason: candidate.decision.reason,
          lowDisk: mode === 'low-disk',
          stillRemovable: async latest => lifecycle.policy.assess(latest, await this.readPruneEvidence(latest), this.now(), mode,
            { supersededBy: await this.confirmSupersededBy(supersession, latest) }).action === 'remove',
        });
        if (outcome.status === 'skipped') {
          this.increment(skippedCounts, outcome.reason);
          return;
        }
        removed.push(this.lifecycleRecord(candidate, outcome.backupPath));
        sizeRwBytes += outcome.sizeRwBytes ?? 0;
        await this.sweepPrunedWorkspace(workspaces, candidate.container);
        if (mode === 'low-disk') {
          after = await this.readUsage(simulatedUsagePercent);
          const freeNow = this.vmFreeBytes(after);
          const freed = freeNow !== undefined && freeBeforeRemoval !== undefined ? Math.max(0, freeNow - freeBeforeRemoval) : 0;
          this.dependencies.logger.info(`Low disk: removed ${ candidate.container.name } job=${ candidate.decision.jobId } (${ candidate.decision.state }) freedBytes=${ freed } estimatedLayerBytes=${ String(outcome.sizeRwBytes) } backupPath=${ outcome.backupPath ?? 'none (git clean)' }; VM free now ${ String(freeNow) } bytes.`);
        }
      };
      if (mode === 'low-disk') {
        await new AgentContainerPruneWorkQueue(1).run(candidates, removeOne, () => !targetReached());
      } else {
        // Generations of one job share a persistence hash (one removal gate): remove them in turn, not side by side.
        const removeGroup = async(group: AgentContainerLifecycleCandidate[]) => { for (const candidate of group) await removeOne(candidate) };
        await new AgentContainerPruneWorkQueue(lifecycle.concurrency ?? 2).run(this.groupByGate(candidates), removeGroup);
      }
      if (mode === 'low-disk' && !targetReached()) {
        message ??= `Low disk: VM free ${ String(this.vmFreeBytes(after)) } bytes is still under the target after removing ${ removed.length } containers; running agents and chats are never touched.`;
        this.dependencies.logger.warn(message);
      }
    }

    const workspaceReceipt = await this.sweepOrphanWorkspaces(workspaces);
    const trimRequested = await this.trimDataDiskIfNeeded({
      dryRun,
      path,
      before,
      reclaimed: removed.length > 0 || (workspaceReceipt?.removed.length ?? 0) > 0 ||
        (recoveryBackupRetention?.removedCount ?? 0) > 0,
    });
    if (!dryRun && (trimRequested || mode === 'timer')) after = await this.readUsage(simulatedUsagePercent);
    const result = this.finishResult({
      trigger: trigger === 'manual' ? 'manual' : mode === 'low-disk' ? 'pressure' : trigger, path, status: 'completed', dryRun, startedAt, before, after, removed, planned,
      sizeRwBytes, estimatedBytesFreed, skippedCounts, activeContainerCount, simulatedUsagePercent, message, workspaces: workspaceReceipt,
    });
    this.dependencies.logger.info(`Agent-container lifecycle pass finished: mode=${ mode }, dryRun=${ dryRun }, removed=${ removed.length }, planned=${ planned.length }, SizeRw=${ sizeRwBytes }, skipped=${ JSON.stringify(skippedCounts) }`);

    return result;
  }

  /** C6 step 1: reclaim deps/build output from every non-running agent container (chats included, C8). */
  private async reclaimDependencies(
    inventory: AgentContainerInventoryItem[],
    lifecycle: AgentContainerLifecycleDependencies,
    simulatedUsagePercent: number | undefined,
    current: DiskUsageSnapshot,
  ): Promise<DiskUsageSnapshot> {
    const reclaimer = lifecycle.reclaimer;
    if (!reclaimer) {
      this.dependencies.logger.warn('Low disk: no dependency reclaimer is wired; skipping the deps step.');
      return current;
    }
    const targets = inventory.filter(container => !container.running && container.labels['com.sulla.workload'] === 'agent' &&
      container.name.startsWith('sulla-agent-') && container.labels['com.docker.compose.project'] !== 'sulla');
    let total = 0;
    await new AgentContainerPruneWorkQueue(lifecycle.concurrency ?? 2).run(targets, async container => {
      try {
        const result = await reclaimer.reclaim({ containerId: container.id, containerName: container.name, persistenceHash: container.persistenceHash ?? null });
        total += Math.max(0, result.bytesFreed);
        this.dependencies.logger.info(`Low disk: reclaimed dependencies from ${ container.name }: freed ${ result.bytesFreed } bytes (${ result.removedPaths.length } paths)${ result.skippedReason ? `; skipped: ${ result.skippedReason }` : '' }.`);
      } catch (error) {
        this.dependencies.logger.warn(`Low disk: dependency reclaim failed for ${ container.name }: ${ String(error) }`);
      }
    });
    const after = await this.readUsage(simulatedUsagePercent);
    this.dependencies.logger.info(`Low disk: dependency reclaim freed ${ total } bytes across ${ targets.length } containers; VM free now ${ String(this.vmFreeBytes(after)) } bytes.`);

    return after;
  }

  /**
   * Under the gate, the newer generation must still exist and still be resumable: the index was
   * built at pass start, and a replacement removed or broken since then no longer supersedes.
   */
  private async confirmSupersededBy(supersession: AgentContainerSupersessionIndex, container: AgentContainerInventoryItem): Promise<string | undefined> {
    const newer = supersession.supersedingContainer(container);
    if (!newer) return undefined;
    try {
      const current = await this.dependencies.inventory.inspect(newer.id);
      return current && AgentContainerSupersessionIndex.canSupersede(current) ? current.name : undefined;
    } catch {
      return undefined;
    }
  }

  /** Candidates sharing one removal gate, in their existing order. */
  private groupByGate(candidates: AgentContainerLifecycleCandidate[]): AgentContainerLifecycleCandidate[][] {
    const groups = new Map<string, AgentContainerLifecycleCandidate[]>();
    for (const candidate of candidates) {
      const key = this.remover.gateKey(candidate.container);
      groups.set(key, [...groups.get(key) ?? [], candidate]);
    }
    return [...groups.values()];
  }

  /** C4' order: replaced generations first (never resumable), then oldest idle first, whatever the state. */
  private orderLifecycleCandidates(candidates: AgentContainerLifecycleCandidate[]): void {
    const rank = (candidate: AgentContainerLifecycleCandidate) => candidate.decision.state === 'superseded' ? 0 : 1;
    candidates.sort((left, right) => rank(left) - rank(right) || left.decision.idleSinceMs - right.decision.idleSinceMs);
  }

  private lifecycleRecord(candidate: AgentContainerLifecycleCandidate, backupPath?: string): RemovedAgentContainer {
    return {
      id: candidate.container.id,
      name: candidate.container.name,
      jobId: candidate.decision.jobId,
      taskIndex: candidate.decision.taskIndex,
      finishedAt: new Date(candidate.decision.idleSinceMs).toISOString(),
      sizeRwBytes: candidate.container.sizeRwBytes,
      reason: candidate.decision.reason,
      ...(backupPath ? { backupPath } : {}),
    };
  }

  /** VM used percentage: the larger of the VM data disk and the Docker root readings. */
  private vmUsedPercent(snapshot: DiskUsageSnapshot): number | undefined {
    const readings = [snapshot.vmData, snapshot.dockerRoot]
      .filter((outcome): outcome is Extract<DiskUsageProbeOutcome, { ok: true }> => !!outcome?.ok)
      .map(outcome => outcome.reading.usedPercent)
      .filter(value => Number.isFinite(value));
    return readings.length ? Math.max(...readings) : undefined;
  }

  /** VM free space: the smaller of the VM data disk and the Docker root readings. */
  private vmFreeBytes(snapshot: DiskUsageSnapshot): number | undefined {
    const readings = [snapshot.vmData, snapshot.dockerRoot]
      .filter((outcome): outcome is Extract<DiskUsageProbeOutcome, { ok: true }> => !!outcome?.ok)
      .map(outcome => outcome.reading.freeBytes);
    return readings.length ? Math.min(...readings) : undefined;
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

  /** The one evidence read for every path and recheck: a live owner (R0) wins over any durable state. */
  private async readPruneEvidence(container: AgentContainerInventoryItem): Promise<AgentContainerPruneEvidence> {
    const owner = await this.dependencies.liveness?.check(container);
    if (owner?.live) return { status: 'owner-live', reason: owner.reason };

    return this.readDurableEvidence(container);
  }

  private async readDurableEvidence(container: AgentContainerInventoryItem): Promise<AgentContainerPruneEvidence> {
    const jobId = container.labels['com.sulla.job-id'];
    // A spawned tab lead (`chat-spawn-agent-*`) is a delegated task: it follows its job's state.
    const spawnedThread = new AgentContainerJobIdentity(jobId).spawnedTabThreadId();
    if (spawnedThread) return this.readSpawnedTabEvidence(jobId!, spawnedThread);
    if (jobId?.startsWith('chat-')) return this.readChatEvidence(container, jobId);

    const taskText = container.labels['com.sulla.task-index'];
    if (!jobId || taskText === undefined || !/^\d+$/.test(taskText)) return { status: 'unknown' };
    try {
      return await this.dependencies.jobs.getTaskState(jobId, Number(taskText));
    } catch (error) {
      this.dependencies.logger.warn(`Could not read durable state for agent job ${ jobId }; keeping its container: ${ String(error) }`);
      return { status: 'unknown' };
    }
  }

  /**
   * A top-level chat has no job row; its thread is active while it owns a nonterminal delegated job
   * (that job's result wakes it). The thread id label must agree with the job id, or state is unknown.
   */
  private async readChatEvidence(container: AgentContainerInventoryItem, jobId: string): Promise<AgentContainerPruneEvidence> {
    const threadId = jobId.slice('chat-'.length);
    const labelled = container.labels['com.sulla.thread-id'];
    const lookup = this.dependencies.jobs.hasActiveChildJob;
    if (!threadId || (labelled !== undefined && labelled !== threadId) || !lookup) return { status: 'unknown' };
    try {
      return { status: 'chat-lifecycle', threadActive: await lookup.call(this.dependencies.jobs, threadId) };
    } catch (error) {
      this.dependencies.logger.warn(`Could not read thread activity for chat ${ jobId }; keeping its container: ${ String(error) }`);
      return { status: 'unknown' };
    }
  }

  private async readSpawnedTabEvidence(jobId: string, threadId: string): Promise<AgentContainerPruneEvidence> {
    const lookup = this.dependencies.jobs.getTaskStateByThread;
    if (!lookup) return { status: 'unknown' };
    try {
      return await lookup.call(this.dependencies.jobs, threadId);
    } catch (error) {
      this.dependencies.logger.warn(`Could not read durable state for spawned tab ${ jobId }; keeping its container: ${ String(error) }`);
      return { status: 'unknown' };
    }
  }

  private isActive(container: AgentContainerInventoryItem, evidence?: AgentContainerPruneEvidence): boolean {
    if (container.running || !evidence || evidence.status === 'unknown' || evidence.status === 'owner-live') return true;
    if (evidence.status === 'chat-lifecycle') return container.running || evidence.threadActive;
    if (evidence.status === 'missing-job') return false;
    const terminalJob = this.terminalStatusRule.isTerminalJobStatus(evidence.jobStatus);
    const terminalTask = this.terminalStatusRule.isTerminalTaskStatus(evidence.jobStatus, evidence.taskStatus);

    return !terminalJob || !terminalTask;
  }

  private async retainRecoveryBackups(
    dryRun: boolean,
    lowDisk: boolean,
    passStartedAtMs: number,
  ): Promise<AgentContainerRecoveryBackupRetentionResult | undefined> {
    const retention = this.dependencies.recoveryBackupRetention;
    if (!retention) return undefined;
    try {
      return await retention.run({ dryRun, lowDisk, nowMs: this.now(), passStartedAtMs });
    } catch (error) {
      this.dependencies.logger.warn(`Recovery-backup retention failed; continuing container prune: ${ String(error) }`);
      return undefined;
    }
  }

  private async trimDataDiskIfNeeded(input: {
    dryRun: boolean;
    path: AgentContainerPrunePath;
    before: DiskUsageSnapshot;
    reclaimed: boolean;
  }): Promise<boolean> {
    const trimmer = this.dependencies.diskTrimmer;
    if (!trimmer || input.dryRun) return false;

    const macDataLow = this.isMacDataLowDisk(input.before);
    const lowDisk = input.path === 'pressure' || this.isLowDiskPass(input.path, input.before) || macDataLow;
    if (!input.reclaimed && !lowDisk) return false;

    try {
      const result = await trimmer.trim({ dryRun: false, lowDisk });
      if (result.attempted) {
        this.dependencies.logger.info(`VM data-disk fstrim finished: ran=${ result.ran }, durationMs=${ result.durationMs ?? 'unknown' }${ result.error ? `, error=${ result.error }` : '' }`);
      }

      // The caller still needs a final disk reading when a requested trim was throttled or
      // another pass already has one in flight; either way, the final reading belongs after here.
      return true;
    } catch (error) {
      this.dependencies.logger.warn(`VM data-disk fstrim failed unexpectedly; continuing container prune: ${ String(error) }`);
      return true;
    }
  }

  private isMacDataLowDisk(snapshot: DiskUsageSnapshot): boolean {
    return snapshot.macData.ok && snapshot.macData.reading.freeBytes / snapshot.macData.reading.totalBytes < 0.15;
  }

  private isLowDiskPass(path: AgentContainerPrunePath, before: DiskUsageSnapshot): boolean {
    const settings = this.dependencies.lifecycle?.settings;
    if (!settings?.enabled) return path === 'pressure';
    const freeBefore = this.vmFreeBytes(before);
    const usedBefore = this.vmUsedPercent(before);
    const overUsedTrigger = settings.lowDiskTriggerUsedPercent !== undefined && usedBefore !== undefined &&
      usedBefore >= settings.lowDiskTriggerUsedPercent;

    return (freeBefore !== undefined && freeBefore <= settings.lowDiskTriggerFreeBytes) || overUsedTrigger || settings.pressureLowDisk === true;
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
