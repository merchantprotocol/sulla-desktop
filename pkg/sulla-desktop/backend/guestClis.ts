// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * The Sulla VM guest image ships Node and npm but not every provider CLI on
 * every image generation. Claude and Codex use pinned npm versions. Google
 * supplies Antigravity's installer. Startup may upgrade existing installs;
 * normal Claude/Codex ensure calls only install a missing CLI and leave a
 * present command alone while startup upgrades it. For Antigravity, an
 * on-demand update is limited to a CLI missing required streaming flags; a
 * compatible old version waits for startup warm-up.
 */
import * as childProcess from 'child_process';

import { ModelCliStartAdmission } from '@pkg/agent/languagemodels/ModelCliStartAdmission';
import { ANTIGRAVITY_GUEST_BIN, ANTIGRAVITY_MIN_VERSION } from '@pkg/agent/languagemodels/antigravityCliConfig';
import { CLI_PATH } from '@pkg/agent/tools/models/shared';
import { PROVIDER_CLI_PINS } from '@pkg/shared/providerCliSelection';
import { firstRunTrace } from '@pkg/utils/firstRunTraceSink';
import Logging from '@pkg/utils/logging';
import paths from '@pkg/utils/paths';

import { sullaRuntimeDirectory } from './sullaRuntime/artifacts';

const log = Logging.background;

export const GUEST_CLI_PACKAGES = {
  claude: `@anthropic-ai/claude-code@${ PROVIDER_CLI_PINS['claude-code'] }`,
  codex:  `@openai/codex@${ PROVIDER_CLI_PINS.codex }`,
} as const;

export type GuestCli = keyof typeof GUEST_CLI_PACKAGES | 'antigravity';

export interface EnsureGuestCliOptions {
  /** Set only during VM startup, before a provider can be serving a chat turn. */
  upgradeExisting?: boolean;
  /** Startup warm-up uses this for Antigravity: verify/update, but never install unasked. */
  onlyIfInstalled?: boolean;
}

interface GuestCliManagerDependencies {
  spawn:           typeof childProcess.spawn;
  spawnAdmission:  Pick<ModelCliStartAdmission, 'start'>;
  runtimePath:     string;
  runtimeDirectory: typeof sullaRuntimeDirectory;
  trace:           typeof firstRunTrace;
  logger:          Pick<typeof log, 'log' | 'warn'>;
}

/** Owns install coalescing and all side effects for VM-managed provider CLIs. */
class GuestCliManager {
  private readonly inFlight = new Map<GuestCli, { promise: Promise<void>; upgradeExisting: boolean; onlyIfInstalled: boolean }>();
  private startupPreparationStarted = false;

  constructor(private readonly dependencies: GuestCliManagerDependencies) {}

  ensure(cli: GuestCli, options: EnsureGuestCliOptions = {}): Promise<void> {
    const inFlight = this.inFlight.get(cli);
    if (inFlight) {
      // Startup upgrades swap the command atomically. A turn only needs its
      // fast presence check; if the command is missing, the guest-side lock
      // serializes its install with the startup run.
      if (!options.upgradeExisting && inFlight.upgradeExisting) return this.install(cli, options);
      if (options.upgradeExisting && !inFlight.upgradeExisting) {
        return inFlight.promise.catch(() => undefined).then(() => this.ensure(cli, options));
      }
      // A verify-only startup run may skip a missing CLI. Never let a caller
      // that needs installation inherit that successful skip.
      if (!options.onlyIfInstalled && inFlight.onlyIfInstalled) {
        return inFlight.promise.catch(() => undefined).then(() => this.ensure(cli, options));
      }
      return inFlight.promise;
    }
    const run = this.install(cli, options).finally(() => {
      if (this.inFlight.get(cli)?.promise === run) this.inFlight.delete(cli);
    });
    this.inFlight.set(cli, {
      promise: run,
      upgradeExisting: options.upgradeExisting === true,
      onlyIfInstalled: options.onlyIfInstalled === true,
    });
    return run;
  }

