// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { ProviderCliPruneMutationGuard } from '@pkg/backend/ProviderCliVersionPruner';

import type { VmStorageMaintenanceSettings } from './VmStorageMaintenanceSettings';

/**
 * Final check before each CLI version delete: storage.maintenance.enabled must
 * still be on. A read failure (including settings not loaded yet) refuses.
 */
export class ProviderCliMaintenanceMutationGuard implements ProviderCliPruneMutationGuard {
  constructor(private readonly settings: { read(): Promise<VmStorageMaintenanceSettings> }) {}

  async assertMutationAllowed(): Promise<boolean> {
    try {
      return (await this.settings.read()).enabled === true;
    } catch {
      return false;
    }
  }
}
