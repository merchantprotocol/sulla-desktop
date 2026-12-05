// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * The Sulla VM guest image ships Node and npm but not the provider CLIs, so a
 * fresh install has no `claude` or `codex`. Install the pinned versions on
 * demand (global npm installs land on the persistent data disk, so this runs
 * once per install). Each CLI installs at most once at a time; a failed
 * install is retried on the next call.
 */
import * as childProcess from 'child_process';

import Logging from '@pkg/utils/logging';
import { firstRunTrace } from '@pkg/utils/firstRunTraceSink';
import paths from '@pkg/utils/paths';
import { sullaRuntimeDirectory } from './sullaRuntime/artifacts';

const log = Logging.background;

export const GUEST_CLI_PACKAGES = {
  claude: '@anthropic-ai/claude-code@2.1.329',
  codex:  '@openai/codex@0.174.0',
} as const;

export type GuestCli = keyof typeof GUEST_CLI_PACKAGES;

const inflight = new Map<GuestCli, Promise<void>>();

function install(cli: GuestCli): Promise<void> {
  const packageSpec = GUEST_CLI_PACKAGES[cli];
  const pinnedVersion = packageSpec.slice(packageSpec.lastIndexOf('@') + 1);
  // Repair only the stale npm-managed Codex; leave any other PATH selection alone.
  const script = cli === 'codex'
    ? `selected="$(command -v codex 2>/dev/null || true)"
if [ -n "$selected" ]; then
  global_prefix="$(sudo npm prefix -g 2>/dev/null || true)"
  if [ -n "$global_prefix" ] && [ "$selected" = "$global_prefix/bin/codex" ]; then
    version_output="$(codex --version 2>/dev/null || true)"
    installed_version="$(printf '%s\\n' "$version_output" | grep -Eo '[0-9]+\\.[0-9]+\\.[0-9]+(-[A-Za-z0-9.-]+)?' | head -n 1)"
    if [ "$installed_version" = "${ pinnedVersion }" ]; then exit 0; fi
  else
    exit 0
  fi
fi
nice -n 10 sudo npm install --global --no-fund --no-audit ${ packageSpec } && command -v codex`
    : `command -v ${ cli } >/dev/null 2>&1 && exit 0; nice -n 10 sudo npm install --global --no-fund --no-audit ${ packageSpec } && command -v ${ cli }`;
  firstRunTrace(cli === 'codex' ? 'codex' : 'claude', 'CLI version check/install started', { pinnedVersion });

  return new Promise<void>((resolve, reject) => {
    const proc = childProcess.spawn(paths.sullaRuntime, ['exec', '--', 'sh', '-lc', script], { env: { ...process.env, SULLA_RUNTIME_DIR: sullaRuntimeDirectory() } });
    let output = '';
    const timer = setTimeout(() => { try { proc.kill() } catch { /* dead */ } reject(new Error(`installing ${ cli } timed out after 5 minutes`)) }, 5 * 60 * 1000);
    proc.stdout.on('data', (d) => { output += d.toString() });
    proc.stderr.on('data', (d) => { output += d.toString() });
    proc.on('close', (code) => {
      clearTimeout(timer);
      firstRunTrace(cli === 'codex' ? 'codex' : 'claude', 'CLI version check/install completed', { success: code === 0, exitCode: code, outputTail: output.trim().split('\n').slice(-3).join(' ') });
      if (code === 0) resolve();
      else reject(new Error(`npm exited ${ code }: ${ output.trim().split('\n').slice(-3).join(' ') }`));
    });
    proc.on('error', (err) => { clearTimeout(timer); reject(err) });
  });
}

/** Make sure a provider CLI exists in the VM, installing the pinned version if needed. */
export function ensureGuestCli(cli: GuestCli): Promise<void> {
  let run = inflight.get(cli);
  if (!run) {
    run = install(cli).finally(() => inflight.delete(cli));
    inflight.set(cli, run);
  }
  return run;
}

/** Install every provider CLI in the background once the VM is up. */
export function prepareGuestClis(): void {
  void (async() => {
    for (const cli of Object.keys(GUEST_CLI_PACKAGES) as GuestCli[]) {
      await ensureGuestCli(cli).then(
      () => log.log(`[guestClis] ${ cli } is ready in the VM`),
      err => log.warn(`[guestClis] ${ cli } is not installed yet: ${ err instanceof Error ? err.message : String(err) }`),
      );
    }
  })();
}
