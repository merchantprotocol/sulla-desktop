// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import Electron from 'electron';
import { statfsSync } from 'node:fs';
import path from 'node:path';

import { DesktopPostgresConnection } from '@pkg/agent/app/Database/DesktopPostgresConnection';
import { agentJobProvider } from '@pkg/agent/app/Providers/AgentJobServiceProvider';
import { postgresClient } from '@pkg/agent/database/PostgresClient';
import { GUEST_CONVERSATIONS_ROOT, runGuest } from '@pkg/agent/services/GuestRuntimeTransport';
import { DataDiskHealthService } from '@pkg/backend/sullaRuntime/DataDiskHealthService';
import Logging from '@pkg/utils/logging';
import paths from '@pkg/utils/paths';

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
import { AgentContainerPruneConfig, AGENT_CONTAINER_PRUNE_LOCK_FILE, AGENT_CONTAINER_PRUNE_RESULT_FILE } from './AgentContainerPruneConfig';
import { AgentContainerPruneEligibilityPolicy } from './AgentContainerPruneEligibilityPolicy';
import {
  DurableAgentContainerJobRegistry,
  AgentContainerPruneLastResultStore,
  FileAgentContainerPruneExecutionLock,
} from './AgentContainerPrunePersistence';
import { AgentContainerPruner } from './AgentContainerPruner';
import { AgentContainerPruneScheduler } from './AgentContainerPruneScheduler';
import type { AgentContainerPruneLogger } from './AgentContainerPruner';
import { AgentWorkspaceGitStateReporter, AgentWorkspaceGitStateSaveProof } from './AgentWorkspaceGitStateReporter';
import { AgentWorkspaceOwnershipResolver } from './AgentWorkspaceOwnershipResolver';
import { PersistenceKeyHasher } from './AgentWorkspacePersistenceKeyHasher';
import { AgentWorkspaceRetentionPolicy } from './AgentWorkspaceRetentionPolicy';
import { AgentWorkspaceSweeper } from './AgentWorkspaceSweeper';
import { AgentWorkspaceTaskThreadRepository, type AgentWorkspaceTaskThreadPort } from './repositories/AgentWorkspaceTaskThreadRepository';
import { GuestConversationWorkspaceRemover, type GuestScriptRunnerPort } from './GuestConversationWorkspaceRemover';
import { SettingsDrivenAgentContainerPruner, type AgentContainerPruneSettingsPort } from './SettingsDrivenAgentContainerPruner';
import { AgentDependencyReclaimRuntimeFactory } from '@pkg/main/agentContainerLifecycle/AgentDependencyReclaimRuntimeFactory';
import { AgentWorkspaceRemovalGateRegistry } from '@pkg/main/agentContainerLifecycle/AgentWorkspaceRemovalGate';
import { AGENT_WORKSPACE_SAVE_RECORD_DIRECTORY, AgentWorkspaceSaveRecordStore } from '@pkg/main/agentContainerLifecycle/AgentWorkspaceSaveRecordStore';
import {
  AGENT_WORKSPACE_BUNDLE_STAGING_ROOT,
  AgentWorkspaceSaver,
  DockerAgentWorkspaceSaveLayerLocator,
  type AgentWorkspaceSaveCredentialPort,
} from '@pkg/main/agentContainerLifecycle/AgentWorkspaceSaver';
import { AgentWorkspaceBundleArchive } from '@pkg/main/agentContainerLifecycle/AgentWorkspaceBundleArchive';
import { GuestBundleTransfer } from '@pkg/main/agentContainerLifecycle/GuestBundleTransfer';
import { AgentContainerLifecyclePolicy } from './AgentContainerLifecyclePolicy';
import type { AgentContainerDependencyReclaimerPort, AgentContainerLifecycleSettings } from './AgentContainerLifecycleTypes';
import { AgentContainerSaveThenRemove } from './AgentContainerSaveThenRemove';

/** Main-process composition root. Behavior remains injectable in the component classes. */
export class AgentContainerPruneRuntimeFactory {
  constructor(
    private readonly userDataPath: string = Electron.app.getPath('userData'),
    private readonly environment: NodeJS.ProcessEnv = process.env,
    private readonly guestCommand: (args: string[]) => Promise<string> = args => runGuest(args),
    private readonly jobsRepository: Pick<typeof agentJobProvider.jobs, 'job'> = agentJobProvider.jobs,
    private readonly readStatfs: StatfsReader = pathValue => statfsSync(pathValue),
    private readonly logger: AgentContainerPruneLogger = Logging['agent-prune'],
    private readonly guestScript: GuestScriptRunnerPort = { run: (args, input, timeoutMs) => runGuest(args, input, timeoutMs) },
    private readonly taskThreads: () => AgentWorkspaceTaskThreadPort = () => new AgentWorkspaceTaskThreadRepository(new DesktopPostgresConnection(postgresClient)),
    private readonly conversationsRoot: string = GUEST_CONVERSATIONS_ROOT,
    private readonly pruneSettings: () => Promise<AgentContainerPruneSettingsPort> = async() => {
      const { vmStorageRetentionService } = await import('@pkg/main/vmStorageRetention/VmStorageRetentionService');

      return vmStorageRetentionService.agentContainerPruneSettings();
    },
    /** GitHub token the platform already uses for agent pushes (same source as GitMirrorCache / git_push). */
    private readonly saveCredentials: AgentWorkspaceSaveCredentialPort = {
      githubToken: async() => {
        const { getIntegrationService } = await import('@pkg/agent/services/IntegrationService');

        return (await getIntegrationService().getIntegrationValue('github', 'token'))?.value;
      },
    },
    /** Story A's AgentDependencyReclaimer for the C6 deps step; wired by the composition root. */
    private readonly dependencyReclaimer: () => AgentContainerDependencyReclaimerPort | undefined =
      () => new AgentDependencyReclaimRuntimeFactory().createPruneReclaimer(AgentWorkspaceRemovalGateRegistry.shared()),
  ) {}

