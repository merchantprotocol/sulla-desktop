// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * The Sulla VM guest image ships Node and npm but not the provider CLIs, so a
 * fresh install needs to provision provider CLIs on demand. Claude and Codex
 * use pinned npm versions. Google Antigravity is installed from its official
 * signed manifest + SHA-512 (with a self-dispatching container wrapper on
 * Alpine/musl VMs where the glibc ELF binary cannot execute natively).
 * Concurrent calls share the install and retry on the next request after a failure.
 */
import * as childProcess from 'child_process';

import { ANTIGRAVITY_GUEST_BIN } from '@pkg/agent/languagemodels/antigravityCliConfig';
import { firstRunTrace } from '@pkg/utils/firstRunTraceSink';
import Logging from '@pkg/utils/logging';
import paths from '@pkg/utils/paths';

import { resolveSullaServiceImage } from './sullaServiceImages';
import { sullaRuntimeDirectory } from './sullaRuntime/artifacts';

const log = Logging.background;

const ANTIGRAVITY_MANIFEST_BASE_URL = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests';
const ANTIGRAVITY_DOWNLOAD_URL_PATTERN = '^https://storage\\.googleapis\\.com/antigravity-public/antigravity-cli/[A-Za-z0-9._/%+-]+$';
const ANTIGRAVITY_VERSION_PATTERN = '^\\d+\\.\\d+\\.\\d+(?:-[A-Za-z0-9.-]+)?$';
const ANTIGRAVITY_SHA512_PATTERN = '^[a-f0-9]{128}$';
const ANTIGRAVITY_CONTAINER_BIN_DIR = '/opt/sulla-provider-clis/antigravity';

export const GUEST_CLI_PACKAGES = {
  claude: '@anthropic-ai/claude-code@2.1.347',
  codex:  '@openai/codex@0.177.4',
} as const;

export type GuestCli = keyof typeof GUEST_CLI_PACKAGES | 'antigravity';

const inflight = new Map<GuestCli, Promise<void>>();

function shellQuote(value: string): string {
  return `'${ value.replace(/'/g, `'"'"'`) }'`;
}

function defaultAntigravityWorkerImage(): string {
  let appVersion = '0.0.0';
  try {
    const electron = require('electron') as { app?: { getVersion?: () => string } };
    if (typeof electron?.app?.getVersion === 'function') {
      appVersion = electron.app.getVersion();
    }
  } catch {
    // Headless unit tests and non-Electron callers fall back to '0.0.0'.
  }
  return resolveSullaServiceImage('sulla-agent', process.cwd(), appVersion, process.env.SULLA_AGENT_IMAGE).image;
}

/**
 * Builds the guest VM shell script that installs Google Antigravity CLI from
 * its official manifest and verifies SHA-512 before activation. On Alpine/musl
 * VMs where the glibc binary cannot run natively, installs the verified binary
 * at `agy.real` alongside a self-dispatching POSIX `sh` wrapper at `agy` that
 * runs `agy.real` directly inside glibc worker containers and via `docker run`
 * on the musl VM host.
 */
