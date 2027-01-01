// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import Electron from 'electron';
import { statfsSync } from 'node:fs';
import path from 'node:path';

import { DesktopPostgresConnection } from '@pkg/agent/app/Database/DesktopPostgresConnection';
import { agentJobProvider } from '@pkg/agent/app/Providers/AgentJobServiceProvider';
import { postgresClient } from '@pkg/agent/database/PostgresClient';
import { AgentContainerWorkspacePolicy } from '@pkg/agent/services/AgentContainerWorkspacePolicy';
import { GUEST_CONVERSATIONS_ROOT, runGuest } from '@pkg/agent/services/GuestRuntimeTransport';
import { DataDiskHealthService } from '@pkg/backend/sullaRuntime/DataDiskHealthService';
import { getWakeAdmission } from '@pkg/main/power/WakeAdmissionRuntime';
import Logging from '@pkg/utils/logging';

import { AgentContainerDependencyCacheDirectories } from './AgentContainerDependencyCacheDirectories';
import { AgentContainerGitSafetyGate } from './AgentContainerGitSafetyGate';
import { AgentContainerInventory, type AgentContainerDockerCommandPort } from './AgentContainerInventory';
import {
  AgentContainerDiskUsageProbe,
  GuestDockerCommandRunner,
  GuestVmExecutorAdapter,
  MacDataVolumeDiskUsageProbe,
  VmAgentContainerDiskUsageProbe,
  type StatfsReader,
  type GuestRuntimeCommandPort,
} from './AgentContainerPruneDiskUsageProbe';
import {
  AgentContainerPruneConfig,
  AGENT_CONTAINER_PRUNE_LOCK_FILE,
  AGENT_CONTAINER_PRUNE_RESULT_FILE,
  AGENT_CONTAINER_RECOVERY_BACKUP_BACKOFF_FILE,
  DEFAULT_AGENT_CONTAINER_LOW_DISK_TARGET_FREE_BYTES,
  DEFAULT_AGENT_CONTAINER_LOW_DISK_TRIGGER_FREE_BYTES,
} from './AgentContainerPruneConfig';
import { AgentContainerPruneEligibilityPolicy } from './AgentContainerPruneEligibilityPolicy';
import { AgentContainerPruneLowDiskCheck } from './AgentContainerPruneLowDiskCheck';
import {
  DurableAgentContainerJobRegistry,
  AgentContainerPruneLastResultStore,
  AgentContainerRecoveryBackupBackoffStore,
  FileAgentContainerPruneExecutionLock,
} from './AgentContainerPrunePersistence';
import { AgentContainerPruner } from './AgentContainerPruner';
import { AgentContainerPruneScheduler } from './AgentContainerPruneScheduler';
import type { AgentContainerPruneLogger } from './AgentContainerPruner';
import { AgentWorkspaceGitStateReporter } from './AgentWorkspaceGitStateReporter';
import { AgentWorkspaceOwnershipResolver } from './AgentWorkspaceOwnershipResolver';
import { PersistenceKeyHasher } from './AgentWorkspacePersistenceKeyHasher';
import { AgentWorkspaceRetentionPolicy } from './AgentWorkspaceRetentionPolicy';
import { AgentWorkspaceSweeper } from './AgentWorkspaceSweeper';
import { AgentWorkspaceTaskThreadRepository, type AgentWorkspaceTaskThreadPort } from './repositories/AgentWorkspaceTaskThreadRepository';
import { AgentContainerOwnerLivenessGuard, type AgentContainerOwnerLivenessSources } from './AgentContainerOwnerLivenessGuard';
import { DesktopAgentOwnerLivenessSources } from './DesktopAgentOwnerLivenessSources';
import { GuestConversationWorkspaceRemover, type GuestScriptRunnerPort } from './GuestConversationWorkspaceRemover';
import { SettingsDrivenAgentContainerPruner, type AgentContainerPruneSettingsPort } from './SettingsDrivenAgentContainerPruner';
import { StoppedAgentContainerGitStateProbe } from './StoppedAgentContainerGitStateProbe';
import { AgentDependencyReclaimRuntimeFactory } from '@pkg/main/agentContainerLifecycle/AgentDependencyReclaimRuntimeFactory';
import { AgentWorkspaceRemovalGateRegistry } from '@pkg/main/agentContainerLifecycle/AgentWorkspaceRemovalGate';
import { AgentContainerLifecyclePolicy } from './AgentContainerLifecyclePolicy';
import type { AgentContainerDependencyReclaimerPort, AgentContainerLifecycleSettings } from './AgentContainerLifecycleTypes';
import { AgentContainerRemover } from './AgentContainerRemover';
import { AgentContainerRecoveryBackup } from './AgentContainerRecoveryBackup';
import { AgentContainerRecoveryBackupRetention } from './AgentContainerRecoveryBackupRetention';
import { VmDataDiskTrimmer } from './VmDataDiskTrimmer';

