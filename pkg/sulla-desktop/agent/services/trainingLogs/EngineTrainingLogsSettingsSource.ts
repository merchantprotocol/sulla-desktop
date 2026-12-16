// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { TrainingLogsSettingsSource, TrainingLogsSettingsValue } from '../TrainingLogsPreference';

import type { Settings } from '@pkg/config/settings';
import { getSettings } from '@pkg/config/settingsImpl';
import mainEvents from '@pkg/main/mainEvents';

/**
 * Main-process settings.json plus the `settings-update` event every save emits.
 *
 * Kept in its own module because it is the only Electron-main dependency of the
 * training-logs preference. The sulla-tools image replaces this file with an
 * inert source (services/sulla-tools/src/trainingLogsSettingsSource.container.ts),
 * the same way it swaps the first-run credentials module.
 */
export class EngineTrainingLogsSettingsSource implements TrainingLogsSettingsSource {
  current(): TrainingLogsSettingsValue | undefined {
    return getSettings()?.application?.trainingLogs;
  }

  subscribe(listener: (value: TrainingLogsSettingsValue | undefined) => void): void {
    mainEvents.on('settings-update', (settings: Settings) => listener(settings?.application?.trainingLogs));
  }
}
