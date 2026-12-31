// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { RemoteDeviceDirectory } from '../../app/Services/remoteJobs/RemoteDeviceDirectory';
import { BaseTool, ToolResponse } from '../base';

/** Lists this device and paired devices without exposing keys or tailnet identity. */
export class ListPairedDevicesWorker extends BaseTool {
  name = '';
  description = '';

  constructor(private readonly devices = new RemoteDeviceDirectory()) { super(); }

  protected async _validatedCall(_input: unknown): Promise<ToolResponse> {
    try {
      const devices = this.devices.list();
      return { successBoolean: true, result: { devices }, responseString: JSON.stringify(devices, null, 2) };
    } catch (error) {
      return { successBoolean: false, responseString: `Could not read paired devices: ${(error as Error).message}` };
    }
  }
}