/** Main-process composition root. Behavior remains injectable in the component classes. */
export class AgentContainerPruneRuntimeFactory {
  /** One offline probe for the life of this factory, so its per-run answers survive across prune passes. */
  private stoppedProbe: StoppedAgentContainerGitStateProbe | undefined;
  /** Persisted per-run recovery-backup backoff shared across prune passes in this process and across restarts. */
  private recoveryBackupBackoff: AgentContainerRecoveryBackupBackoffStore | undefined;
  /** Shared across settings-driven pruners so the trim throttle spans scheduled passes. */
  private dataDiskTrimmer: VmDataDiskTrimmer | undefined;

  constructor(
    private readonly userDataPath: string = Electron.app.getPath('userData'),
    private readonly environment: NodeJS.ProcessEnv = process.env,
    private readonly guestCommand: (args: string[], timeoutMs?: number) => Promise<string> = (args, timeoutMs) => runGuest(args, undefined, timeoutMs),
    private readonly jobsRepository: Pick<typeof agentJobProvider.jobs, 'job'> & Partial<Pick<typeof agentJobProvider.jobs, 'findByTaskThread' | 'openChildrenForThread'>> = agentJobProvider.jobs,
    private readonly readStatfs: StatfsReader = pathValue => statfsSync(pathValue),
    private readonly logger: AgentContainerPruneLogger = Logging['agent-prune'],
    private readonly guestScript: GuestScriptRunnerPort = { run: (args, input, timeoutMs) => runGuest(args, input, timeoutMs) },
    private readonly taskThreads: () => AgentWorkspaceTaskThreadPort = () => new AgentWorkspaceTaskThreadRepository(new DesktopPostgresConnection(postgresClient)),
    private readonly conversationsRoot: string = GUEST_CONVERSATIONS_ROOT,
    private readonly pruneSettings: () => Promise<AgentContainerPruneSettingsPort> = async() => {
      const { vmStorageRetentionService } = await import('@pkg/main/vmStorageRetention/VmStorageRetentionService');

      return vmStorageRetentionService.agentContainerPruneSettings();
    },
    /** The AgentDependencyReclaimer for the C6 deps step, under the shared removal gate. */
    private readonly dependencyReclaimer: () => AgentContainerDependencyReclaimerPort | undefined =
      () => new AgentDependencyReclaimRuntimeFactory().createPruneReclaimer(AgentWorkspaceRemovalGateRegistry.shared()),
    /** Epic B's live-runtime signals; a container whose chat or job is live is never removed (R0). */
    private readonly ownerLiveness: () => AgentContainerOwnerLivenessSources = () => new DesktopAgentOwnerLivenessSources(),
  ) {}

  createPruner(retentionMs?: number, lifecycle?: AgentContainerLifecycleSettings): AgentContainerPruner {
    const environmentConfig = AgentContainerPruneConfig.fromEnvironment(this.environment);
    const config = retentionMs === undefined
      ? environmentConfig
      : new AgentContainerPruneConfig(retentionMs, environmentConfig.thresholdPercent);
    const docker: AgentContainerDockerCommandPort = new GuestDockerCommandRunner(this.guestCommand);
    const guest: GuestRuntimeCommandPort = { run: (args, timeoutMs) => this.guestCommand(args, timeoutMs) };
    const vmData = new DataDiskHealthService(new GuestVmExecutorAdapter(this.guestCommand));
    const vmProbe = new VmAgentContainerDiskUsageProbe(guest, vmData);
    const macProbe = new MacDataVolumeDiskUsageProbe(() => this.userDataPath, this.readStatfs);
    const diskUsage = new AgentContainerDiskUsageProbe(vmProbe, macProbe);
    const hasher = new PersistenceKeyHasher();
    const inventory = new AgentContainerInventory(docker, hasher);
    const jobs = new DurableAgentContainerJobRegistry(this.jobsRepository);
    const results = new AgentContainerPruneLastResultStore(path.join(this.userDataPath, AGENT_CONTAINER_PRUNE_RESULT_FILE));
    const lock = new FileAgentContainerPruneExecutionLock(path.join(this.userDataPath, AGENT_CONTAINER_PRUNE_LOCK_FILE));
    // The one remover for containers and workspace directories, on the gate the launcher shares.
    // Every container removal must first prove the checkout in its writable layer is pushed.
    // A stopped container with no usable receipt (no repo cloned, app quit, newer generation) is proven offline.
    const gitSafety = new AgentContainerGitSafetyGate({
      directories:  new GuestConversationWorkspaceRemover(this.guestScript, this.conversationsRoot),
      stoppedProbe: this.stoppedContainerGitProbe(),
    });
    const stoppedProbe = this.stoppedContainerGitProbe();
    const recoveryBackup = new AgentContainerRecoveryBackup(this.guestScript, stoppedProbe);
    const remover = new AgentContainerRemover({
      inventory,
      gate: AgentWorkspaceRemovalGateRegistry.shared(),
      logger: this.logger,
      gitSafety,
      recoveryBackup,
      recoveryBackupBackoff: this.recoveryBackupBackoffStore(),
    });

    return new AgentContainerPruner({
      inventory,
      jobs,
      policy: new AgentContainerPruneEligibilityPolicy(
        config.retentionMs,
        undefined,
        lifecycle?.terminalGraceMs,
        lifecycle?.recoveryGraceMs,
        lifecycle?.lowDiskGraceMs,
      ),
      usage: diskUsage,
      results,
      lock,
      logger: this.logger,
      config,
      recoveryBackupRetention: new AgentContainerRecoveryBackupRetention(this.guestScript, recoveryBackup, this.logger),
      workspaces: this.createWorkspaceSweeper(config, inventory, hasher, remover),
      lifecycle: this.createLifecycle(config, remover, lifecycle),
      liveness: new AgentContainerOwnerLivenessGuard(this.ownerLiveness()),
      diskTrimmer: this.getDataDiskTrimmer(guest),
    });
  }

