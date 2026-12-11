// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * The Sulla VM guest image ships Node and npm but not the provider CLIs, so a
 * fresh install needs to provision provider CLIs on demand. Claude and Codex
 * use pinned npm versions. Google supplies Antigravity's installer. Concurrent
 * calls share the install and retry on the next request after a failure.
 */
import * as childProcess from 'child_process';

import { ANTIGRAVITY_GUEST_BIN } from '@pkg/agent/languagemodels/antigravityCliConfig';
import { firstRunTrace } from '@pkg/utils/firstRunTraceSink';
import Logging from '@pkg/utils/logging';
import paths from '@pkg/utils/paths';

import { sullaRuntimeDirectory } from './sullaRuntime/artifacts';

const log = Logging.background;

export const GUEST_CLI_PACKAGES = {
  claude: '@anthropic-ai/claude-code@2.1.329',
  codex:  '@openai/codex@0.170.0',
} as const;

export type GuestCli = keyof typeof GUEST_CLI_PACKAGES | 'antigravity';

const inflight = new Map<GuestCli, Promise<void>>();

function install(cli: GuestCli): Promise<void> {
  const packageSpec = cli === 'antigravity' ? undefined : GUEST_CLI_PACKAGES[cli];
  // A throwaway --cache keeps the global install from growing root's ~/.npm in the VM; it is removed either way.
  const script = packageSpec
    ? [
      `command -v ${ cli } >/dev/null 2>&1 && exit 0`,
      'npm_cache=$(sudo mktemp -d /mnt/data/sulla/.guest-cli-npm-cache.XXXXXX) || exit 1',
      'trap \'sudo rm -rf -- "$npm_cache"\' EXIT',
      `nice -n 10 sudo npm install --global --cache "$npm_cache" --no-fund --no-audit ${ packageSpec } && command -v ${ cli }`,
    ].join('; ')
    : [
      'set -eu',
      `target="${ ANTIGRAVITY_GUEST_BIN }"`,
      'supports_streaming() {',
      '  help=$("$target" --help 2>&1) || return 1',
      '  printf "%s\\n" "$help" | grep -q -- --input-format && printf "%s\\n" "$help" | grep -q -- --output-format && "$target" acp --help 2>&1 | grep -q -- --login',
      '}',
      'if [ -x "$target" ]; then',
      '  if supports_streaming; then exit 0; fi',
      '  "$target" update',
      'else',
      '  rm -f "$target"',
      '  installer=$(mktemp)',
      '  trap \'rm -f "$installer"\' EXIT',
      '  curl -fsSL --retry 2 --max-time 60 https://antigravity.google/cli/install.sh -o "$installer"',
      '  bash "$installer" --dir "$(dirname "$target")"',
      'fi',
      'supports_streaming',
    ].join('\n');
  const traceProvider = cli === 'codex' || cli === 'antigravity' ? cli : 'claude';
  const pinnedVersion = packageSpec?.slice(packageSpec.lastIndexOf('@') + 1);
  firstRunTrace(traceProvider, 'CLI version check/install started', { pinnedVersion });

  return new Promise<void>((resolve, reject) => {
    const proc = childProcess.spawn(paths.sullaRuntime, ['exec', '--', 'sh', '-lc', script], { env: { ...process.env, SULLA_RUNTIME_DIR: sullaRuntimeDirectory() } });
    let output = '';
    const timer = setTimeout(() => { try { proc.kill() } catch { /* dead */ } reject(new Error(`installing ${ cli } timed out after 5 minutes`)) }, 5 * 60 * 1000);
    proc.stdout.on('data', (d) => { output += d.toString() });
    proc.stderr.on('data', (d) => { output += d.toString() });
    proc.on('close', (code) => {
      clearTimeout(timer);
      firstRunTrace(traceProvider, 'CLI version check/install completed', { success: code === 0, exitCode: code, outputTail: output.trim().split('\n').slice(-3).join(' ') });
      if (code === 0) resolve();
      else reject(new Error(`Installing ${ cli } exited ${ code }: ${ output.trim().split('\n').slice(-3).join(' ') }`));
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

/** Warm the pinned npm provider CLIs once the VM is up. */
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
