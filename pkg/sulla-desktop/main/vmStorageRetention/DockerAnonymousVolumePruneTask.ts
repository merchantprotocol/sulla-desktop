// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { GuestScriptRunner } from './GuestShellScripts';
import type { VmStorageMaintenanceSettings } from './VmStorageMaintenanceSettings';
import { VmRetentionReceipts, type VmRetentionReceipt, type VmRetentionTask, type VmRetentionTaskContext, type VmRetentionTaskSchedule } from './VmStorageRetentionTypes';

/**
 * Removes dangling ANONYMOUS volumes only. Named volumes (compose project
 * volumes such as sulla_sulla_node_runtime_cache) are never touched, even when
 * dangling. A volume qualifies only when it is dangling, its name is a 64-hex
 * id, and Docker labelled it com.docker.volume.anonymous. `docker volume rm`
 * without --force refuses a volume a container (any state) references.
 */
export class DockerAnonymousVolumePruneTask implements VmRetentionTask {
  readonly name = 'docker-anonymous-volumes';
  readonly weight = 'heavy';

  constructor(private readonly scripts: GuestScriptRunner) {}

  schedule(settings: VmStorageMaintenanceSettings): VmRetentionTaskSchedule {
    return { enabled: settings.dockerTaskEnabled('danglingVolumes'), intervalMs: settings.dockerPruneIntervalMs };
  }

  async run(context: VmRetentionTaskContext): Promise<VmRetentionReceipt> {
    const script = [
      'set -u',
      'dry="$1"',
      'names=$(timeout 60 docker volume ls --quiet --filter dangling=true) || { echo "docker-unavailable"; exit 0; }',
      'for name in $names; do',
      '  case "$name" in *[!a-f0-9]*) echo "vol named $name"; continue;; esac',
      '  [ "${#name}" -eq 64 ] || { echo "vol named $name"; continue; }',
      '  info=$(timeout 30 docker volume inspect --format \'{{.Driver}}{{println}}{{.Mountpoint}}{{println}}{{json .Labels}}\' "$name" 2>/dev/null) || { echo "vol inspect-failed $name"; continue; }',
      '  driver=$(printf "%s\\n" "$info" | sed -n 1p); mp=$(printf "%s\\n" "$info" | sed -n 2p); labels=$(printf "%s\\n" "$info" | sed -n 3p)',
      '  [ "$driver" = local ] || { echo "vol non-local-driver $name"; continue; }',
      '  case "$labels" in *\'"com.docker.volume.anonymous":\'*) ;; *) echo "vol not-anonymous $name"; continue;; esac',
      '  case "$mp" in /var/lib/docker/volumes/"$name"/_data) ;; *) echo "vol unexpected-mountpoint $name"; continue;; esac',
      '  bytes=$(timeout 120 du -sbx -- "$mp" 2>/dev/null | awk \'{print $1}\'); case "$bytes" in ""|*[!0-9]*) bytes=0;; esac',
      '  if [ "$dry" = 1 ]; then echo "vol ok $name $bytes"; continue; fi',
      '  if timeout 60 docker volume rm "$name" >/dev/null 2>&1; then echo "vol ok $name $bytes"; else echo "vol in-use $name"; fi',
      'done',
    ].join('\n');
    const output = await this.scripts.run('sulla-vm-anon-volumes', script, [context.dryRun ? '1' : '0'], 15 * 60_000);
    if (/^docker-unavailable$/m.test(output)) return VmRetentionReceipts.blocked('docker-unavailable');
    let bytes = 0;
    let removed = 0;
    const skipped: Record<string, number> = {};
    for (const line of output.split('\n')) {
      const ok = /^vol ok [a-f0-9]{64} (\d+)$/.exec(line.trim());
      if (ok) { bytes += Number(ok[1]); removed++; continue }
      const skip = /^vol (\S+) \S+$/.exec(line.trim());
      if (skip) skipped[skip[1]] = (skipped[skip[1]] ?? 0) + 1;
    }
    return VmRetentionReceipts.completed(bytes, [
      `anonymous-volumes-removed:${ removed }`,
      ...Object.entries(skipped).map(([reason, count]) => `volumes-kept-${ reason }:${ count }`),
    ], context.dryRun);
  }
}