  private getDataDiskTrimmer(guest: GuestRuntimeCommandPort): VmDataDiskTrimmer {
    this.dataDiskTrimmer ??= new VmDataDiskTrimmer(guest, this.logger);

    return this.dataDiskTrimmer;
  }

  private stoppedContainerGitProbe(): StoppedAgentContainerGitStateProbe {
    this.stoppedProbe ??= new StoppedAgentContainerGitStateProbe(this.guestScript, {
      cacheDirectories: new AgentContainerDependencyCacheDirectories(new AgentContainerWorkspacePolicy()).paths(),
    });

    return this.stoppedProbe;
  }

  private recoveryBackupBackoffStore(): AgentContainerRecoveryBackupBackoffStore {
    this.recoveryBackupBackoff ??= new AgentContainerRecoveryBackupBackoffStore(
      path.join(this.userDataPath, AGENT_CONTAINER_RECOVERY_BACKUP_BACKOFF_FILE),
    );

    return this.recoveryBackupBackoff;
  }

  /** Always present, so every removal path uses the one remover; `enabled` only switches the C2'/C4' timers on. */
  private createLifecycle(
    config: AgentContainerPruneConfig,
    remover: AgentContainerRemover,
    lifecycle: AgentContainerLifecycleSettings | undefined,
  ) {
    const settings: AgentContainerLifecycleSettings = lifecycle ?? {
      enabled: false, idleRetentionMs: config.retentionMs,
      lowDiskTriggerFreeBytes: DEFAULT_AGENT_CONTAINER_LOW_DISK_TRIGGER_FREE_BYTES, lowDiskTargetFreeBytes: DEFAULT_AGENT_CONTAINER_LOW_DISK_TARGET_FREE_BYTES,
    };

    return {
      settings,
      policy: new AgentContainerLifecyclePolicy(settings),
      remover,
      reclaimer: this.dependencyReclaimer(),
      concurrency: 2,
    };
  }

  private createWorkspaceSweeper(
    config: AgentContainerPruneConfig,
    inventory: AgentContainerInventory,
    hasher: PersistenceKeyHasher,
    remover: AgentContainerRemover,
  ): AgentWorkspaceSweeper {
    return new AgentWorkspaceSweeper({
      directories: new GuestConversationWorkspaceRemover(this.guestScript, this.conversationsRoot),
      references:  inventory,
      owners:      new AgentWorkspaceOwnershipResolver(this.taskThreads(), hasher),
      policy:      new AgentWorkspaceRetentionPolicy(config.retentionMs),
      reporter:    new AgentWorkspaceGitStateReporter(this.logger),
      remover,
      logger:      this.logger,
    });
  }

  /** The scheduled pruner follows the user's storage settings (toggle + retention) on every pass. */
  createScheduler(): AgentContainerPruneScheduler {
    const settingsDriven = new SettingsDrivenAgentContainerPruner(
      this.pruneSettings,
      (retentionMs, lifecycle) => this.createPruner(retentionMs, lifecycle),
      AgentContainerPruneConfig.fromEnvironment(this.environment).retentionMs,
      (this.environment.SULLA_AGENT_PRUNE_RETENTION_MS ?? '').trim() !== '',
      this.logger,
    );

    return new AgentContainerPruneScheduler(
      settingsDriven,
      this.logger,
      undefined,
      undefined,
      undefined,
      () => getWakeAdmission().maintenanceDeferral(),
      { check: this.createLowDiskCheck() },
    );
  }

  /** Same VM free-space source and storage.lowDisk.* thresholds the pruner uses for low-disk mode. */
  private createLowDiskCheck(): AgentContainerPruneLowDiskCheck {
    const guest: GuestRuntimeCommandPort = { run: args => this.guestCommand(args) };
    const vmProbe = new VmAgentContainerDiskUsageProbe(guest, new DataDiskHealthService(new GuestVmExecutorAdapter(this.guestCommand)));
    const macProbe = new MacDataVolumeDiskUsageProbe(() => this.userDataPath, this.readStatfs);

    return new AgentContainerPruneLowDiskCheck(new AgentContainerDiskUsageProbe(vmProbe, macProbe), this.pruneSettings);
  }
}
