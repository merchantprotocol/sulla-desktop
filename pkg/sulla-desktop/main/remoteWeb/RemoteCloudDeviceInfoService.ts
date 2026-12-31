// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import os from 'node:os';

import { isCloudSignedIn } from '@pkg/main/cloud/cloudFetch';
import { getDesktopDeviceMetadata } from '@pkg/main/deviceIdentity';
import type { RemoteCloudDeviceInfo } from '@pkg/shared/remoteAccess';

export interface RemoteCloudDeviceInfoDependencies {
  isCloudSignedIn:        typeof isCloudSignedIn;
  getDeviceMetadata:      typeof getDesktopDeviceMetadata;
  getHostname:            () => string;
}

/** Returns only public device identity metadata; never reads or returns Cloud credentials. */
export class RemoteCloudDeviceInfoService {
  constructor(private readonly dependencies: RemoteCloudDeviceInfoDependencies = {
    isCloudSignedIn,
    getDeviceMetadata: getDesktopDeviceMetadata,
    getHostname:       () => os.hostname(),
  }) {}

  async get(): Promise<RemoteCloudDeviceInfo> {
    let fallbackName = 'Sulla Desktop';
    try {
      fallbackName = this.dependencies.getHostname() || fallbackName;
      if (!await this.dependencies.isCloudSignedIn()) {
        return { deviceId: null, deviceName: fallbackName, reason: 'not_signed_in' };
      }
      const metadata = await this.dependencies.getDeviceMetadata();
      return { deviceId: metadata.deviceId, deviceName: metadata.name || fallbackName, reason: null };
    } catch {
      return { deviceId: null, deviceName: fallbackName, reason: 'cloud_status_unavailable' };
    }
  }
}
