// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

import { CURRENT_SETTINGS_VERSION, defaultSettings } from './settings';
import { migrateSpecifiedSettingsToCurrentVersion } from './settingsImpl';

describe('automatic update install settings', () => {
  // risk: user preference — upgrading an older settings file must never opt users into automatic restart.
  it('defaults autoInstall off and migrates v19 settings without opting in', () => {
    const migrated = migrateSpecifiedSettingsToCurrentVersion({
      version: 19,
      application: { updater: { enabled: true } },
    }, false);

    expect(CURRENT_SETTINGS_VERSION).toBe(20);
    expect(defaultSettings.application.updater.autoInstall).toBe(false);
    expect(migrated.application?.updater?.autoInstall).toBe(false);
  });
});
