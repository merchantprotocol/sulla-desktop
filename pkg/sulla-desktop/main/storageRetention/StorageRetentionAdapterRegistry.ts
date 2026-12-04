// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import {
  STORAGE_RETENTION_CATEGORIES,
  type StorageRetentionCategory,
  type StorageRetentionCategoryAdapter,
  type StorageRetentionOperation,
  type StorageRetentionPressureTier,
} from './StorageRetentionContracts';

/** Holds the closed, typed set of category owners used by a retention pass. */
export class StorageRetentionAdapterRegistry {
  private readonly adapters = new Map<StorageRetentionCategory, StorageRetentionCategoryAdapter>();

  register(adapter: StorageRetentionCategoryAdapter): void {
    if (!this.isValid(adapter)) throw new Error('Invalid storage-retention adapter');
    if (this.adapters.has(adapter.category)) throw new Error('Only one composed adapter is allowed per storage category');
    this.adapters.set(adapter.category, adapter);
  }

  has(category: StorageRetentionCategory): boolean {
    return this.adapters.has(category);
  }

  ordered(
    pressureTier: StorageRetentionPressureTier,
    fairnessCursor: StorageRetentionCategory | null,
  ): StorageRetentionCategoryAdapter[] {
    const priorities:Record<StorageRetentionPressureTier, StorageRetentionCategory[]> = {
      '95': ['conversation-logs', 'application-logs', 'scratch', 'package-cache', 'provider-cli', 'docker-images', 'buildkit-cache', 'agent-workspaces', 'conversation-runtime', 'docker-logs', 'postgres'],
      '90': ['conversation-logs', 'application-logs', 'scratch', 'docker-images', 'buildkit-cache', 'package-cache', 'provider-cli', 'agent-workspaces', 'conversation-runtime', 'docker-logs', 'postgres'],
      '80': ['conversation-logs', 'application-logs', 'scratch', 'package-cache', 'provider-cli', 'agent-workspaces', 'docker-images', 'buildkit-cache', 'conversation-runtime', 'docker-logs', 'postgres'],
      normal: ['conversation-logs', 'application-logs', 'scratch', 'package-cache', 'provider-cli', 'agent-workspaces', 'docker-images', 'buildkit-cache', 'conversation-runtime', 'docker-logs', 'postgres'],
    };
    const adapters = priorities[pressureTier].flatMap(category => {
      const adapter = this.adapters.get(category);
      return adapter ? [adapter] : [];
    });
    const lastIndex = adapters.findIndex(adapter => adapter.category === fairnessCursor);
    return lastIndex < 0 ? adapters : [...adapters.slice(lastIndex + 1), ...adapters.slice(0, lastIndex + 1)];
  }

  private isValid(adapter: StorageRetentionCategoryAdapter): boolean {
    if (!adapter || !(STORAGE_RETENTION_CATEGORIES as readonly string[]).includes(adapter.category)
      || typeof adapter.adapterId !== 'string' || !/^[a-z0-9][a-z0-9.-]{0,63}$/i.test(adapter.adapterId)) return false;
    const allowedOperations:Partial<Record<StorageRetentionCategory, StorageRetentionOperation[]>> = {
      'conversation-runtime': ['storage-cleanup', 'conversation-runtime-owner-api'],
      'conversation-logs': ['diagnostic-log-writer'],
      'application-logs': ['diagnostic-log-writer'],
      'agent-workspaces': ['storage-cleanup'],
      scratch: ['scratch-owner-api'],
      'package-cache': ['package-manager-cache-gc'],
      'provider-cli': ['provider-cli-version-prune'],
      'docker-images': ['docker-verified-image-tags'],
      'buildkit-cache': ['buildkit-builder-cache'],
    };
    const supported = Boolean(allowedOperations[adapter.category]?.includes(adapter.operation));
    return supported
      && typeof adapter.inspect === 'function'
      && typeof adapter.plan === 'function'
      && (adapter.operation === 'storage-cleanup' ? adapter.execute === undefined : typeof adapter.execute === 'function');
  }
}
