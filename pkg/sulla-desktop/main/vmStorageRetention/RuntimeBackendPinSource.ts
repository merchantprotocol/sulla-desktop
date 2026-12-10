// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { SullaRuntimeImagePinInventory, StorageRetentionRuntime } from '@pkg/backend/sullaRuntime/StorageRetentionRuntime';

export interface RuntimeBackendEvents {
  on(event: 'k8s-check-state', listener: (backend: unknown) => void): unknown;
}

/**
 * Captures the running Sulla runtime backend from `k8s-check-state` so the
 * image task can read the exact pin inventory. Until a backend has been seen
 * the inventory reads as incomplete and image removal fails closed.
 */
export class RuntimeBackendPinSource {
  private backend?: Pick<StorageRetentionRuntime, 'storageRetentionImagePinInventory'>;

  attach(events: RuntimeBackendEvents): void {
    events.on('k8s-check-state', backend => this.offer(backend));
  }

  offer(backend: unknown): void {
    if (backend && typeof (backend as StorageRetentionRuntime).storageRetentionImagePinInventory === 'function') {
      this.backend = backend as StorageRetentionRuntime;
    }
  }

  read(): SullaRuntimeImagePinInventory {
    if (!this.backend) {
      return { complete: false, references: [], managedRepositories: [], imageIds: [], blockers: ['docker-image-runtime-backend-not-attached'] };
    }
    return this.backend.storageRetentionImagePinInventory();
  }
}