  beginBackendStart(): void {
    this.startupPreparationStarted = false;
  }

  prepare(): boolean {
    if (this.startupPreparationStarted) return false;
    this.startupPreparationStarted = true;
    void (async() => {
      await this.ensure('antigravity', { upgradeExisting: true, onlyIfInstalled: true }).then(
        () => this.dependencies.logger.log('[guestClis] Antigravity startup version check finished'),
        error => this.dependencies.logger.warn(`[guestClis] Antigravity startup check failed: ${ error instanceof Error ? error.message : String(error) }`),
      );
      for (const cli of Object.keys(GUEST_CLI_PACKAGES) as (keyof typeof GUEST_CLI_PACKAGES)[]) {
        await this.ensure(cli, { upgradeExisting: true }).then(
          () => this.dependencies.logger.log(`[guestClis] ${ cli } is ready in the VM`),
          error => this.dependencies.logger.warn(`[guestClis] ${ cli } is not installed yet: ${ error instanceof Error ? error.message : String(error) }`),
        );
      }
    })();
    return true;
  }

  private async install(cli: GuestCli, options: EnsureGuestCliOptions): Promise<void> {
    const packageSpec = cli === 'antigravity' ? undefined : GUEST_CLI_PACKAGES[cli];
    const targetVersion = cli === 'antigravity'
      ? ANTIGRAVITY_MIN_VERSION
      : PROVIDER_CLI_PINS[cli === 'claude' ? 'claude-code' : 'codex'];
    // Preserve the existing first-run trace area names consumed by the UI.
    const traceProvider = cli === 'codex' || cli === 'antigravity' ? cli : 'claude';
    const script = cli !== 'antigravity' && packageSpec
      ? this.npmInstallScript(cli, packageSpec, targetVersion, options)
      : this.antigravityInstallScript(options);
    this.dependencies.trace(traceProvider, 'CLI version check/install started', {
      pinnedVersion: targetVersion,
      upgradeExisting: options.upgradeExisting === true,
      onlyIfInstalled: options.onlyIfInstalled === true,
    });

    const proc = await this.dependencies.spawnAdmission.start(
      undefined,
      'automatic',
      () => this.dependencies.spawn(this.dependencies.runtimePath, ['exec', '--', 'sh', '-lc', script], {
        env: { ...process.env, SULLA_RUNTIME_DIR: this.dependencies.runtimeDirectory() },
      }),
    );
    await new Promise<void>((resolve, reject) => {
      let output = '';
      let settled = false;
      const timer = setTimeout(() => {
        try { proc.kill() } catch { /* The guest process already exited. */ }
        if (settled) return;
        settled = true;
        const before = this.marker(output, 'SULLA_GUEST_CLI_BEFORE');
        this.dependencies.trace(traceProvider, 'CLI version check/install timed out', {
          pinnedVersion: targetVersion,
          installedVersionBefore: before,
          installedVersionAfter: before,
          success: false,
        });
        reject(new Error(`installing ${ cli } timed out after 5 minutes`));
      }, 5 * 60 * 1000);
      proc.stdout.on('data', data => { output += data.toString() });
      proc.stderr.on('data', data => { output += data.toString() });
      proc.on('close', code => {
        clearTimeout(timer);
        if (settled) return;
        settled = true;
        const before = this.marker(output, 'SULLA_GUEST_CLI_BEFORE') ?? 'unknown';
        const after = this.marker(output, 'SULLA_GUEST_CLI_AFTER') ?? 'unknown';
        const commandPath = this.marker(output, 'SULLA_GUEST_CLI_PATH') ?? 'unknown';
        const fallback = this.marker(output, 'SULLA_GUEST_CLI_FALLBACK') === '1';
        const skipped = this.marker(output, 'SULLA_GUEST_CLI_SKIPPED') === '1';
        const deferred = this.marker(output, 'SULLA_GUEST_CLI_DEFERRED') === '1';
        this.dependencies.trace(traceProvider, 'CLI version check/install completed', {
          success: code === 0,
          exitCode: code,
          pinnedVersion: targetVersion,
          installedVersionBefore: before,
          installedVersionAfter: after,
          commandPath,
          fallback,
          deferred,
          skipped,
          outputTail: output.trim().split('\n').slice(-3).join(' '),
        });
        if (fallback) {
          this.dependencies.logger.warn(`[guestClis] ${ cli } update to ${ targetVersion } did not complete; path=${ commandPath }, before=${ before }, after=${ after }, keeping the working CLI`);
        } else if (skipped) {
          this.dependencies.logger.log(`[guestClis] ${ cli } startup check skipped; path=${ commandPath }, before=${ before }, after=${ after }, target=${ targetVersion }`);
        } else if (deferred) {
          this.dependencies.logger.log(`[guestClis] ${ cli } update deferred until startup; path=${ commandPath }, before=${ before }, after=${ after }, target=${ targetVersion }`);
        } else if (code === 0) {
          this.dependencies.logger.log(`[guestClis] ${ cli } version path=${ commandPath }, before=${ before }, after=${ after }, target=${ targetVersion }`);
        } else {
          this.dependencies.logger.warn(`[guestClis] ${ cli } operation failed; path=${ commandPath }, before=${ before }, after=${ after }, target=${ targetVersion }`);
        }
        if (code === 0) resolve();
        else reject(new Error(`Installing ${ cli } exited ${ code }: ${ output.trim().split('\n').slice(-3).join(' ') }`));
      });
      proc.on('error', error => {
        clearTimeout(timer);
        if (settled) return;
        settled = true;
        this.dependencies.trace(traceProvider, 'CLI version check/install failed', {
          success: false,
          pinnedVersion: targetVersion,
          error: error.message,
        });
        reject(error);
      });
    });
  }

