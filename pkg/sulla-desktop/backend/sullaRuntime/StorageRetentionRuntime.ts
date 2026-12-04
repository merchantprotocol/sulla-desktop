// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { VMExecutor } from '../backend';

export interface SullaRuntimeImagePinInventory {
  complete: boolean;
  references: string[];
  managedRepositories: string[];
  imageIds: string[];
  blockers?: string[];
}

/** Runtime capability consumed by storage-retention owners; it has no lifecycle side effects. */
export interface StorageRetentionRuntime extends Pick<VMExecutor, 'execCommand'> {
  storageRetentionImagePinInventory(): SullaRuntimeImagePinInventory;
}
