// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { SullaSettingsModel } from '../database/models/SullaSettingsModel';

export const AGENT_SCREENSHOT_MASKING_SETTING_KEY = 'agentScreenshotMaskingEnabled';

export interface AgentScreenshotMaskingSettingsStore {
  get(property: string, defaultValue: unknown): Promise<unknown>;
}

/** Reads the persisted preference used by both agent screenshot capture paths. */
export class AgentScreenshotMaskingSetting {
  constructor(private readonly settings: AgentScreenshotMaskingSettingsStore = SullaSettingsModel) {}

  async isEnabled(): Promise<boolean> {
    try {
      const value = await this.settings.get(AGENT_SCREENSHOT_MASKING_SETTING_KEY, false);

      return value === true || value === 'true';
    } catch {
      // An unavailable preference store must not prevent screenshots; default is off.
      return false;
    }
  }
}