  private npmInstallScript(cli: 'claude' | 'codex', packageSpec: string, targetVersion: string, options: EnsureGuestCliOptions): string {
    const comparison = this.versionComparator();
    return [
      CLI_PATH,
      'set -u',
      `cli=${ this.shellQuote(cli) }`,
      `package_spec=${ this.shellQuote(packageSpec) }`,
      `target_version=${ this.shellQuote(targetVersion) }`,
      `upgrade_existing=${ options.upgradeExisting ? '1' : '0' }`,
      `only_if_installed=${ options.onlyIfInstalled ? '1' : '0' }`,
      'before_working=0',
      'stage=',
      'npm_cache=',
      'switch_path=',
      'lock_path=',
      'lock_owned=0',
      'lock_wait=0',
      'backup_path=',
      'backup_created=0',
      'preserve_backup=0',
      'activated=0',
      'command_path=',
      'version_of() { output=$("$1" --version 2>&1) || return 1; printf "%s\\n" "$output" | grep -oE "[0-9]+\\.[0-9]+\\.[0-9]+(-[A-Za-z0-9.-]+)?" | head -n 1; }',
      'version_at_least() { node -e ' + this.shellQuote(comparison) + ' "$1" "$2"; }',
      'cleanup() { [ -z "$stage" ] || sudo rm -rf -- "$stage"; [ -z "$npm_cache" ] || sudo rm -rf -- "$npm_cache"; [ -z "$switch_path" ] || sudo rm -f -- "$switch_path"; if [ "$backup_created" = 1 ] && [ "$preserve_backup" = 0 ]; then sudo rm -f -- "$backup_path"; fi; if [ "$lock_owned" = 1 ]; then sudo rmdir "$lock_path" 2>/dev/null || true; fi; }',
      'trap cleanup EXIT',
      'command_path=$(command -v "$cli" 2>/dev/null || true)',
      'printf "SULLA_GUEST_CLI_PATH:%s\\n" "${command_path:-missing}"',
      'if [ "$only_if_installed" = 1 ] && [ "$command_path" = "" ]; then printf "SULLA_GUEST_CLI_BEFORE:missing\\nSULLA_GUEST_CLI_WORKING_BEFORE:0\\nSULLA_GUEST_CLI_AFTER:missing\\nSULLA_GUEST_CLI_SKIPPED:1\\n"; exit 0; fi',
      'if [ "$command_path" != "" ] && [ "$upgrade_existing" = 0 ]; then printf "SULLA_GUEST_CLI_BEFORE:unchecked\\nSULLA_GUEST_CLI_WORKING_BEFORE:unknown\\nSULLA_GUEST_CLI_AFTER:unchecked\\nSULLA_GUEST_CLI_DEFERRED:1\\n"; exit 0; fi',
      'before=missing',
      'if [ -n "$command_path" ]; then before=$(version_of "$cli" || true); [ -n "$before" ] || before=unparseable; if "$cli" --version >/dev/null 2>&1; then before_working=1; fi; fi',
      'printf "SULLA_GUEST_CLI_BEFORE:%s\\n" "$before"',
      'printf "SULLA_GUEST_CLI_WORKING_BEFORE:%s\\n" "$before_working"',
      'parent=/mnt/data/sulla/guest-clis/' + cli,
      'version_prefix="$parent/$target_version"',
      'if ! sudo mkdir -p "$parent"; then echo "Could not create the provider CLI installation directory"; if [ "$before_working" = 1 ]; then printf "SULLA_GUEST_CLI_AFTER:%s\\nSULLA_GUEST_CLI_FALLBACK:1\\n" "$before"; exit 0; else exit 1; fi; fi',
      'lock_path="$parent/.guest-cli-install-lock"',
      'while ! sudo mkdir "$lock_path" 2>/dev/null; do',
      '  if [ "$upgrade_existing" = 1 ] && [ -d "$lock_path" ] && find "$lock_path" -maxdepth 0 -mmin +10 -print -quit 2>/dev/null | grep -q .; then sudo rm -rf -- "$lock_path"; continue; fi',
      '  if [ "$lock_wait" -ge 240 ]; then echo "Timed out waiting for the provider CLI install lock"; if [ "$before_working" = 1 ]; then printf "SULLA_GUEST_CLI_AFTER:%s\\nSULLA_GUEST_CLI_FALLBACK:1\\n" "$before"; exit 0; else exit 1; fi; fi',
      '  sleep 1; lock_wait=$((lock_wait + 1))',
      'done',
      'lock_owned=1',
      'command_path=$(command -v "$cli" 2>/dev/null || true)',
      'if [ -n "$command_path" ] && [ "$upgrade_existing" = 0 ]; then printf "SULLA_GUEST_CLI_PATH:%s\\nSULLA_GUEST_CLI_BEFORE:unchecked\\nSULLA_GUEST_CLI_WORKING_BEFORE:unknown\\nSULLA_GUEST_CLI_AFTER:unchecked\\nSULLA_GUEST_CLI_DEFERRED:1\\n" "$command_path"; exit 0; fi',
      'before=missing; before_working=0',
      'if [ -n "$command_path" ]; then before=$(version_of "$cli" || true); [ -n "$before" ] || before=unparseable; if "$cli" --version >/dev/null 2>&1; then before_working=1; fi; fi',
      'printf "SULLA_GUEST_CLI_PATH:%s\\n" "${command_path:-missing}"',
      'printf "SULLA_GUEST_CLI_BEFORE:%s\\n" "$before"',
      'printf "SULLA_GUEST_CLI_WORKING_BEFORE:%s\\n" "$before_working"',
      'if [ "$upgrade_existing" = 1 ]; then',
      '  for stale_stage in "$parent"/.install-*; do [ -d "$stale_stage" ] || continue; sudo rm -rf -- "$stale_stage"; done',
      '  current_prefix=',
      '  if [ -n "$command_path" ]; then current_target=$(readlink -f "$command_path" 2>/dev/null || true); case "$current_target" in "$parent"/*/bin/"$cli") current_prefix=${current_target%/bin/$cli} ;; esac; fi',
      '  for saved_prefix in "$parent"/*; do [ -d "$saved_prefix" ] || continue; [ "$saved_prefix" = "$version_prefix" ] && continue; [ "$saved_prefix" = "$current_prefix" ] && continue; case "$saved_prefix" in "$parent"/.install-*) continue ;; esac; sudo rm -rf -- "$saved_prefix"; done',
      'fi',
      'if [ "$before_working" = 1 ] && [ "$before" = unparseable ]; then echo "Working CLI version is unparseable; keeping the existing command"; printf "SULLA_GUEST_CLI_AFTER:unparseable\\nSULLA_GUEST_CLI_SKIPPED:1\\n"; exit 0; fi',
      'if [ "$before_working" = 1 ] && [ -n "$before" ] && version_at_least "$before" "$target_version"; then printf "SULLA_GUEST_CLI_AFTER:%s\\n" "$before"; exit 0; fi',
      'prefix_needs_repair=0',
      'if [ -d "$version_prefix" ]; then',
      '  staged_version=$(version_of "$version_prefix/bin/$cli" || true)',
      '  if [ "$staged_version" != "$target_version" ]; then echo "The saved staged CLI prefix does not match the requested pin; staging one repair attempt"; prefix_needs_repair=1; fi',
      'fi',
      'if [ ! -d "$version_prefix" ] && { [ -e "$version_prefix" ] || [ -L "$version_prefix" ]; }; then prefix_needs_repair=1; fi',
      'if [ "$prefix_needs_repair" = 1 ] || [ ! -d "$version_prefix" ]; then',
      '  stage=$(sudo mktemp -d "$parent/.install-XXXXXX") || { echo "Could not allocate a staged CLI prefix"; stage_failure=1; }',
      '  npm_cache=$(sudo mktemp -d /mnt/data/sulla/.guest-cli-npm-cache.XXXXXX) || { echo "Could not allocate a throwaway npm cache"; stage_failure=1; }',
      '  if [ "${stage_failure:-0}" = 1 ]; then',
      '    if [ "$before_working" = 1 ]; then printf "SULLA_GUEST_CLI_AFTER:%s\\nSULLA_GUEST_CLI_FALLBACK:1\\n" "$before"; exit 0; else exit 1; fi',
      '  fi',
      '  if ! sudo npm install --global --prefix "$stage" --cache "$npm_cache" --no-fund --no-audit "$package_spec"; then',
      '    echo "Staged npm install failed"',
      '    if [ "$before_working" = 1 ]; then printf "SULLA_GUEST_CLI_AFTER:%s\\nSULLA_GUEST_CLI_FALLBACK:1\\n" "$before"; exit 0; else exit 1; fi',
      '  fi',
      '  staged_version=$(version_of "$stage/bin/$cli" || true)',
      '  if [ "$staged_version" != "$target_version" ]; then echo "Staged CLI version did not match the requested pin"; if [ "$before_working" = 1 ]; then printf "SULLA_GUEST_CLI_AFTER:%s\\nSULLA_GUEST_CLI_FALLBACK:1\\n" "$before"; exit 0; else exit 1; fi; fi',
      '  if [ -e "$version_prefix" ] || [ -L "$version_prefix" ]; then',
      '    existing_version=$(version_of "$version_prefix/bin/$cli" || true)',
      '    if [ "$existing_version" = "$target_version" ]; then sudo rm -rf -- "$stage"; stage=; else sudo rm -rf -- "$version_prefix"; fi',
      '  fi',
      '  if [ -n "$stage" ]; then if ! sudo mv "$stage" "$version_prefix"; then echo "Could not finalize the staged CLI prefix"; if [ "$before_working" = 1 ]; then printf "SULLA_GUEST_CLI_AFTER:%s\\nSULLA_GUEST_CLI_FALLBACK:1\\n" "$before"; exit 0; else exit 1; fi; fi; stage=; fi',
      'fi',
      'if [ "$command_path" = "" ]; then global_prefix=$(sudo npm prefix -g 2>/dev/null || true); [ -n "$global_prefix" ] || global_prefix=/usr; command_path="$global_prefix/bin/$cli"; fi',
      'printf "SULLA_GUEST_CLI_PATH:%s\\n" "$command_path"',
      'if ! sudo mkdir -p "$(dirname "$command_path")"; then echo "Could not prepare the provider CLI command directory"; if [ "$before_working" = 1 ]; then printf "SULLA_GUEST_CLI_AFTER:%s\\nSULLA_GUEST_CLI_FALLBACK:1\\n" "$before"; exit 0; else exit 1; fi; fi',
      'backup_path="$command_path.sulla-backup.$$"',
      'switch_path="$command_path.sulla-new.$$"',
      'if [ -e "$command_path" ] || [ -L "$command_path" ]; then if ! sudo cp -a "$command_path" "$backup_path"; then echo "Could not preserve the existing CLI command"; if [ "$before_working" = 1 ]; then printf "SULLA_GUEST_CLI_AFTER:%s\\nSULLA_GUEST_CLI_FALLBACK:1\\n" "$before"; exit 0; else exit 1; fi; fi; backup_created=1; fi',
      'if ! sudo ln -s "$version_prefix/bin/$cli" "$switch_path" || ! sudo mv -f "$switch_path" "$command_path"; then echo "Could not activate the verified CLI"; if [ "$before_working" = 1 ]; then printf "SULLA_GUEST_CLI_AFTER:%s\\nSULLA_GUEST_CLI_FALLBACK:1\\n" "$before"; exit 0; else exit 1; fi; fi',
      'activated=1',
      'after=$(version_of "$command_path" || true)',
      'if [ "$after" != "$target_version" ]; then',
      '  echo "Activated CLI failed its post-switch version check"',
      '  if [ "$backup_created" = 1 ]; then preserve_backup=1; if sudo mv -f "$backup_path" "$command_path"; then backup_created=0; preserve_backup=0; activated=0; else echo "Could not restore the previous CLI command; preserving its backup"; activated=1; fi; else activated=0; fi',
      '  if [ "$activated" = 0 ] && [ "$before_working" = 1 ] && "$cli" --version >/dev/null 2>&1; then printf "SULLA_GUEST_CLI_AFTER:%s\\nSULLA_GUEST_CLI_FALLBACK:1\\n" "$before"; exit 0; else exit 1; fi',
      'fi',
      'if [ "$backup_created" = 1 ]; then sudo rm -f "$backup_path"; backup_created=0; fi',
      'printf "SULLA_GUEST_CLI_AFTER:%s\\n" "$after"',
      'exit 0',
    ].join('\n');
  }

