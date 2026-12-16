// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import fs from 'node:fs';
import os from 'node:os';

import { DesktopPostgresConnection } from '@pkg/agent/app/Database/DesktopPostgresConnection';
import { postgresClient } from '@pkg/agent/database/PostgresClient';
import { SullaSettingsModel } from '@pkg/agent/database/models/SullaSettingsModel';
import { GitMirrorCache } from '@pkg/agent/services/gitCache/GitMirrorCache';
import { runGuest } from '@pkg/agent/services/GuestRuntimeTransport';
import { resolveMemorySeedDir } from '@pkg/agent/utils/sullaPaths';
import { imageRepositoryKey } from '@pkg/backend/bundledImages';
import { newerCliRelease } from '@pkg/backend/providerCliUpdates';
import { GuestDockerImageRetentionOwner } from '@pkg/main/storageRetentionAdapters/GuestDockerImageRetentionOwner';
import { StorageRetentionAdapterFactory } from '@pkg/main/storageRetentionAdapters/GuestStorageRetentionOwners';
import { DiagnosticLogExpiryTask } from '@pkg/utils/DiagnosticLogExpiryTask';
import paths from '@pkg/utils/paths';

import { DiagnosticLogExpiryRetentionTask } from './DiagnosticLogExpiryRetentionTask';
import { DockerAnonymousVolumePruneTask } from './DockerAnonymousVolumePruneTask';
import { DockerBuildCachePruneTask } from './DockerBuildCachePruneTask';
import { DockerImageRetentionTask } from './DockerImageRetentionTask';
import { FsTrimTask } from './FsTrimTask';
import { GitMirrorCacheMaintenanceTask } from './GitMirrorCacheMaintenanceTask';
import { GuestDataDiskPressureSource } from './GuestDataDiskPressureSource';
import { GuestLogRotationTask } from './GuestLogRotationTask';
import { GuestNpmCacheTask } from './GuestNpmCacheTask';
import { GuestDirectoryJanitor, GuestScriptRunner } from './GuestShellScripts';
import { GuestStorageRetentionRuntime } from './GuestStorageRetentionRuntime';
import { HostHomeLeftoverJanitorTask } from './HostHomeLeftoverJanitorTask';
import { LegacyRuntimeDocsRetireTask } from './LegacyRuntimeDocsRetireTask';
import { ManagedImageGenerationPolicy } from './ManagedImageGenerationPolicy';
import { MemorySeedDigestSweepTask, MemorySeedDirectoryDigest } from './MemorySeedDigestSweepTask';
import { providerCliCacheRuntime } from './ProviderCliCacheRuntime';
import { ProviderCliMaintenanceMutationGuard } from './ProviderCliMaintenanceMutationGuard';
import { ProviderCliVersionPruneTask } from './ProviderCliVersionPruneTask';
import { HomeLeftoverJobLivenessRepository } from './repositories/HomeLeftoverJobLivenessRepository';
import { ProviderCliPinnedVersionRepository } from './repositories/ProviderCliPinnedVersionRepository';
import type { RuntimeBackendPinSource } from './RuntimeBackendPinSource';
import { ReadySullaSettingsBackend } from './ReadySullaSettingsBackend';
import { VmLeftoverFolderSweepTask } from './VmLeftoverFolderSweepTask';
import { VmStorageMaintenanceSettingsStore } from './VmStorageMaintenanceSettingsStore';
import { VmStorageRetentionRunner } from './VmStorageRetentionRunner';
import { VmStorageRetentionScheduler } from './VmStorageRetentionScheduler';
import { VmStorageRetentionStateStore } from './VmStorageRetentionStateStore';
import type { VmGuestCommandPort, VmRetentionTask, VmStorageRetentionLogger } from './VmStorageRetentionTypes';

export interface VmStorageRetentionRuntime {
  settings: VmStorageMaintenanceSettingsStore;
  state: VmStorageRetentionStateStore;
  scheduler: VmStorageRetentionScheduler;
}

/** Main-process composition root. Behaviour lives in the injected classes. */
export class VmStorageRetentionRuntimeFactory {
  constructor(
    private readonly userDataPath: string,
    private readonly pins: RuntimeBackendPinSource,
    private readonly logger: VmStorageRetentionLogger,
    private readonly guest: VmGuestCommandPort = { run: (args, options) => runGuest(args, options?.input, options?.timeoutMs) },
  ) {}

  create(): VmStorageRetentionRuntime {
    const settings = new VmStorageMaintenanceSettingsStore(new ReadySullaSettingsBackend());
    const state = VmStorageRetentionStateStore.inDirectory(this.userDataPath);
    const runner = new VmStorageRetentionRunner(this.createTasks(), state, this.logger);
    // The pressure source lets the one existing maintenance timer run sooner at the 80/90/95% tiers.
    const scheduler = new VmStorageRetentionScheduler(
      runner,
      settings,
      this.logger,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      new GuestDataDiskPressureSource(this.guest),
    );
    return { settings, state, scheduler };
  }

  /**
   * Order matters: deletes first, Docker next, fstrim last so it returns
   * everything freed. Each task's `weight` decides whether it may run in the
   * startup grace (light) or waits for it to pass (heavy).
   */
  createTasks(): VmRetentionTask[] {
    const scripts = new GuestScriptRunner(this.guest);
    const janitor = new GuestDirectoryJanitor(scripts);
    const runtime = new GuestStorageRetentionRuntime(this.guest, this.pins);
    const owner = new GuestDockerImageRetentionOwner(runtime, { read: () => runtime.storageRetentionImagePinInventory() });
    const adapter = new StorageRetentionAdapterFactory(runtime).create().dockerImages;
    const policy = new ManagedImageGenerationPolicy({
      repositoryOf: reference => {
        try { return imageRepositoryKey(reference.split('@')[0]) } catch { return undefined }
      },
    });
    // Ownership (leases + job/live inventories) lets the pruner delete unowned versions.
    const pruner = () => providerCliCacheRuntime.createPruner({
      selections:    { read: async() => await SullaSettingsModel.get('approvedProviderCliVersions', {}) as Record<string, unknown> },
      directory:     janitor,
      isNewer:       newerCliRelease,
      pins:          new ProviderCliPinnedVersionRepository(new DesktopPostgresConnection(postgresClient)),
      mutationGuard: new ProviderCliMaintenanceMutationGuard(new VmStorageMaintenanceSettingsStore(new ReadySullaSettingsBackend())),
    });
    return [
      new GuestLogRotationTask(scripts),
      new DiagnosticLogExpiryRetentionTask(new DiagnosticLogExpiryTask(
        { application: paths.logs },
        { logger: this.logger },
      )),
      new HostHomeLeftoverJanitorTask({
        homeDir: os.homedir(),
        fs:      fs.promises,
        jobs:    new HomeLeftoverJobLivenessRepository(new DesktopPostgresConnection(postgresClient)),
        logger:  this.logger,
      }),
      new LegacyRuntimeDocsRetireTask(janitor),
      new MemorySeedDigestSweepTask(janitor, new MemorySeedDirectoryDigest(() => resolveMemorySeedDir())),
      VmLeftoverFolderSweepTask.create(scripts, janitor, this.logger),
      new GuestNpmCacheTask(scripts),
      new ProviderCliVersionPruneTask(pruner),
      new GitMirrorCacheMaintenanceTask(new GitMirrorCache()),
      new DockerImageRetentionTask(owner, adapter, policy, this.guest),
      new DockerBuildCachePruneTask(scripts),
      new DockerAnonymousVolumePruneTask(scripts),
      new FsTrimTask(scripts),
    ];
  }
}
