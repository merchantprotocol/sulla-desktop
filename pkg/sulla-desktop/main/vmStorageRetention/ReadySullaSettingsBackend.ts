// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { SullaSettingsModel } from '@pkg/agent/database/models/SullaSettingsModel';

import type { VmStorageSettingsBackend } from './VmStorageMaintenanceSettingsStore';

/** The settings model surface the ready-gated backend uses; tests inject a fake. */
export interface SullaSettingsReadinessSource {
  readonly ready: boolean;
  get(property: string, defaultValue: unknown): Promise<unknown>;
  set(property: string, value: unknown, cast: 'boolean' | 'number'): Promise<void>;
}

export class VmStorageSettingsNotReadyError extends Error {
  constructor() {
    super('Sulla settings are still loading from the database.');
    this.name = 'VmStorageSettingsNotReadyError';
  }
}

/**
 * Until the settings database finishes bootstrapping, SullaSettingsModel serves
 * code defaults (storage.maintenance.enabled=true). Treat that window as a read
 * error so the store fails closed and the scheduler retries with its backoff,
 * instead of running maintenance the user may have switched off.
 */
export class ReadySullaSettingsBackend implements VmStorageSettingsBackend {
  constructor(private readonly model: SullaSettingsReadinessSource = SullaSettingsModel as unknown as SullaSettingsReadinessSource) {}

  async get(property: string, defaultValue: unknown): Promise<unknown> {
    if (!this.model.ready) throw new VmStorageSettingsNotReadyError();
    return await this.model.get(property, defaultValue);
  }

  async set(property: string, value: unknown, cast: 'boolean' | 'number'): Promise<void> {
    if (!this.model.ready) throw new VmStorageSettingsNotReadyError();
    await this.model.set(property, value, cast);
  }
}