  private antigravityInstallScript(options: EnsureGuestCliOptions): string {
    const comparison = this.versionComparator();
    return [
      'set -u',
      `target="${ ANTIGRAVITY_GUEST_BIN }"`,
      `minimum_version=${ this.shellQuote(ANTIGRAVITY_MIN_VERSION) }`,
      `upgrade_existing=${ options.upgradeExisting ? '1' : '0' }`,
      `only_if_installed=${ options.onlyIfInstalled ? '1' : '0' }`,
      'version_of() { output=$("$1" --version 2>&1) || return 1; printf "%s\\n" "$output" | grep -oE "[0-9]+\\.[0-9]+\\.[0-9]+(-[A-Za-z0-9.-]+)?" | head -n 1; }',
      'version_at_least() { node -e ' + this.shellQuote(comparison) + ' "$1" "$2"; }',
      'supports_streaming() { help=$("$target" --help 2>&1) || return 1; printf "%s\\n" "$help" | grep -q -- --input-format && printf "%s\\n" "$help" | grep -q -- --output-format && "$target" acp --help 2>&1 | grep -q -- --login; }',
      'installed=0',
      'before=missing',
      'before_supports=0',
      'installer=',
      'backup_path=',
      'restore_on_exit=0',
      'keep_backup=0',
      'cleanup() { if [ "$restore_on_exit" = 1 ] && [ -n "$backup_path" ] && [ -e "$backup_path" ]; then if mv -f "$backup_path" "$target"; then backup_path=; restore_on_exit=0; else keep_backup=1; fi; fi; [ -z "$installer" ] || rm -f "$installer"; if [ "$keep_backup" = 0 ] && [ -n "$backup_path" ]; then rm -f "$backup_path"; fi; }',
      'trap cleanup EXIT',
      'if [ -x "$target" ]; then',
      '  installed=1',
      '  before=$(version_of "$target" || true); [ -n "$before" ] || before=unparseable',
      '  if supports_streaming; then before_supports=1; fi',
      'fi',
      'printf "SULLA_GUEST_CLI_BEFORE:%s\\n" "$before"',
      'printf "SULLA_GUEST_CLI_WORKING_BEFORE:%s\\n" "$before_supports"',
      'if [ "$only_if_installed" = 1 ] && [ "$installed" = 0 ]; then printf "SULLA_GUEST_CLI_AFTER:missing\\nSULLA_GUEST_CLI_SKIPPED:1\\n"; exit 0; fi',
      'if [ "$installed" = 0 ]; then',
      '  installer=$(mktemp) || exit 1',
      '  if ! curl -fsSL --retry 2 --max-time 60 https://antigravity.google/cli/install.sh -o "$installer"; then echo "Antigravity installer download failed"; exit 1; fi',
      '  if ! bash "$installer" --dir "$(dirname "$target")"; then echo "Antigravity install failed"; exit 1; fi',
      '  installed=1',
      'fi',
      'after=$(version_of "$target" || true); [ -n "$after" ] || after=unparseable',
      'after_supports=0; if supports_streaming; then after_supports=1; fi',
      'needs_update=0',
      'if [ "$after_supports" = 0 ]; then needs_update=1; elif [ "$upgrade_existing" = 1 ] && [ "$after" != unparseable ] && ! version_at_least "$after" "$minimum_version"; then needs_update=1; fi',
      'if [ "$upgrade_existing" = 0 ] && [ "$after_supports" = 1 ] && ! version_at_least "$after" "$minimum_version"; then printf "SULLA_GUEST_CLI_AFTER:%s\\nSULLA_GUEST_CLI_DEFERRED:1\\n" "$after"; exit 0; fi',
      'if [ "$needs_update" = 1 ]; then',
      '  running_agents=$(docker ps --filter "label=com.sulla.workload=agent" --quiet 2>/dev/null || true)',
      '  if [ -n "$running_agents" ]; then echo "Antigravity update deferred while agent containers are running"; printf "SULLA_GUEST_CLI_AFTER:%s\\nSULLA_GUEST_CLI_DEFERRED:1\\n" "$after"; exit 0; fi',
      '  if [ "$after_supports" = 1 ]; then',
      '    backup_path="$target.sulla-backup.$$"',
      '    if ! cp -a "$target" "$backup_path"; then backup_path=; printf "SULLA_GUEST_CLI_AFTER:%s\\nSULLA_GUEST_CLI_FALLBACK:1\\n" "$after"; exit 0; fi',
      '    restore_on_exit=1',
      '  fi',
      '  if ! "$target" update >/dev/null 2>&1; then',
      '    if [ -n "$backup_path" ] && [ -e "$backup_path" ]; then if mv -f "$backup_path" "$target"; then backup_path=; restore_on_exit=0; after=$(version_of "$target" || true); [ -n "$after" ] || after=unparseable; if supports_streaming; then printf "SULLA_GUEST_CLI_AFTER:%s\\nSULLA_GUEST_CLI_FALLBACK:1\\n" "$after"; exit 0; fi; else keep_backup=1; fi; fi',
      '    echo "Antigravity update failed and streaming support is unavailable"; exit 1',
      '  fi',
      '  after=$(version_of "$target" || true); [ -n "$after" ] || after=unparseable',
      '  if supports_streaming; then',
      '    if [ "$upgrade_existing" = 0 ] || version_at_least "$after" "$minimum_version"; then [ -z "$backup_path" ] || rm -f "$backup_path"; backup_path=; restore_on_exit=0; printf "SULLA_GUEST_CLI_AFTER:%s\\n" "$after"; exit 0; fi',
      '  fi',
      '  if [ -n "$backup_path" ] && [ -e "$backup_path" ]; then if mv -f "$backup_path" "$target"; then backup_path=; restore_on_exit=0; after=$(version_of "$target" || true); [ -n "$after" ] || after=unparseable; if supports_streaming; then printf "SULLA_GUEST_CLI_AFTER:%s\\nSULLA_GUEST_CLI_FALLBACK:1\\n" "$after"; exit 0; fi; else keep_backup=1; fi; fi',
      '  echo "Updated Antigravity CLI failed its streaming compatibility check"; exit 1',
      'fi',
      'if [ "$after_supports" = 0 ]; then echo "Antigravity CLI does not support the required streaming flags"; exit 1; fi',
      'printf "SULLA_GUEST_CLI_AFTER:%s\\n" "$after"',
    ].join('\n');
  }