export function buildAntigravityGuestInstallScript(workerImage: string): string {
  const manifestParser = [
    'const fs=require("node:fs");',
    'const body=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));',
    `const versionRe=new RegExp(${ JSON.stringify(ANTIGRAVITY_VERSION_PATTERN) });`,
    `const urlRe=new RegExp(${ JSON.stringify(ANTIGRAVITY_DOWNLOAD_URL_PATTERN) });`,
    `const shaRe=new RegExp(${ JSON.stringify(ANTIGRAVITY_SHA512_PATTERN) },"i");`,
    'if(typeof body.version!=="string"||!versionRe.test(body.version))process.exit(11);',
    'if(typeof body.url!=="string"||!urlRe.test(body.url))process.exit(12);',
    'if(typeof body.sha512!=="string"||!shaRe.test(body.sha512))process.exit(13);',
    'process.stdout.write([body.version,body.url,body.sha512.toLowerCase()].join("\\n")+"\\n");',
  ].join('');
  return [
    'set -eu',
    'umask 022',
    `target="${ ANTIGRAVITY_GUEST_BIN }"`,
    'target_dir=$(dirname "$target")',
    'supports_streaming() {',
    '  help=$("$target" --help 2>&1) || return 1',
    '  printf "%s\\n" "$help" | grep -q -- --input-format && printf "%s\\n" "$help" | grep -q -- --output-format && "$target" acp --help 2>&1 | grep -q -- --login',
    '}',
    'if [ -x "$target" ] && supports_streaming; then exit 0; fi',
    'case "$(uname -m)" in',
    '  aarch64|arm64) platform=linux_arm64 ;;',
    '  x86_64|amd64) platform=linux_amd64 ;;',
    '  *) echo "Unsupported guest architecture: $(uname -m)" >&2; exit 72 ;;',
    'esac',
    'stage=$(mktemp -d)',
    'tmp_target=""',
    'tmp_real=""',
    'trap \'rm -rf -- "$stage" "$tmp_target" "$tmp_real"\' EXIT',
    'manifest="$stage/manifest.json"',
    `curl -fsSL --retry 2 --max-time 30 ${ shellQuote(`${ ANTIGRAVITY_MANIFEST_BASE_URL }/`) }"$platform.json" -o "$manifest"`,
    `parsed=$(node -e ${ shellQuote(manifestParser) } "$manifest")`,
    'version=$(printf "%s\\n" "$parsed" | sed -n "1p")',
    'download_url=$(printf "%s\\n" "$parsed" | sed -n "2p")',
    'expected_sha=$(printf "%s\\n" "$parsed" | sed -n "3p")',
    '[ -n "$version" ] && [ -n "$download_url" ] && [ -n "$expected_sha" ]',
    'case "$download_url" in',
    '  *.tar.gz|*.tar.gz\\?*|*.tar.gz\\#*) payload="$stage/agy.tar.gz"; is_targz=1 ;;',
    '  *) payload="$stage/agy"; is_targz=0 ;;',
    'esac',
    'curl -fsSL --retry 2 --max-time 120 -o "$payload" "$download_url"',
    'actual_sha=$(sha512sum "$payload" | awk \'{print $1}\')',
    '[ "$actual_sha" = "$expected_sha" ] || { echo "Antigravity CLI SHA-512 verification failed" >&2; exit 14; }',
    'if [ "$is_targz" = 1 ]; then',
    '  tar -xzf "$payload" -C "$stage" antigravity',
    '  test -f "$stage/antigravity" && test ! -L "$stage/antigravity"',
    '  mv "$stage/antigravity" "$stage/agy"',
    '  rm -f "$payload"',
    'fi',
    'chmod 0755 "$stage/agy"',
    'mkdir -p "$target_dir"',
    'tmp_target="$target_dir/.agy.new.$$"',
    'if "$stage/agy" --version >/dev/null 2>&1; then',
    '  cp "$stage/agy" "$tmp_target"',
    '  chmod 0755 "$tmp_target"',
    '  "$tmp_target" --version >/dev/null 2>&1',
    '  mv -f "$tmp_target" "$target"',
    '  tmp_target=""',
    '  rm -f "$target_dir/agy.real"',
    'else',
    `  image=${ shellQuote(workerImage) }`,
    '  if ! docker image inspect "$image" >/dev/null 2>&1; then',
    '    image=$(docker images --format \'{{.Repository}}:{{.Tag}}\' | grep -E \'^(ghcr\\.io/merchantprotocol/)?sulla-agent:\' | head -n 1 || true)',
    '  fi',
    '  [ -n "$image" ] || { echo "No local sulla-agent image available to run glibc Antigravity CLI" >&2; exit 73; }',
    '  tmp_real="$target_dir/.agy.real.new.$$"',
    '  cp "$stage/agy" "$tmp_real"',
    '  chmod 0755 "$tmp_real"',
    '  mv -f "$tmp_real" "$target_dir/agy.real"',
    '  tmp_real=""',
    '  quoted_image=$(printf "%s" "$image" | sed "s/\'/\'\\\\\'\'/g")',
    '  {',
    '    printf \'#!/bin/sh\\nset -eu\\n\'',
    '    printf "IMAGE=\'%s\'\\n" "$quoted_image"',
    '    cat <<\'SULLA_AGY_WRAPPER\'',
    'DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)',
    'if [ -e /lib/ld-linux-aarch64.so.1 ] || [ -e /lib64/ld-linux-x86-64.so.2 ] || [ -e /lib/aarch64-linux-gnu/libc.so.6 ] || [ -e /lib/x86_64-linux-gnu/libc.so.6 ]; then',
    '  exec "$DIR/agy.real" "$@"',
    'fi',
    'if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then',
    '  IMAGE=$(docker images --format \'{{.Repository}}:{{.Tag}}\' | grep -E \'^(ghcr\\.io/merchantprotocol/)?sulla-agent:\' | head -n 1 || true)',
    'fi',
    'case "${1:-}" in',
    '  --version|-v|-V|--help|-h)',
    '    exec docker run --rm --pull=never --network=none --read-only \\',
    '      --tmpfs /tmp:rw,noexec,nosuid,size=16m \\',
    '      --user 0:0 --env HOME=/tmp \\',
    '      --label com.sulla.workload=antigravity-vm-helper \\',
    `      --volume "$DIR:${ ANTIGRAVITY_CONTAINER_BIN_DIR }:ro" \\`,
    `      --entrypoint ${ ANTIGRAVITY_CONTAINER_BIN_DIR }/agy.real \\`,
    '      "$IMAGE" "$@"',
    '    ;;',
    'esac',
    'mkdir -p "$HOME/.gemini" "$HOME/.config" "$HOME/.cache"',
    'tty_flag=""',
    'if [ -t 0 ] && [ -t 1 ]; then tty_flag="-t"; fi',
    'exec docker run --rm --pull=never -i $tty_flag \\',
    '  --user 0:0 --env HOME=/root \\',
    '  --label com.sulla.workload=antigravity-vm-helper \\',
    `  --volume "$DIR:${ ANTIGRAVITY_CONTAINER_BIN_DIR }:ro" \\`,
    '  --volume "$HOME/.gemini:/root/.gemini" \\',
    '  --volume "$HOME/.config:/root/.config" \\',
    '  --volume "$HOME/.cache:/root/.cache" \\',
    `  --entrypoint ${ ANTIGRAVITY_CONTAINER_BIN_DIR }/agy.real \\`,
    '  "$IMAGE" "$@"',
    'SULLA_AGY_WRAPPER',
    '  } > "$tmp_target"',
    '  chmod 0755 "$tmp_target"',
    '  "$tmp_target" --version >/dev/null 2>&1',
    '  mv -f "$tmp_target" "$target"',
    '  tmp_target=""',
    'fi',
    'supports_streaming',
  ].join('\n');
}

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
    : buildAntigravityGuestInstallScript(defaultAntigravityWorkerImage());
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
