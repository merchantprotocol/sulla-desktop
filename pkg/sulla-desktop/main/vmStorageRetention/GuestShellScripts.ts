// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { VmGuestCommandPort } from './VmStorageRetentionTypes';

/** Runs one bounded `sh -c` script in the VM with positional arguments (never interpolated). */
export class GuestScriptRunner {
  constructor(private readonly guest: VmGuestCommandPort) {}

  run(name: string, script: string, args: readonly string[], timeoutMs: number, input?: string): Promise<string> {
    return this.guest.run(['sh', '-c', script, name, ...args], { timeoutMs, ...(input !== undefined ? { input } : {}) });
  }
}

/**
 * Shell functions shared by every delete:
 * - `sulla_path_in_use <path>` re-reads the mount sources of every container
 *   (any state) right before a delete. A path is in use when it equals, lies
 *   under, or contains a mount source. If Docker cannot answer, the path is
 *   treated as in use (fail closed).
 * - `sulla_safe_delete <root> <path> <dry>` refuses symlinks, anything whose
 *   realpath differs from the path or is outside the real root, measures the
 *   size, re-checks mounts, then renames the target aside in the same
 *   directory (`.sulla-removing-<name>-<pid>`) so a container launched during
 *   a long rm can never bind the half-deleted path, re-checks mounts once more
 *   (renaming back and skipping if the original path got mounted), and only
 *   then removes the renamed path with a time bound and --one-file-system.
 *   Prints `ok <bytes> <path>` or `skip <code> <path>`.
 */
export const GUEST_DELETION_GUARD_SHELL = [
  'sulla_mount_sources() {',
  '  ids=$(timeout 30 docker ps -aq --no-trunc) || return 75',
  '  [ -z "$ids" ] && return 0',
  '  timeout 60 docker inspect --format \'{{range .Mounts}}{{.Source}}{{println}}{{end}}\' $ids || return 75',
  '}',
  'sulla_path_in_use() {',
  '  sources=$(sulla_mount_sources) || return 0',
  '  printf "%s\\n" "$sources" | awk -v c="$1" \'$0 != "" && (index(c "/", $0 "/") == 1 || index($0 "/", c "/") == 1) { f = 1 } END { exit f ? 0 : 1 }\'',
  '}',
  'sulla_safe_delete() {',
  '  root="$1"; cand="$2"; dry="$3"',
  '  if [ ! -e "$cand" ] && [ ! -L "$cand" ]; then echo "skip missing $cand"; return 0; fi',
  '  if [ -L "$cand" ]; then echo "skip symlink $cand"; return 0; fi',
  '  real=$(realpath -e -- "$cand" 2>/dev/null) || { echo "skip realpath $cand"; return 0; }',
  '  if [ "$real" != "$cand" ]; then echo "skip realpath-mismatch $cand"; return 0; fi',
  '  case "$real" in "$root"/?*) ;; *) echo "skip outside-root $cand"; return 0;; esac',
  '  bytes=$(timeout 120 du -sbx -- "$real" 2>/dev/null | awk \'{print $1}\'); case "$bytes" in ""|*[!0-9]*) bytes=0;; esac',
  '  if sulla_path_in_use "$real"; then echo "skip mounted-or-docker-unavailable $cand"; return 0; fi',
  '  if [ "$dry" = 1 ]; then echo "ok $bytes $cand"; return 0; fi',
  '  aside="${real%/*}/.sulla-removing-${real##*/}-$$"',
  '  if [ -e "$aside" ] || [ -L "$aside" ]; then echo "skip aside-exists $cand"; return 0; fi',
  '  mv -- "$real" "$aside" 2>/dev/null || { echo "skip rename-failed $cand"; return 0; }',
  '  if sulla_path_in_use "$real"; then mv -- "$aside" "$real" 2>/dev/null; echo "skip mounted-after-rename $cand"; return 0; fi',
  '  timeout 600 rm -rf --one-file-system -- "$aside" || { echo "skip rm-failed $cand"; return 0; }',
  '  echo "ok $bytes $cand"',
  '}',
  'sulla_set_aside() {',
  '  root="$1"; cand="$2"',
  '  # No du here: this runs under the exclusive lease; bytes are measured by the later delete.',
  '  if [ ! -e "$cand" ] && [ ! -L "$cand" ]; then echo "skip missing $cand"; return 0; fi',
  '  if [ -L "$cand" ]; then echo "skip symlink $cand"; return 0; fi',
  '  real=$(realpath -e -- "$cand" 2>/dev/null) || { echo "skip realpath $cand"; return 0; }',
  '  if [ "$real" != "$cand" ]; then echo "skip realpath-mismatch $cand"; return 0; fi',
  '  case "$real" in "$root"/?*) ;; *) echo "skip outside-root $cand"; return 0;; esac',
  '  case "${real%/*}" in "$root") ;; *) echo "skip outside-root $cand"; return 0;; esac',
  '  if sulla_path_in_use "$real"; then echo "skip mounted-or-docker-unavailable $cand"; return 0; fi',
  '  name=".sulla-removing-${real##*/}-$$"',
  '  aside="$root/$name"',
  '  if [ -e "$aside" ] || [ -L "$aside" ]; then echo "skip aside-exists $cand"; return 0; fi',
  '  mv -- "$real" "$aside" 2>/dev/null || { echo "skip rename-failed $cand"; return 0; }',
  '  if sulla_path_in_use "$real"; then mv -- "$aside" "$real" 2>/dev/null; echo "skip mounted-after-rename $cand"; return 0; fi',
  '  echo "aside 0 $name $cand"',
  '}',
  'sulla_real_root() {',
  '  [ -d "$1" ] && [ ! -L "$1" ] || exit 0',
  '  [ "$(realpath -e -- "$1")" = "$1" ] || { echo "skip root-not-canonical $1"; exit 0; }',
  '}',
].join('\n');

