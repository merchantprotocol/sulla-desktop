// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { SHARED_WORKSPACES_ROOT } from '../../pkg/sulla-desktop/agent/services/workspaces/SharedWorkspaceLayout';

import type { CleanupLedger } from './CleanupLedger';
import type { DiskFloorGuard } from './DiskFloorGuard';
import type { LocalGuestCommands } from './LocalGuestCommands';
import type { WorkspaceHarnessServices } from './WorkspaceHarnessServices';

export interface WarmOutcome { wasWarm: boolean; created: boolean; detail: string }

/**
 * `--warm`: brings the repo's shared workspace up through the real
 * SharedWorkspaceRegistry.ensure (slow path: container, clone from the VM
 * mirror, one install), untimed, so W2/W3 can measure a warm join. When the
 * harness created the container, it registers removing it and its guest
 * directory (bounded to the shared-workspaces root) unless --keep-warmed.
 */
export class WorkspaceWarmer {
  constructor(
    private readonly factory: WorkspaceHarnessServices,
    private readonly guest: LocalGuestCommands,
    private readonly guard: DiskFloorGuard,
    private readonly ledger: CleanupLedger,
    private readonly log: (line: string) => void,
  ) {}

  async ensure(allowWarm: boolean, keep: boolean): Promise<WarmOutcome> {
    const before = await this.factory.isWarm();
    if (before.warm || !allowWarm) return { wasWarm: before.warm, created: false, detail: before.detail };
    const layout = this.factory.layout;
    const existed = (await this.guest.run(['docker', 'inspect', '-f', '{{.Id}}', layout.containerName]).catch(() => '')).trim() !== '';
    const rootExisted = (await this.guest.run(['sh', '-c', '[ -e "$1" ] && echo yes || echo no', 'sulla-acceptance-root', layout.root])).trim() === 'yes';
    await this.guard.assertRoom('warm the shared workspace (clone + install)');
    if (!existed && !rootExisted && !keep) {
      this.ledger.add(`remove harness-warmed workspace ${ layout.containerName }`, () => this.remove());
    }
    this.log(`[acceptance] warming ${ layout.repo } (untimed; first clone + install can take minutes)`);
    await this.factory.create().registry.ensure(this.factory.repo);
    const after = await this.factory.isWarm();
    return { wasWarm: false, created: !existed, detail: after.detail };
  }

  private async remove(): Promise<void> {
    const layout = this.factory.layout;
    await this.guest.run(['docker', 'rm', '-f', layout.containerName]).catch(() => undefined);
    await this.guest.run(['sh', '-c', 'case "$1" in "$2"/?*) rm -rf -- "$1" ;; *) echo "refusing to remove $1" >&2; exit 64 ;; esac',
      'sulla-acceptance-unwarm', layout.root, SHARED_WORKSPACES_ROOT], undefined, 10 * 60_000);
  }
}
