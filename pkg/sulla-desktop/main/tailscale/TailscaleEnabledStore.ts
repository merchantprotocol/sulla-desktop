// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { SullaSettingsModel } from '@pkg/agent/database/models/SullaSettingsModel';

export const TAILSCALE_ENABLED_SETTING = 'tailscaleEnabled';
export const TAILSCALE_FORCE_BUILT_IN_SETTING = 'tailscaleForceBuiltIn';

/** Narrow persistence port for the user's built-in Tailscale enabled preference. */
export interface TailscaleEnabledStore {
  getEnabled(): Promise<boolean>;
  setEnabled(enabled: boolean): Promise<void>;
  getForceBuiltIn?(): Promise<boolean>;
}

/** Stores the toggle in Sulla's authoritative settings model. */
export class SullaSettingsTailscaleStore implements TailscaleEnabledStore {
  async getEnabled(): Promise<boolean> {
    return await SullaSettingsModel.get(TAILSCALE_ENABLED_SETTING, false) === true;
  }

  async setEnabled(enabled: boolean): Promise<void> {
    await SullaSettingsModel.set(TAILSCALE_ENABLED_SETTING, enabled, 'boolean');
  }

  /** Reads the optional Settings override; false keeps signed-in system Tailscale as the preferred backend. */
  async getForceBuiltIn(): Promise<boolean> {
    return await SullaSettingsModel.get(TAILSCALE_FORCE_BUILT_IN_SETTING, false) === true;
  }
}
