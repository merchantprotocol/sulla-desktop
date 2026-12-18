// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { TrainingLogsSettingsSource, TrainingLogsSettingsValue } from '../TrainingLogsPreference';

import type { Settings } from '@pkg/config/settings';
import mainEvents from '@pkg/main/mainEvents';

interface SettingsImplModule {
  getSettings?: () => Settings | undefined;
}

/** Synchronous source for the main process's current settings snapshot. */
export interface EngineSettingsProvider {
  getSettings(): Settings | undefined;
}

/**
 * Resolves `settingsImpl` lazily at call time so importing agent core in
 * non-Electron Node runtimes never pulls in `@pkg/config/settingsImpl` ->
 * `@pkg/utils/version` -> `'electron'`.
 */
export class LazyEngineSettingsProvider implements EngineSettingsProvider {
  constructor(
    private readonly loadModule: () => SettingsImplModule | undefined = LazyEngineSettingsProvider.loadSettingsModule,
  ) {}

  getSettings(): Settings | undefined {
    try {
      const loaded = this.loadModule();

      return typeof loaded?.getSettings === 'function' ? loaded.getSettings() : undefined;
    } catch {
      return undefined;
    }
  }

  private static loadSettingsModule(): SettingsImplModule | undefined {
    if (typeof require !== 'function') {
      return undefined;
    }

    return require('../../../config/settingsImpl') as SettingsImplModule;
  }
}

/**
 * Main-process settings.json plus the `settings-update` event every save emits.
 *
 * Kept in its own module because it is the only Electron-main dependency of the
 * training-logs preference. The sulla-tools image replaces this file with an
 * inert source (services/sulla-tools/src/trainingLogsSettingsSource.container.ts),
 * the same way it swaps the first-run credentials module.
 */
export class EngineTrainingLogsSettingsSource implements TrainingLogsSettingsSource {
  constructor(
    private readonly settingsProvider: EngineSettingsProvider = new LazyEngineSettingsProvider(),
  ) {}

  current(): TrainingLogsSettingsValue | undefined {
    return this.settingsProvider.getSettings()?.application?.trainingLogs;
  }

  subscribe(listener: (value: TrainingLogsSettingsValue | undefined) => void): void {
    mainEvents.on('settings-update', (settings: Settings) => listener(settings?.application?.trainingLogs));
  }
}
