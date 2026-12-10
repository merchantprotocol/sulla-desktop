// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

type SettingWriter = (key: string, value: any) => Promise<void>;

/** Applies the one-time migration from the former default without overriding later user choices. */
export class CameraQualityDefaultsMigration {
  constructor(private readonly saveSetting: SettingWriter) {}

  async resolve(savedQuality: unknown, defaultsV2Flag: unknown): Promise<string> {
    let quality = typeof savedQuality === 'string' && savedQuality ? savedQuality : '1080p';
    if (defaultsV2Flag === true) return quality;

    if (quality === '720p') {
      quality = '1080p';
      await this.saveSetting('cameraQuality', quality);
    }

    await this.saveSetting('qualityDefaultsV2', true);
    return quality;
  }
}
