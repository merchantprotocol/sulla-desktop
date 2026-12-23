// SPDX-License-Identifier: GPL-2.0-or-later
// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// "Sulla" is a trademark. See TRADEMARK.md.

import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

import Electron from 'electron';

export interface StagedMacUpdate {
  appPath:       string;
  stagedAppPath: string;
  stageDir:      string;
}

function run(command: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];

    child.stdout.on('data', chunk => stdout.push(chunk));
    child.stderr.on('data', chunk => stderr.push(chunk));
    child.once('error', reject);
    child.once('close', (code) => {
      const result = {
        stdout: Buffer.concat(stdout).toString().trim(),
        stderr: Buffer.concat(stderr).toString().trim(),
      };

      if (code === 0) resolve(result);
      else reject(new Error(`${ path.basename(command) } exited with code ${ code }: ${ result.stderr || result.stdout }`));
    });
  });
}

function runningBundlePath(): string {
  let candidate = Electron.app.getPath('exe');

  while (candidate !== path.dirname(candidate)) {
    if (candidate.endsWith('.app')) return candidate;
    candidate = path.dirname(candidate);
  }
  throw new Error(`Could not resolve the running application bundle from ${ Electron.app.getPath('exe') }`);
}

async function plistValue(appPath: string, key: string): Promise<string> {
  const plist = path.join(appPath, 'Contents', 'Info.plist');
  const { stdout } = await run('/usr/libexec/PlistBuddy', ['-c', `Print :${ key }`, plist]);

  return stdout;
}

async function teamIdentifier(appPath: string): Promise<string> {
  const { stderr } = await run('/usr/bin/codesign', ['-dv', '--verbose=4', appPath]);
  const match = stderr.match(/^TeamIdentifier=(.+)$/m);

  if (!match?.[1] || match[1] === 'not set') {
    throw new Error(`No TeamIdentifier found for ${ appPath }`);
  }
  return match[1].trim();
}

/**
 * Remove a staged update tree with /bin/rm instead of Node's fs.
 *
 * Electron patches fs so `.asar` files look like directories. A recursive
 * fs.rm of a staged bundle then tries to descend into Contents/Resources/app.asar
 * and fails with ENOTEMPTY, leaving the stage behind and blocking every later
 * update. /bin/rm sees app.asar as the plain file it is.
 */
export async function removeStageTree(target: string): Promise<void> {
  await run('/bin/rm', ['-rf', '--', target]);
}

/** Remove leftover `.sulla-update-*` stages. A stage that can't be removed is logged, never fatal. */
export async function cleanStaleStages(appParent: string): Promise<void> {
  const entries = await fs.promises.readdir(appParent, { withFileTypes: true });
  const results = await Promise.allSettled(entries
    .filter(entry => entry.isDirectory() && entry.name.startsWith('.sulla-update-'))
    .map(entry => removeStageTree(path.join(appParent, entry.name))));

  for (const result of results) {
    if (result.status === 'rejected') console.warn('[update] could not remove stale update stage:', result.reason);
  }
}

/** Extract and authenticate a checksum-verified electron-updater artifact. */
export async function stageMacUpdate(zipPath: string, targetVersion: string): Promise<StagedMacUpdate> {
  const appPath = runningBundlePath();
  const appParent = path.dirname(appPath);

  try {
    await fs.promises.access(appParent, fs.constants.W_OK);
  } catch {
    throw new Error(`Sulla can't replace ${ appPath }: not writable by this user`);
  }

  await cleanStaleStages(appParent);
  const stageDir = path.join(appParent, `.sulla-update-${ targetVersion }`);

  try {
    await fs.promises.mkdir(stageDir, { recursive: false });
    await run('/usr/bin/ditto', ['-x', '-k', zipPath, stageDir]);

    const entries = await fs.promises.readdir(stageDir, { withFileTypes: true });
    const bundles = entries.filter(entry => entry.isDirectory() && entry.name.endsWith('.app'));

    if (bundles.length !== 1) {
      throw new Error(`Update archive contained ${ bundles.length } application bundles; expected one`);
    }
    const stagedAppPath = path.join(stageDir, bundles[0].name);
    const [runningIdentifier, stagedIdentifier, stagedVersion] = await Promise.all([
      plistValue(appPath, 'CFBundleIdentifier'),
      plistValue(stagedAppPath, 'CFBundleIdentifier'),
      plistValue(stagedAppPath, 'CFBundleShortVersionString'),
    ]);

    if (stagedIdentifier !== runningIdentifier) {
      throw new Error(`Update bundle identifier ${ stagedIdentifier } does not match ${ runningIdentifier }`);
    }
    if (stagedVersion !== targetVersion) {
      throw new Error(`Update bundle version ${ stagedVersion } does not match ${ targetVersion }`);
    }
    await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', stagedAppPath]);
    const [runningTeam, stagedTeam] = await Promise.all([
      teamIdentifier(appPath),
      teamIdentifier(stagedAppPath),
    ]);

    if (stagedTeam !== runningTeam) {
      throw new Error(`Update signing TeamIdentifier ${ stagedTeam } does not match ${ runningTeam }`);
    }

    return { appPath, stagedAppPath, stageDir };
  } catch (error) {
    await removeStageTree(stageDir).catch(cleanupError => console.warn('[update] could not remove failed update stage:', cleanupError));
    throw error;
  }
}

