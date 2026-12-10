// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import Electron from 'electron';
import { statfsSync } from 'node:fs';
import path from 'node:path';

import { agentJobProvider } from '@pkg/agent/app/Providers/AgentJobServiceProvider';
import { runGuest } from '@pkg/agent/services/GuestRuntimeTransport';
import { DataDiskHealthService } from '@pkg/backend/sullaRuntime/DataDiskHealthService';
import Logging from '@pkg/utils/logging';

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

/** Main-process composition root. Behavior remains injectable in the component classes. */
export class AgentContainerPruneRuntimeFactory {
  constructor(
    private readonly userDataPath: string = Electron.app.getPath('userData'),
    private readonly environment: NodeJS.ProcessEnv = process.env,
    private readonly guestCommand: (args: string[]) => Promise<string> = args => runGuest(args),
    private readonly jobsRepository: Pick<typeof agentJobProvider.jobs, 'job'> = agentJobProvider.jobs,
    private readonly readStatfs: StatfsReader = pathValue => statfsSync(pathValue),
    private readonly logger: AgentContainerPruneLogger = Logging['agent-prune'],
  ) {}

  createPruner(): AgentContainerPruner {
    const config = AgentContainerPruneConfig.fromEnvironment(this.environment);
    const docker: AgentContainerDockerCommandPort = new GuestDockerCommandRunner(this.guestCommand);
    const guest: GuestRuntimeCommandPort = { run: args => this.guestCommand(args) };
    const vmData = new DataDiskHealthService(new GuestVmExecutorAdapter(this.guestCommand));
    const vmProbe = new VmAgentContainerDiskUsageProbe(guest, vmData);
    const macProbe = new MacDataVolumeDiskUsageProbe(() => this.userDataPath, this.readStatfs);
    const diskUsage = new AgentContainerDiskUsageProbe(vmProbe, macProbe);
    const inventory = new AgentContainerInventory(docker);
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
    });
  }

  createScheduler(): AgentContainerPruneScheduler {
    return new AgentContainerPruneScheduler(this.createPruner(), this.logger);
  }
}
