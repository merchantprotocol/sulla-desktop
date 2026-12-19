// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { LegacyDeviceIdSource } from './FileDeviceIdStore';

/** The id used to live in SullaSettings (Electron userData); loaded lazily so the key path stays DB-free. */
export class SettingsLegacyDeviceIdSource implements LegacyDeviceIdSource {
  static readonly KEY = 'sullaCloudDeviceId';

  async read(): Promise<string | null> {
    const { SullaSettingsModel } = await import('@pkg/agent/database/models/SullaSettingsModel');
    const existing = (await SullaSettingsModel.get(SettingsLegacyDeviceIdSource.KEY, '')) as string;

    return existing || null;
  }
}
