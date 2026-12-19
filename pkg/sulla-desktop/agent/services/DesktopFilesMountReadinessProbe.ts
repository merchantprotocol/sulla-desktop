// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ScheduledDispatchReadinessProbe } from '../../../../packages/workflow-engine/src/ScheduledDispatchReadiness.js';

/** Reads the real Files mount state for Desktop's in-process schedule fallback. */
export class DesktopFilesMountReadinessProbe implements ScheduledDispatchReadinessProbe {
  async isReady(): Promise<boolean> {
    const { getSullaFilesMountManager } = await import('@pkg/main/sullaFilesMountManager');
    const { sullaFilesNativeSourceRolloutRequested } = await import('@pkg/utils/sullaFilesNativeSource');
    const mountManager = getSullaFilesMountManager();

    return !sullaFilesNativeSourceRolloutRequested() || (mountManager.guestMountAvailable() && mountManager.status().ready);
  }
}
