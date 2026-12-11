// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { GuestScriptRunner } from './GuestShellScripts';
import { GUEST_DELETION_GUARD_SHELL } from './GuestShellScripts';
import type { VmStorageMaintenanceSettings } from './VmStorageMaintenanceSettings';
import { VmRetentionReceipts, type VmRetentionReceipt, type VmRetentionTask, type VmRetentionTaskContext, type VmRetentionTaskSchedule } from './VmStorageRetentionTypes';

const HOUR_MS = 60 * 60 * 1_000;

/**
 * Removes root's npm cache in the VM. guestClis and the provider CLI installer
 * now use a throwaway --cache, so anything under /root/.npm/_cacache and
 * /root/.npm/_logs is a pure cache. /root/.npm itself goes when it ends up empty.
 */
export class GuestNpmCacheTask implements VmRetentionTask {
  readonly name = 'guest-npm-cache';
  readonly weight = 'light';

  constructor(private readonly scripts: GuestScriptRunner, private readonly root = '/root/.npm') {}

  schedule(settings: VmStorageMaintenanceSettings): VmRetentionTaskSchedule {
    return { enabled: settings.enabled, intervalMs: HOUR_MS };
  }

  async run(context: VmRetentionTaskContext): Promise<VmRetentionReceipt> {
    const script = [
      'set -u',
      GUEST_DELETION_GUARD_SHELL,
      'root="$1"; dry="$2"',
      '[ "$root" = /root/.npm ] || exit 0',
      'sulla_real_root "$root"',
      'if pgrep -f "[n]pm-cli[.]js|/bin/[n]pm |[n]px " >/dev/null 2>&1; then echo "busy"; exit 0; fi',
      'for name in _cacache _logs _npx; do sulla_safe_delete "$root" "$root/$name" "$dry"; done',
      'if [ "$dry" != 1 ] && [ -d "$root" ] && [ ! -L "$root" ]; then rmdir -- "$root" 2>/dev/null && echo "removed-root" || true; fi',
    ].join('\n');
    const output = await this.scripts.run('sulla-vm-npm-cache', script, [this.root, context.dryRun ? '1' : '0'], 15 * 60_000);
    if (/^busy$/m.test(output)) return VmRetentionReceipts.skipped('npm-process-running');
    let bytes = 0;
    const notes: string[] = [];
    for (const line of output.split('\n')) {
      const ok = /^ok (\d+) \/root\/\.npm\/(\S+)$/.exec(line.trim());
      if (ok) { bytes += Number(ok[1]); notes.push(`npm-removed:${ ok[2] }`); continue }
      const skip = /^skip (\S+) \/root\/\.npm\/(\S+)$/.exec(line.trim());
      if (skip && skip[1] !== 'missing') notes.push(`npm-skipped-${ skip[1] }:${ skip[2] }`);
    }
    if (/^removed-root$/m.test(output)) notes.push('npm-root-removed');
    return VmRetentionReceipts.completed(bytes, notes, context.dryRun);
  }
}