export interface GuestDeletionOutcome {
  path: string;
  deleted: boolean;
  bytes: number;
  skipReason?: string;
}

/** A child renamed to `asideName` (same directory) to be removed later, or why it was kept. */
export interface GuestSetAsideOutcome {
  path: string;
  asideName?: string;
  bytes: number;
  skipReason?: string;
}

export interface GuestDirectoryEntry {
  name: string;
  mtimeMs: number;
  type: 'd' | 'f' | 'l' | 'other';
}

/** Lists a directory and deletes validated children through the shared guard. */
export class GuestDirectoryJanitor {
  static readonly BATCH = 100;

  constructor(private readonly scripts: GuestScriptRunner) {}

  async list(root: string): Promise<GuestDirectoryEntry[] | undefined> {
    const script = [
      'set -eu',
      'root="$1"',
      '[ -d "$root" ] && [ ! -L "$root" ] || { echo "#absent"; exit 0; }',
      '[ "$(realpath -e -- "$root")" = "$root" ] || { echo "#not-canonical"; exit 0; }',
      'timeout 60 find "$root" -mindepth 1 -maxdepth 1 -printf "%y\\t%T@\\t%f\\n"',
    ].join('\n');
    const output = await this.scripts.run('sulla-vm-retention-list', script, [root], 90_000);
    if (/^#(absent|not-canonical)/m.test(output)) return undefined;
    const entries: GuestDirectoryEntry[] = [];
    for (const line of output.split('\n')) {
      const [type, mtime, ...rest] = line.split('\t');
      const name = rest.join('\t');
      if (!name || name.includes('/')) continue;
      const seconds = Number(mtime);
      if (!Number.isFinite(seconds)) continue;
      entries.push({ name, mtimeMs: Math.round(seconds * 1_000), type: type === 'd' || type === 'f' || type === 'l' ? type : 'other' });
    }
    return entries;
  }

  /** `names` must already be validated by the caller's strict regex. */
  async delete(root: string, names: readonly string[], dryRun: boolean): Promise<GuestDeletionOutcome[]> {
    const outcomes: GuestDeletionOutcome[] = [];
    for (let index = 0; index < names.length; index += GuestDirectoryJanitor.BATCH) {
      const batch = names.slice(index, index + GuestDirectoryJanitor.BATCH).map(name => `${ root }/${ name }`);
      const script = [
        'set -u',
        GUEST_DELETION_GUARD_SHELL,
        'root="$1"; dry="$2"; shift 2',
        'sulla_real_root "$root"',
        'for cand in "$@"; do sulla_safe_delete "$root" "$cand" "$dry"; done',
      ].join('\n');
      const output = await this.scripts.run('sulla-vm-retention-delete', script, [root, dryRun ? '1' : '0', ...batch], 15 * 60_000);
      outcomes.push(...GuestDirectoryJanitor.parseOutcomes(output));
    }
    return outcomes;
  }

  /**
   * Renames each validated child aside inside `root` after the same symlink,
   * canonical-path and mount checks as delete, without removing it; the caller
   * removes the returned names through delete (which re-checks mounts) later.
   */
  async setAside(root: string, names: readonly string[]): Promise<GuestSetAsideOutcome[]> {
    const outcomes: GuestSetAsideOutcome[] = [];
    for (let index = 0; index < names.length; index += GuestDirectoryJanitor.BATCH) {
      const batch = names.slice(index, index + GuestDirectoryJanitor.BATCH).map(name => `${ root }/${ name }`);
      const script = [
        'set -u',
        GUEST_DELETION_GUARD_SHELL,
        'root="$1"; shift',
        'sulla_real_root "$root"',
        'for cand in "$@"; do sulla_set_aside "$root" "$cand"; done',
      ].join('\n');
      const output = await this.scripts.run('sulla-vm-retention-set-aside', script, [root, ...batch], 5 * 60_000);
      outcomes.push(...GuestDirectoryJanitor.parseSetAsideOutcomes(output));
    }
    return outcomes;
  }

  static parseSetAsideOutcomes(output: string): GuestSetAsideOutcome[] {
    const outcomes: GuestSetAsideOutcome[] = [];
    for (const line of output.split('\n')) {
      const aside = /^aside (\d+) (\.sulla-removing-[^/\s]+) (\/.+)$/.exec(line.trim());
      if (aside) {
        outcomes.push({ path: aside[3], asideName: aside[2], bytes: Number(aside[1]) || 0 });
        continue;
      }
      const skip = /^skip (\S+) (\/.+)$/.exec(line.trim());
      if (skip) outcomes.push({ path: skip[2], bytes: 0, skipReason: skip[1] });
    }
    return outcomes;
  }

  static parseOutcomes(output: string): GuestDeletionOutcome[] {
    const outcomes: GuestDeletionOutcome[] = [];
    for (const line of output.split('\n')) {
      const match = /^(ok|skip) (\S+) (\/.+)$/.exec(line.trim());
      if (!match) continue;
      if (match[1] === 'ok') outcomes.push({ path: match[3], deleted: true, bytes: Number(match[2]) || 0 });
      else outcomes.push({ path: match[3], deleted: false, bytes: 0, skipReason: match[2] });
    }
    return outcomes;
  }

  static summarize(outcomes: readonly GuestDeletionOutcome[]): { bytes: number; deleted: number; skipped: Record<string, number> } {
    const skipped: Record<string, number> = {};
    let bytes = 0;
    let deleted = 0;
    for (const outcome of outcomes) {
      if (outcome.deleted) { bytes += outcome.bytes; deleted++ } else skipped[outcome.skipReason ?? 'unknown'] = (skipped[outcome.skipReason ?? 'unknown'] ?? 0) + 1;
    }
    return { bytes, deleted, skipped };
  }

  static notes(prefix: string, outcomes: readonly GuestDeletionOutcome[]): string[] {
    const summary = GuestDirectoryJanitor.summarize(outcomes);
    return [`${ prefix }-removed:${ summary.deleted }`, ...Object.entries(summary.skipped).map(([reason, count]) => `${ prefix }-skipped-${ reason }:${ count }`)];
  }
}
