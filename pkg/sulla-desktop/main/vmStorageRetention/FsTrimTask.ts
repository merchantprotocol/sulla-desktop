// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { GuestScriptRunner } from './GuestShellScripts';
import type { VmStorageMaintenanceSettings } from './VmStorageMaintenanceSettings';
import { VmRetentionReceipts, type VmRetentionReceipt, type VmRetentionTask, type VmRetentionTaskContext, type VmRetentionTaskSchedule } from './VmStorageRetentionTypes';

/** A pass that freed at least this much trims right away, whatever the interval. */
export const FSTRIM_AFTER_FREED_BYTES = 1024 * 1024 * 1024;

/**
 * Hands freed blocks back to the Mac so data.img shrinks: /mnt/data has no
 * `discard` mount option and the VM has no fstrim timer. Writable ext4/xfs
 * mounts are discovered read-only from /proc/mounts and trimmed once per
 * backing device (/mnt/data first). Mount options are never changed. Runs as
 * the last task of a pass.
 */
export class FsTrimTask implements VmRetentionTask {
  readonly name = 'fstrim';
  readonly weight = 'heavy';

  constructor(private readonly scripts: GuestScriptRunner) {}

  schedule(settings: VmStorageMaintenanceSettings): VmRetentionTaskSchedule {
    return {
      enabled: settings.enabled && settings.values.vmTrimEnabled,
      intervalMs: settings.vmTrimIntervalMs,
      runWhenPassFreedBytes: FSTRIM_AFTER_FREED_BYTES,
    };
  }

  async run(context: VmRetentionTaskContext): Promise<VmRetentionReceipt> {
    const script = [
      'set -u',
      'dry="$1"',
      // One mount point per device; /mnt/data wins for its device.
      'targets=$(awk \'($3 == "ext4" || $3 == "xfs") && ("," $4 ",") ~ /,rw,/ { if ($2 == "/mnt/data" || !($1 in seen)) seen[$1] = $2 } END { for (d in seen) print seen[d] }\' /proc/mounts)',
      'if [ -z "$targets" ]; then echo "trim none"; exit 0; fi',
      'for target in $targets; do',
      '  case "$target" in /*) ;; *) continue;; esac',
      '  if [ "$dry" = 1 ]; then echo "trim target $target"; continue; fi',
      '  out=$(timeout 900 fstrim -v "$target" 2>&1); status=$?',
      // busybox: "<mp>: N bytes trimmed"; util-linux: "<mp>: 21 GiB (N bytes) trimmed".
      '  bytes=$(printf "%s" "$out" | sed -n \'s/.*[(: ]\\([0-9][0-9]*\\) bytes.*/\\1/p\' | tail -n 1)',
      '  case "$bytes" in ""|*[!0-9]*) bytes=0;; esac',
      '  if [ "$status" -eq 0 ]; then echo "trim ok $bytes $target"; else echo "trim fail $status $target"; fi',
      'done',
    ].join('\n');
    const output = await this.scripts.run('sulla-vm-fstrim', script, [context.dryRun ? '1' : '0'], 20 * 60_000);
    let trimmed = 0;
    const notes: string[] = [];
    let failures = 0;
    for (const line of output.split('\n')) {
      const ok = /^trim ok (\d+) (\/\S*)$/.exec(line.trim());
      if (ok) { trimmed += Number(ok[1]); notes.push(`trimmed:${ ok[2] }:${ ok[1] }`); continue }
      const fail = /^trim fail (\d+) (\/\S*)$/.exec(line.trim());
      if (fail) { failures++; notes.push(`trim-failed:${ fail[2] }:exit-${ fail[1] }`); continue }
      const target = /^trim target (\/\S*)$/.exec(line.trim());
      if (target) notes.push(`would-trim:${ target[1] }`);
    }
    if (/^trim none$/m.test(output)) return VmRetentionReceipts.skipped('fstrim-no-writable-ext4-or-xfs');
    if (failures && !trimmed) return VmRetentionReceipts.blocked('fstrim-failed', 0, notes);
    // Trimmed bytes are space handed back to the Mac, not bytes deleted in the VM;
    // they are logged in the notes and kept out of bytesFreed so the 1 GB trigger stays honest.
    notes.unshift(`trimmed-bytes:${ trimmed }`);
    return VmRetentionReceipts.completed(0, notes, context.dryRun);
  }
}
