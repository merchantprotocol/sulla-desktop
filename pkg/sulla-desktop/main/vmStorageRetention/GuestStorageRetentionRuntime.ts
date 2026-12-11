// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { SullaRuntimeImagePinInventory, StorageRetentionRuntime } from '@pkg/backend/sullaRuntime/StorageRetentionRuntime';

import type { RuntimeBackendPinSource } from './RuntimeBackendPinSource';
import type { VmGuestCommandPort } from './VmStorageRetentionTypes';

/** StorageRetentionRuntime over the guest command runner plus the captured pin inventory. */
export class GuestStorageRetentionRuntime implements StorageRetentionRuntime {
  constructor(private readonly guest: VmGuestCommandPort, private readonly pins: RuntimeBackendPinSource) {}

  execCommand(...command: string[]): Promise<void>;
  execCommand(options: object, ...command: string[]): Promise<any>;
  async execCommand(...input: unknown[]): Promise<any> {
    const [first, ...rest] = input;
    const options = typeof first === 'object' && first !== null ? first as { capture?: boolean } : {};
    const command = (typeof first === 'string' ? [first, ...rest] : rest).map(String);
    const output = await this.guest.run(command, { timeoutMs: 120_000 });
    return options.capture ? output : undefined;
  }

  storageRetentionImagePinInventory(): SullaRuntimeImagePinInventory {
    return this.pins.read();
  }
}
