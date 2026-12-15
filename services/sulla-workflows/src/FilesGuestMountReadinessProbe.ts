// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { DockerRuntimeDriver } from '../../../packages/runtime-protocol/src/containerRuntime.js';
import type { ScheduledDispatchReadinessProbe } from '../../../packages/workflow-engine/src/ScheduledDispatchReadiness.js';

/** The dedicated adapter's healthcheck verifies its live mount and fresh status.
 * The manager's earlier rslave bind may still show an unmounted placeholder.
 */
export class FilesGuestMountReadinessProbe implements ScheduledDispatchReadinessProbe {
  private pending?: Promise<boolean>;

  constructor(private readonly docker: Pick<DockerRuntimeDriver, 'inspect'> = new DockerRuntimeDriver()) {}

  async isReady(): Promise<boolean> {
    if (this.pending) return this.pending;

    const pending = this.docker.inspect('sulla_files_fuse')
      .then(result => result?.State?.Running === true && result.State.Health?.Status === 'healthy')
      .catch(() => false);
    this.pending = pending;
    try {
      return await pending;
    } finally {
      if (this.pending === pending) this.pending = undefined;
    }
  }
}