  createPruner(retentionMs?: number, lifecycle?: AgentContainerLifecycleSettings): AgentContainerPruner {
    const environmentConfig = AgentContainerPruneConfig.fromEnvironment(this.environment);
    const config = retentionMs === undefined
      ? environmentConfig
      : new AgentContainerPruneConfig(retentionMs, environmentConfig.thresholdPercent);
    const docker: AgentContainerDockerCommandPort = new GuestDockerCommandRunner(this.guestCommand);
    const guest: GuestRuntimeCommandPort = { run: args => this.guestCommand(args) };
    const vmData = new DataDiskHealthService(new GuestVmExecutorAdapter(this.guestCommand));
    const vmProbe = new VmAgentContainerDiskUsageProbe(guest, vmData);
    const macProbe = new MacDataVolumeDiskUsageProbe(() => this.userDataPath, this.readStatfs);
    const diskUsage = new AgentContainerDiskUsageProbe(vmProbe, macProbe);
    const hasher = new PersistenceKeyHasher();
    const inventory = new AgentContainerInventory(docker, hasher);
    const jobs = new DurableAgentContainerJobRegistry(this.jobsRepository);
    const results = new AgentContainerPruneLastResultStore(path.join(this.userDataPath, AGENT_CONTAINER_PRUNE_RESULT_FILE));
    const lock = new FileAgentContainerPruneExecutionLock(path.join(this.userDataPath, AGENT_CONTAINER_PRUNE_LOCK_FILE));

    return new AgentContainerPruner({
      inventory,
      jobs,
      policy: new AgentContainerPruneEligibilityPolicy(config.retentionMs),
      usage: diskUsage,
      results,
      lock,
      logger: this.logger,
      config,
      workspaces: this.createWorkspaceSweeper(config, inventory, hasher),
      lifecycle: this.createLifecycle(config, inventory, docker, lifecycle),
    });
  }

  /** Always present, so every removal path saves first (B2); `enabled` only switches the C2-C6 timers on. */
  private createLifecycle(
    config: AgentContainerPruneConfig,
    inventory: AgentContainerInventory,
    docker: AgentContainerDockerCommandPort,
    lifecycle: AgentContainerLifecycleSettings | undefined,
  ) {
    const settings: AgentContainerLifecycleSettings = lifecycle ?? {
      enabled: false, parkedSaveAfterMs: 60 * 60_000, finishedRetentionMs: config.retentionMs, stoppedRemoveMs: 5 * 60_000,
      lowDiskTriggerFreeBytes: 10 * 1024 ** 3, lowDiskTargetFreeBytes: 15 * 1024 ** 3,
    };
    const recordDirectory = path.join(this.userDataPath, AGENT_WORKSPACE_SAVE_RECORD_DIRECTORY);
    const saver = new AgentWorkspaceSaver(
      new DockerAgentWorkspaceSaveLayerLocator(docker),
      { run: (args, stdin, timeoutMs) => this.guestScript.run(args, stdin, timeoutMs) },
      this.saveCredentials,
      Date.now,
      AgentWorkspaceSaver.DEFAULT_TIMEOUT_MS,
      {
        stagingRoot: AGENT_WORKSPACE_BUNDLE_STAGING_ROOT,
        archive: new AgentWorkspaceBundleArchive(
          recordDirectory,
          new GuestBundleTransfer(() => paths.sullaRuntime, AGENT_WORKSPACE_BUNDLE_STAGING_ROOT),
        ),
      },
    );

    return {
      settings,
      policy: new AgentContainerLifecyclePolicy(settings),
      remover: new AgentContainerSaveThenRemove({
        inventory,
        saver,
        records: new AgentWorkspaceSaveRecordStore(recordDirectory),
        gate: AgentWorkspaceRemovalGateRegistry.shared(),
        logger: this.logger,
      }),
      reclaimer: this.dependencyReclaimer(),
      concurrency: 2,
    };
  }

  private createWorkspaceSweeper(
    config: AgentContainerPruneConfig,
    inventory: AgentContainerInventory,
    hasher: PersistenceKeyHasher,
  ): AgentWorkspaceSweeper {
    const savedWorkspaceRecords = new AgentWorkspaceSaveRecordStore(
      path.join(this.userDataPath, AGENT_WORKSPACE_SAVE_RECORD_DIRECTORY),
    );

    return new AgentWorkspaceSweeper({
      directories: new GuestConversationWorkspaceRemover(this.guestScript, this.conversationsRoot),
      references:  inventory,
      owners:      new AgentWorkspaceOwnershipResolver(this.taskThreads(), hasher),
      policy:      new AgentWorkspaceRetentionPolicy(config.retentionMs),
      reporter:    new AgentWorkspaceGitStateReporter(this.logger),
      savedWorkspaceRecords,
      gitStateProof: new AgentWorkspaceGitStateSaveProof(this.conversationsRoot),
      removalGate: AgentWorkspaceRemovalGateRegistry.shared(),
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

    return new AgentContainerPruneScheduler(settingsDriven, this.logger);
  }
}
