// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { SullaSettingsModel } from '@pkg/agent/database/models/SullaSettingsModel';
import { GuestDockerContainerExec } from '@pkg/agent/services/AgentWorkspaceGitStateGuestPorts';
import { GUEST_CONVERSATIONS_ROOT, runGuest } from '@pkg/agent/services/GuestRuntimeTransport';
import { VmStorageMaintenanceSettingsStore } from '@pkg/main/vmStorageRetention/VmStorageMaintenanceSettingsStore';
import Logging from '@pkg/utils/logging';

import { AgentContainerWorkspaceLocator } from './AgentContainerWorkspaceLocator';
import { AgentDependencyIdleReclaimPass, type DependencyReclaimWorkspaceGate } from './AgentDependencyIdleReclaimPass';
import { AgentDependencyIdleReclaimScheduler } from './AgentDependencyIdleReclaimScheduler';
import { AgentDependencyReclaimer } from './AgentDependencyReclaimer';
import type { DependencyReclaimClock, DependencyReclaimLogger } from './AgentDependencyReclaimTypes';
import { DependencyReclaimBeforeStopHook, type ContainerBeforeStopHook, type DependencyReclaimSettingsPort } from './ContainerBeforeStopHook';
import { ContainerYarnCacheSweepHook, SequentialContainerBeforeStopHook } from './ContainerYarnCacheSweepHook';
import { PruneDependencyReclaimerAdapter } from './PruneDependencyReclaimerAdapter';

/** Main-process composition root for dependency reclaim; behaviour stays injectable in the classes. */
export class AgentDependencyReclaimRuntimeFactory {
  constructor(
    private readonly guestCommand: (args: string[], input: string | undefined, timeoutMs: number) => Promise<string> = (args, input, timeoutMs) => runGuest(args, input, timeoutMs),
    private readonly logger: DependencyReclaimLogger = Logging['agent-prune'],
    private readonly conversationsRoot: string = GUEST_CONVERSATIONS_ROOT,
    private readonly settings: DependencyReclaimSettingsPort = new VmStorageMaintenanceSettingsStore({
      get: (property, defaultValue) => SullaSettingsModel.get(property, defaultValue),
      // Read-only here: settings (and the 24 h migration) are written by the storage maintenance store only.
      set: async() => { throw new Error('Dependency reclaim never writes storage settings') },
    }, { migrate: false }),
    private readonly clock: DependencyReclaimClock = { now: () => Date.now() },
  ) {}

  createLocator(): AgentContainerWorkspaceLocator {
    return new AgentContainerWorkspaceLocator({ run: args => this.guestCommand(['docker', ...args], undefined, 30_000) }, this.conversationsRoot);
  }

  /** The low-disk (C6) prune step uses this through the DependencyReclaimer interface. */
  createReclaimer(): AgentDependencyReclaimer {
    return new AgentDependencyReclaimer(
      new GuestDockerContainerExec((args, input, timeoutMs) => this.guestCommand(args, input, timeoutMs)),
      { run: (args, timeoutMs) => this.guestCommand(args, undefined, timeoutMs) },
      this.logger,
      // The VM conversations dir holds provider homes and receipts, never a reclaimable workspace.
      [this.conversationsRoot],
    );
  }

  /** C2/C4 immediate: the launcher calls this before a container stops (park, close, stop). */
  createBeforeStopHook(): ContainerBeforeStopHook {
    return new SequentialContainerBeforeStopHook([
      new DependencyReclaimBeforeStopHook(this.createReclaimer(), this.createLocator(), this.settings, this.logger),
      new ContainerYarnCacheSweepHook(new GuestDockerContainerExec((args, input, timeoutMs) => this.guestCommand(args, input, timeoutMs)), this.logger, 5_000),
    ]);
  }

  /** C6: the prune pass's low-disk deps step, gated like the idle pass. */
  createPruneReclaimer(gate: DependencyReclaimWorkspaceGate): PruneDependencyReclaimerAdapter {
    return new PruneDependencyReclaimerAdapter(this.createLocator(), this.createReclaimer(), gate);
  }

  /** C1: the 5-minute idle pass, gated by the shared AgentWorkspaceRemovalGate (required). */
  createScheduler(gate: DependencyReclaimWorkspaceGate): AgentDependencyIdleReclaimScheduler {
    const pass = new AgentDependencyIdleReclaimPass(this.createLocator(), this.createReclaimer(), this.settings, this.logger, this.clock, gate);
    return new AgentDependencyIdleReclaimScheduler(pass, this.logger);
  }
}

/** Owns the one before-stop hook shared by every container lifecycle in the main process. */
export class AgentDependencyReclaimRegistry {
  private static hook: ContainerBeforeStopHook | undefined;

  static beforeStopHook(): ContainerBeforeStopHook {
    AgentDependencyReclaimRegistry.hook ??= new AgentDependencyReclaimRuntimeFactory().createBeforeStopHook();
    return AgentDependencyReclaimRegistry.hook;
  }
}
