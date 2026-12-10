// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import Electron from 'electron';
import path from 'node:path';

import { AgentContainerPruneConfig, AGENT_CONTAINER_PRUNE_RESULT_FILE } from './AgentContainerPruneConfig';
import { AgentContainerPruneLastResultStore } from './AgentContainerPrunePersistence';
import type { AgentContainerPruneStatus } from './AgentContainerPruneTypes';
import type { MainProcessIpcContext, MainProcessIpcStep } from '@pkg/main/startup/MainProcessIpcContext';

/** Read-only Preferences status endpoint backed by the durable last-run read model. */
export class AgentContainerPruneIpc implements MainProcessIpcStep {
  readonly name = 'agent-container-prune';

  constructor(
    private readonly userDataPath: () => string = () => Electron.app.getPath('userData'),
    private readonly environment: () => NodeJS.ProcessEnv = () => process.env,
  ) {}

  async register(context: MainProcessIpcContext): Promise<void> {
    context.ipc.handle('agent-container-prune:status', async(): Promise<AgentContainerPruneStatus> => {
      const config = AgentContainerPruneConfig.fromEnvironment(this.environment());
      const store = new AgentContainerPruneLastResultStore(path.join(this.userDataPath(), AGENT_CONTAINER_PRUNE_RESULT_FILE));

      return {
        config: { retentionMs: config.retentionMs, thresholdPercent: config.thresholdPercent },
        lastResult: await store.read(),
      };
    });
  }
}