  private versionComparator(): string {
    return String.raw`const parse=value=>{const match=/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*))*))?$/.exec(value);return match?{core:match.slice(1,4).map(Number),pre:match[4]?.split('.')}:undefined};const compare=(left,right)=>{const a=parse(left),b=parse(right);if(!a||!b)process.exit(2);for(let i=0;i<3;i++){if(a.core[i]!==b.core[i])return a.core[i]<b.core[i]?-1:1}if(!a.pre&&!b.pre)return 0;if(!a.pre)return 1;if(!b.pre)return -1;for(let i=0;i<Math.max(a.pre.length,b.pre.length);i++){if(a.pre[i]===undefined)return -1;if(b.pre[i]===undefined)return 1;if(a.pre[i]===b.pre[i])continue;const an=/^\d+$/.test(a.pre[i]),bn=/^\d+$/.test(b.pre[i]);if(an&&bn)return Number(a.pre[i])<Number(b.pre[i])?-1:1;if(an!==bn)return an?-1:1;return a.pre[i]<b.pre[i]?-1:1}return 0};process.exit(compare(process.argv[1],process.argv[2])>=0?0:1);`;
  }

  private shellQuote(value: string): string {
    return `'${ value.replace(/'/g, `'"'"'`) }'`;
  }

  private marker(output: string, name: string): string | undefined {
    return [...output.matchAll(new RegExp(`${ name }:([^\\r\\n]*)`, 'g'))].at(-1)?.[1];
  }
}

const guestCliManager = new GuestCliManager({
  spawn: childProcess.spawn,
  spawnAdmission: new ModelCliStartAdmission(),
  runtimePath: paths.sullaRuntime,
  runtimeDirectory: sullaRuntimeDirectory,
  trace: firstRunTrace,
  logger: log,
});

/** Make sure a provider CLI exists in the VM; existing installs upgrade only during startup warm-up. */
export function ensureGuestCli(cli: GuestCli, options: EnsureGuestCliOptions = {}): Promise<void> {
  return guestCliManager.ensure(cli, options);
}

/** Reset the startup warm-up guard for a newly booted backend generation. */
export function beginGuestCliBackendStart(): void {
  guestCliManager.beginBackendStart();
}

/** Upgrade pinned CLIs before chats start and check Antigravity only if it is already installed. */
export function prepareGuestClis(): boolean {
  return guestCliManager.prepare();
}
