// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { GuestScriptRunner } from './GuestShellScripts';
import type { VmStorageMaintenanceSettings } from './VmStorageMaintenanceSettings';
import { VmRetentionReceipts, type VmRetentionReceipt, type VmRetentionTask, type VmRetentionTaskContext, type VmRetentionTaskSchedule } from './VmStorageRetentionTypes';

export const GUEST_AGENT_LOG_PATH = '/var/lib/sulla-runtime/logs/sulla-agent.log';
const HOUR_MS = 60 * 60 * 1_000;

/**
 * Caps the guest PID-1 agent log (copytruncate). When the log is over the cap
 * the newest `cap` bytes are copied aside, the live file is truncated in place
 * (the writer keeps its descriptor), and the copy is gzip'd into the single
 * `.1.gz` previous copy. Needs `cap` bytes of free space for the copy.
 */
export class GuestLogRotationTask implements VmRetentionTask {
  readonly name = 'guest-log-rotation';
  readonly weight = 'light';

  constructor(private readonly scripts: GuestScriptRunner, private readonly logPath = GUEST_AGENT_LOG_PATH) {}

  schedule(settings: VmStorageMaintenanceSettings): VmRetentionTaskSchedule {
    return { enabled: settings.enabled, intervalMs: HOUR_MS };
  }

  async run(context: VmRetentionTaskContext): Promise<VmRetentionReceipt> {
    const cap = context.settings.logsMaxBytes;
    const script = [
      'set -eu',
      'log="$1"; cap="$2"; dry="$3"',
      'case "$log" in /var/lib/sulla-runtime/logs/*.log) ;; *) echo "result skip bad-path 0 0"; exit 0;; esac',
      'if [ -L "$log" ] || [ ! -f "$log" ]; then echo "result skip missing 0 0"; exit 0; fi',
      'dir=$(dirname -- "$log"); [ "$(realpath -e -- "$dir")" = "$dir" ] || { echo "result skip dir-not-canonical 0 0"; exit 0; }',
      'size=$(stat -c %s -- "$log")',
      'prev="$log.1.gz"; old=0',
      'if [ -L "$prev" ]; then echo "result skip previous-is-symlink 0 $size"; exit 0; fi',
      'if [ -f "$prev" ]; then old=$(stat -c %s -- "$prev"); fi',
      'if [ "$size" -le "$cap" ]; then echo "result ok under-cap 0 $size"; exit 0; fi',
      'if [ "$dry" = 1 ]; then echo "result dry would-rotate $((size - cap)) $size"; exit 0; fi',
      'avail=$(df -B1 --output=avail -- "$dir" | tail -n 1 | tr -d " ")',
      'case "$avail" in ""|*[!0-9]*) avail=0;; esac',
      'if [ "$avail" -le "$((cap + 64 * 1024 * 1024))" ]; then echo "result skip low-space 0 $size"; exit 0; fi',
      'raw=$(mktemp "$dir/.sulla-agent-rotate.XXXXXX")',
      'trap \'rm -f -- "$raw" "$raw.gz"\' EXIT',
      // Copy only the newest cap bytes, then truncate the live file in place.
      'timeout 300 tail -c "$cap" -- "$log" > "$raw"',
      ': > "$log"',
      'timeout 600 gzip -1 -n -f -- "$raw"',
      'mv -f -- "$raw.gz" "$prev"',
      'trap - EXIT; rm -f -- "$raw"',
      'new=$(stat -c %s -- "$prev"); after=$(stat -c %s -- "$log")',
      'echo "result ok rotated $((size + old - new - after)) $size"',
    ].join('\n');
    const output = await this.scripts.run('sulla-vm-log-rotate', script, [this.logPath, String(cap), context.dryRun ? '1' : '0'], 20 * 60_000);
    const match = /^result (ok|dry|skip) (\S+) (-?\d+) (\d+)$/m.exec(output.trim());
    if (!match) return VmRetentionReceipts.blocked('log-rotation-unparsed');
    if (match[1] === 'skip') return VmRetentionReceipts.skipped(`log-${ match[2] }`);
    const freed = Math.max(0, Number(match[3]) || 0);
    const size = Number(match[4]) || 0;
    return VmRetentionReceipts.completed(freed, [`log-${ match[2] }`, `log-size-before:${ size }`, `log-cap:${ cap }`], context.dryRun);
  }
}