export const MAC_INSTALL_SCRIPT = `#!/bin/sh
pid="$1"
app="$2"
staged="$3"
log="$4"
health_dir="$5"
target_version="$6"
OLD_PROCESS_WAIT_SECONDS=60
OLD_PROCESS_TERM_GRACE_SECONDS=15
HEALTH_TIMEOUT_SECONDS=600
NEW_APP_STARTUP_GRACE_SECONDS=15
MAX_NEW_APP_LAUNCH_ATTEMPTS=3
old_process_wait="\${7:-$OLD_PROCESS_WAIT_SECONDS}"
old_process_term_grace="\${8:-$OLD_PROCESS_TERM_GRACE_SECONDS}"
health_timeout="\${9:-$HEALTH_TIMEOUT_SECONDS}"
launch_grace="\${10:-$NEW_APP_STARTUP_GRACE_SECONDS}"
max_launch_attempts="\${11:-$MAX_NEW_APP_LAUNCH_ATTEMPTS}"
stage_dir=$(dirname "$staged")
helper_dir=$(dirname "$0")
previous="$(dirname "$app")/.Sulla Desktop.app.previous"
safe_version=$(printf '%s' "$target_version" | tr -c 'A-Za-z0-9.+-' '_')
health_marker="$health_dir/$safe_version.ok"
failure_marker="$health_dir/$safe_version.failed"
mkdir -p "$(dirname "$log")"
exec >>"$log" 2>&1
timestamp() { date '+%Y-%m-%dT%H:%M:%S%z'; }
note() { echo "$(timestamp) $*"; }
collect_process_tree() {
  if [ "$1" = "$$" ]; then return; fi
  for child_pid in $(pgrep -P "$1" 2>/dev/null); do collect_process_tree "$child_pid"; done
  printf '%s\n' "$1"
}
process_identity() {
  # PIDs can be recycled during the grace window; key each signal to process start and command.
  process_details=$(ps -p "$1" -o lstart= -o command= 2>/dev/null)
  if [ -z "$process_details" ]; then return; fi
  printf '%s\n' "$process_details" | cksum | awk '{ print $1 ":" $2 }'
}
snapshot_process_tree() {
  for candidate_pid in $1; do
    candidate_identity=$(process_identity "$candidate_pid")
    if [ -n "$candidate_identity" ]; then printf '%s@%s\n' "$candidate_pid" "$candidate_identity"; fi
  done
}
tree_is_running() {
  for process_entry in $1; do
    tree_pid=\${process_entry%%@*}
    expected_identity=\${process_entry#*@}
    if [ "$expected_identity" = "$(process_identity "$tree_pid")" ] && kill -0 "$tree_pid" 2>/dev/null; then
      process_state=$(ps -o stat= -p "$tree_pid" 2>/dev/null | tr -d ' ')
      case "$process_state" in *Z*) ;; *) return 0;; esac
    fi
  done
  return 1
}
remember_old_process_tree() {
  current_tree=$(snapshot_process_tree "$(collect_process_tree "$pid")")
  for process_entry in $current_tree; do
    case " $old_tree_seen " in *" $process_entry "*) ;; *) old_tree_seen="$old_tree_seen $process_entry";; esac
  done
}
signal_process_tree() {
  signal="$1"
  tree="$2"
  for process_entry in $tree; do
    tree_pid=\${process_entry%%@*}
    expected_identity=\${process_entry#*@}
    if [ "$expected_identity" = "$(process_identity "$tree_pid")" ] && kill -0 "$tree_pid" 2>/dev/null; then
      kill -"$signal" "$tree_pid" 2>/dev/null || true
      note "sent SIG$signal to process $tree_pid"
    fi
  done
}
wait_for_tree_exit() {
  tree="$1"
  wait_seconds="$2"
  waited=0
  while tree_is_running "$tree" && [ "$waited" -lt "$wait_seconds" ]; do
    sleep 1
    waited=$((waited + 1))
  done
}
# Keep case statements out of $( ... ): macOS /bin/sh is bash 3.2, which reads a
# case pattern's ")" as the end of the command substitution and fails to parse.
list_bundle_pids() {
  ps -axo pid=,command= 2>/dev/null | while read -r process_pid process_command; do
    case "$process_command" in "$1"*) printf '%s\n' "$process_pid";; esac
  done
}
bundle_process_tree() {
  bundle_prefix="$1/Contents/MacOS/"
  bundle_pids=$(list_bundle_pids "$bundle_prefix")
  tree=""
  for bundle_pid in $bundle_pids; do tree="$tree $(collect_process_tree "$bundle_pid")"; done
  snapshot_process_tree "$tree"
}
terminate_bundle_processes() {
  tree=$(bundle_process_tree "$1")
  if [ -z "$tree" ]; then return; fi
  note "terminating failed application process tree"
  signal_process_tree TERM "$tree"
  wait_for_tree_exit "$tree" "$old_process_term_grace"
  if tree_is_running "$tree"; then
    note "failed application process tree survived SIGTERM; sending SIGKILL"
    signal_process_tree KILL "$tree"
    wait_for_tree_exit "$tree" 10
  fi
}
write_failure_record() {
  failure_message="$1"
  mkdir -p "$health_dir"
  failure_temporary="$failure_marker.$$"
  if printf '%s\n' "$failure_message" >"$failure_temporary" && mv "$failure_temporary" "$failure_marker"; then
    note "wrote rollback failure record for version $target_version"
    return 0
  fi
  rm -f "$failure_temporary"
  note "could not persist rollback failure record for version $target_version"
  return 1
}
restore() {
  failure_message="$1"
  note "rolling back update to $target_version: $failure_message"
  terminate_bundle_processes "$app"
  if [ -d "$previous" ]; then
    note "removing failed application bundle"
    rm -rf "$app"
    note "restoring previous application bundle"
    if ! mv "$previous" "$app"; then
      note "failed to restore previous application bundle"
      write_failure_record "$failure_message"
      exit 1
    fi
  elif [ ! -d "$app" ]; then
    note "rollback bundle is missing; no application bundle can be restored"
    write_failure_record "$failure_message"
    exit 1
  else
    note "previous bundle was not moved; current application bundle remains in place"
  fi
  write_failure_record "$failure_message"
  note "relaunching restored application with open -n"
  if ! open -n "$app"; then note "restored application relaunch failed"; fi
  rm -rf "$stage_dir"
  note "rollback finished; restored application remains available"
  exit 1
}
rm -f "$0"
rmdir "$helper_dir" 2>/dev/null || true
note "installer helper started for pid $pid; target version $target_version"
count=0
old_tree_seen=""
while kill -0 "$pid" 2>/dev/null; do
  remember_old_process_tree
  if [ "$count" -ge "$old_process_wait" ]; then break; fi
  sleep 1
  count=$((count + 1))
done
if kill -0 "$pid" 2>/dev/null; then
  note "main process still running after \${old_process_wait}s; sending SIGTERM to its process tree"
else
  note "main process exited after \${count}s of graceful shutdown"
fi
if tree_is_running "$old_tree_seen"; then
  if ! kill -0 "$pid" 2>/dev/null; then
    note "main process exited with child helper processes still running; sending SIGTERM to the remaining process tree"
  fi
  signal_process_tree TERM "$old_tree_seen"
  wait_for_tree_exit "$old_tree_seen" "$old_process_term_grace"
  if ! kill -0 "$pid" 2>/dev/null && tree_is_running "$old_tree_seen"; then
    note "main process exited while child helper processes remained; continuing process-tree shutdown"
  fi
  old_tree_stop="SIGTERM"
  if tree_is_running "$old_tree_seen"; then
    note "old application process tree survived SIGTERM; sending SIGKILL"
    signal_process_tree KILL "$old_tree_seen"
    wait_for_tree_exit "$old_tree_seen" 30
    old_tree_stop="forced termination"
  fi
  if tree_is_running "$old_tree_seen"; then
    note "old application process tree remains alive after SIGKILL; refusing to swap a live bundle"
    write_failure_record "The old application could not be stopped safely before update installation."
    exit 1
  fi
  note "old application process tree exited after $old_tree_stop"
fi
note "removing stale rollback bundle"
rm -rf "$previous"
note "preserving current application bundle"
if ! mv "$app" "$previous"; then
  note "failed to preserve current application bundle"
  write_failure_record "The installer could not preserve the previous application bundle."
  exit 1
fi
note "installing staged application bundle"
if ! mv "$staged" "$app"; then restore "The installer could not move the staged application bundle into place."; fi
note "clearing quarantine attribute"
# Best effort: read-only files in the bundle (mode 0444, e.g. bundled models)
# make xattr -dr fail with EACCES even when they carry no quarantine flag.
# The bundle is already signature-verified, and the health gate below rolls
# back a launch that fails, so a quarantine failure must not abort the install.
if ! xattr -dr com.apple.quarantine "$app" ; then note "warning: could not clear quarantine from every file; continuing to the launch health check"; fi
rm -f "$health_marker" "$failure_marker"
launch_attempt=0
launch_started=0
launch_had_process=0
launch_new_app() {
  launch_attempt=$((launch_attempt + 1))
  launch_started=0
  launch_had_process=0
  note "opening new application with open -n (attempt $launch_attempt of $max_launch_attempts)"
  open -n "$app"
}
if ! launch_new_app; then note "open -n failed to launch the new application"; fi
elapsed=0
while [ "$elapsed" -lt "$health_timeout" ]; do
  if [ -f "$health_marker" ]; then
    note "new application reported healthy after managed services readiness"
    note "removing rollback bundle and staging directory"
    rm -rf "$previous"
    rmdir "$stage_dir" 2>/dev/null || true
    note "installation complete for $target_version"
    exit 0
  fi
  new_processes=$(bundle_process_tree "$app")
  if [ -n "$new_processes" ]; then
    launch_had_process=1
  elif [ "$launch_had_process" -eq 1 ] || [ "$launch_started" -ge "$launch_grace" ]; then
    note "new application process exited before health marker on attempt $launch_attempt"
    if [ "$launch_attempt" -ge "$max_launch_attempts" ]; then
      restore "The new application process repeatedly exited before core services became ready."
    fi
    if ! launch_new_app; then note "open -n failed to relaunch the new application"; fi
  else
    launch_started=$((launch_started + 1))
  fi
  sleep 1
  elapsed=$((elapsed + 1))
done
restore "The new application did not report core-services health within \${health_timeout}s."
exit 0
`;

