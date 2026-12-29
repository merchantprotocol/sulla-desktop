// SPDX-License-Identifier: GPL-2.0-or-later
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() }, BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('@pkg/agent/services/IntegrationService', () => ({ getIntegrationService: () => ({ getFormValues: async () => [] }) }));
vi.mock('@pkg/agent/database/models/SullaSettingsModel', () => ({ SullaSettingsModel: { get: vi.fn(), set: vi.fn() } }));
vi.mock('@pkg/backend/threatProxyEgress', () => ({
  egressPolicyCommand: vi.fn(), installStagedFileCommand: vi.fn(), THREAT_PROXY_BLOCKLIST_PATH: '/blocklist', THREAT_PROXY_PUBLIC_DIR: '/public',
  THREAT_PROXY_CONFIG_PATH: '/config', THREAT_PROXY_CONTAINER: 'sulla_threat_proxy', THREAT_PROXY_TRAFFIC_LOG_PATH: '/traffic.jsonl',
}));
vi.mock('@pkg/utils/logging', () => ({ default: { 'threat-proxy': { log: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } } }));
vi.mock('@pkg/utils/paths', () => ({ default: { altAppHome: '/tmp/sulla' } }));
vi.mock('@pkg/main/cloud/cloudEndpoints', () => ({ CLOUD_API_BASE: 'https://staging-workers.example.test' }));

import { WATCHER_PROBE_SCRIPT } from '@pkg/main/threat-proxy/index';

const dir = mkdtempSync(path.join(tmpdir(), 'probe-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/**
 * A fake `docker` that behaves like the real CLI for the one thing that matters here:
 * repeated `--filter label=` flags are ANDed, and `--format` prints the label value(s).
 * `docker inspect` prints nothing (proxy container absent), so the probe ends after counting agents.
 */
function runProbe(containers: Array<{ workload?: string; ca?: string }>): string {
  const rows = containers.map(c => `${ c.workload ?? '' }|${ c.ca ?? '' }`).join('\n');
  writeFileSync(path.join(dir, 'rows'), rows);
  writeFileSync(path.join(dir, 'docker'), `#!/bin/sh
if [ "$1" = inspect ]; then exit 1; fi
fmt=""; want=""
while [ $# -gt 0 ]; do
  case "$1" in
    --format) fmt="$2"; shift ;;
    --filter) case "$2" in label=com.sulla.workload=*) want="\${2#label=com.sulla.workload=}" ;; esac; shift ;;
  esac
  shift
done
while IFS='|' read -r w ca; do
  [ -n "$w" ] || continue
  [ -z "$want" ] || [ "$w" = "$want" ] || continue
  case "$fmt" in *'|'*) echo "$w|$ca" ;; *) echo "$w" ;; esac
done < "${ dir }/rows"
`);
  chmodSync(path.join(dir, 'docker'), 0o755);
  return execFileSync('sh', ['-c', WATCHER_PROBE_SCRIPT, 'probe', 'sulla_threat_proxy'], { env: { ...process.env, PATH: `${ dir }:${ process.env.PATH }` } }).toString().trim();
}

describe('threat-proxy probe counts agent workloads', () => {
  // Story: Egress protection stays on while only shared-workspace containers are running (they are agent containers too)
  // Asked: 2026-12-24 · Source: Coding Manager brief, shared-workspaces S2-b
  // Catches: the probe counting only workload=agent, so a shared workspace looks like "no agents" and egress goes to direct/idle
  it('counts sandboxed agent and shared-workspace containers, not other workloads', () => {
    const out = runProbe([{ workload: 'agent' }, { workload: 'shared-workspace' }, { workload: 'shared-workspace' }, { workload: 'memory-writer' }]);
    expect(out.split('|').pop()).toBe('3');
  });

  // Story: Zero agent containers still reports zero (standby)
  // Asked: 2026-12-24 · Source: Coding Manager brief, shared-workspaces S2-b
  // Catches: the count misreading an empty list
  it('reports 0 when only unrelated workloads run', () => {
    expect(runProbe([{ workload: 'memory-writer' }]).split('|').pop()).toBe('0');
  });
});
