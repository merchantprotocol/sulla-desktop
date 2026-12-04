// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { randomUUID } from 'node:crypto';

import { State, type VMBackend } from '@pkg/backend/backend';
import { DataDiskHealthParser, DataDiskHealthService, type DataDiskHealthStatus } from '@pkg/backend/sullaRuntime/DataDiskHealthService';
import mainEvents from '@pkg/main/mainEvents';
import type { ServiceLifecycleManager } from '@pkg/agent/services/ServiceLifecycleManager';

import type { LifecycleRegistrationProvider } from '@pkg/main/startup/LifecycleRegistrationProvider';
import {
  JsonStorageRetentionStateRepository,
  type StorageRetentionStateRepository,
} from './StorageRetentionPolicy';
import {
  StorageCleanupRetentionAdapter,
  StorageCleanupRetentionInventoryReader,
} from './StorageCleanupRetentionAdapter';
import {
  type StorageRetentionCategoryAdapter,
  type StorageRetentionCleanupAuthority,
} from './StorageRetentionContracts';
import { StorageRetentionService, type StorageRetentionTimers } from './StorageRetentionService';

interface BackendStateEventSource {
  on(event: 'k8s-check-state', listener: (backend: VMBackend) => void): unknown;
  off(event: 'k8s-check-state', listener: (backend: VMBackend) => void): unknown;
}

/** Loads the existing StorageCleanupService only when a typed cleanup call is first made. */
class LazyStorageCleanupAuthority implements StorageRetentionCleanupAuthority {
  private delegate: Promise<StorageRetentionCleanupAuthority> | undefined;

  inventory(): ReturnType<StorageRetentionCleanupAuthority['inventory']> {
    return this.getDelegate().then(cleanup => cleanup.inventory());
  }

  plan(input: Parameters<StorageRetentionCleanupAuthority['plan']>[0]): ReturnType<StorageRetentionCleanupAuthority['plan']> {
    return this.getDelegate().then(cleanup => cleanup.plan(input));
  }

  execute(planId: Parameters<StorageRetentionCleanupAuthority['execute']>[0]): ReturnType<StorageRetentionCleanupAuthority['execute']> {
    return this.getDelegate().then(cleanup => cleanup.execute(planId));
  }

  private getDelegate(): Promise<StorageRetentionCleanupAuthority> {
    if (!this.delegate) {
      this.delegate = import('@pkg/main/storageCleanup/StorageCleanupService')
        .then(module => module.getStorageCleanupService())
        .catch(error => {
          this.delegate = undefined;
          throw error;
        });
    }
    return this.delegate;
  }
}

export interface StorageRetentionLifecycleDependencies {
  events?: BackendStateEventSource;
  cleanup?: StorageRetentionCleanupAuthority;
  repository?: StorageRetentionStateRepository;
  adapters?: readonly StorageRetentionCategoryAdapter[];
  readDiskHealth?(): Promise<DataDiskHealthStatus>;
  now?(): Date;
  randomId?(): string;
  timers?: StorageRetentionTimers;
}

/** Owns VM-ready detection, closed adapter composition, and retention start/stop wiring. */
export class StorageRetentionLifecycleRegistration implements LifecycleRegistrationProvider {
  readonly name = 'storage-retention';

  private readonly events: BackendStateEventSource;
  private backend: VMBackend | undefined;
  private service: StorageRetentionService | undefined;
  private started = false;

  constructor(private readonly dependencies: StorageRetentionLifecycleDependencies = {}) {
    this.events = dependencies.events ?? mainEvents;
    // Subscribe at composition time so an early VM-ready event is available to startup.
    this.events.on('k8s-check-state', this.onBackendState);
  }

  register(lifecycle: ServiceLifecycleManager): void {
    lifecycle.registerOnce(
      this.name,
      ['database-manager'],
      async() => this.start(),
      async() => this.stop(),
      { stopTimeoutMs: StorageRetentionService.SHUTDOWN_TIMEOUT_MS },
    );
  }

  dispose(): void {
    this.events.off('k8s-check-state', this.onBackendState);
  }

  private start(): void {
    if (this.started) return;
    this.service ??= this.createService();
    this.service.start();
    this.started = true;
  }

  private async stop(): Promise<void> {
    this.started = false;
    await this.service?.stop();
  }

  private onBackendState = (backend: VMBackend): void => {
    const wasReady = this.backendReady();
    this.backend = backend;
    if (wasReady || !this.backendReady() || !this.started || !this.service) return;

    const service = this.service;
    void service.runAfterCurrent('startup', () => this.started && this.service === service).catch(() => undefined);
  };

  private backendReady(): boolean {
    return this.backend?.state === State.STARTED || this.backend?.state === State.DISABLED;
  }

  private readDiskHealth(): Promise<DataDiskHealthStatus> {
    if (this.dependencies.readDiskHealth) return this.dependencies.readDiskHealth();
    if (!this.backendReady() || !this.backend) return Promise.resolve(DataDiskHealthParser.unknown());
    return new DataDiskHealthService(this.backend.executor).read();
  }

  private createService(): StorageRetentionService {
    const now = this.dependencies.now ?? (() => new Date());
    const cleanup = this.dependencies.cleanup ?? new LazyStorageCleanupAuthority();
    // StorageCleanup owns proven agent worktrees; runtime owns conversation-runtime.
    // Injected typed owners (including diagnostic-log-writer) join this closed set here,
    // before StorageRetentionService starts and seals registration.
    const adapters = [...this.createCleanupAdapters(cleanup, now), ...(this.dependencies.adapters ?? [])];
    return new StorageRetentionService({
      readDiskHealth: () => this.readDiskHealth(),
      repository: this.dependencies.repository ?? new JsonStorageRetentionStateRepository(),
      cleanup,
      adapters,
      now,
      randomId: this.dependencies.randomId ?? randomUUID,
      ...(this.dependencies.timers ? { timers: this.dependencies.timers } : {}),
    });
  }

  private createCleanupAdapters(
    cleanup: StorageRetentionCleanupAuthority,
    now: () => Date,
  ): StorageRetentionCategoryAdapter[] {
    const inventoryReader = new StorageCleanupRetentionInventoryReader(cleanup, now);
    return [
      new StorageCleanupRetentionAdapter('agent-workspaces', cleanup, inventoryReader, now),
    ];
  }
}