/** Spawn the detached swap helper before shutdown so a spawn failure leaves the app alive. */
export async function launchMacInstaller(update: StagedMacUpdate): Promise<void> {
  const helperDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sulla-update-installer-'));
  const scriptPath = path.join(helperDir, 'install.sh');
  const logPath = path.join(Electron.app.getPath('home'), 'Library', 'Logs', 'sulla-desktop', 'update-install.log');

  const healthDir = path.join(Electron.app.getPath('userData'), 'update-health');

  await fs.promises.writeFile(scriptPath, MAC_INSTALL_SCRIPT, { mode: 0o700 });
  // Parse-check with the same /bin/sh that will run it. A helper that can't parse
  // would die after the app quits and leave no Sulla running, so fail here instead
  // and keep the app up.
  try {
    await run('/bin/sh', ['-n', scriptPath]);
  } catch (error) {
    await fs.promises.rm(helperDir, { recursive: true, force: true });
    throw new Error(`Update installer failed its /bin/sh syntax check: ${ error instanceof Error ? error.message : String(error) }`);
  }
  await new Promise<void>((resolve, reject) => {
    const targetVersion = path.basename(update.stageDir).replace(/^\.sulla-update-/, '');
    const child = spawn('/bin/sh', [scriptPath, String(process.pid), update.appPath, update.stagedAppPath, logPath, healthDir, targetVersion], {
      detached: true,
      stdio:    'ignore',
    });

    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  }).catch(async(error) => {
    await fs.promises.rm(helperDir, { recursive: true, force: true });
    throw error;
  });
}
