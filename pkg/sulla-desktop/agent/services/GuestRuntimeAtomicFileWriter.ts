// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'node:crypto';
import * as path from 'node:path';

type GuestCommand = (args: string[], input?: string | Buffer) => Promise<string>;

/** Writes files within the runtime root; optional exact-parent mode protects private metadata writes. */
export class GuestRuntimeAtomicFileWriter {
  constructor(
    private readonly runGuestCommand: GuestCommand,
    private readonly runtimeRoot: string,
    private readonly pathValidationRoots: readonly string[] = [runtimeRoot],
  ) {}

  async write(target: string, data: string | Buffer, mode = 0o600, expectedParent?: string): Promise<void> {
    const boundedTarget = this.assertGuestPath(target, this.pathValidationRoots);
    if (!Number.isInteger(mode) || mode < 0 || mode > 0o777) throw new Error('Invalid guest file mode');

    if (expectedParent === undefined) {
      await this.writeWithExistingContainment(boundedTarget, data, mode);
      return;
    }

    const boundedExpectedParent = this.assertGuestPath(expectedParent, [this.runtimeRoot]);
    if (path.posix.dirname(boundedTarget) !== boundedExpectedParent) {
      throw new Error('Guest file parent does not match expected parent');
    }
    await this.writeWithExactParent(boundedTarget, data, mode, boundedExpectedParent);
  }

  private async writeWithExistingContainment(target: string, data: string | Buffer, mode: number): Promise<void> {
    await this.runGuestCommand([
      'sh', '-c',
      [
        'set -eu',
        'umask 077',
        'parent=$(realpath "$(dirname "$1")")',
        'case "$parent" in "$4"|"$4"/*) ;; *) exit 73;; esac',
        '[ ! -L "$1" ]',
        'next="$parent/.$(basename "$1").next-$3"',
        'cleanup() { rm -f -- "$next"; }',
        'trap cleanup EXIT',
        'cat > "$next"',
        'chmod "$2" "$next"',
        'mv -f -- "$next" "$1"',
        'trap - EXIT',
      ].join('; '),
      'sulla-guest-write', target, mode.toString(8), crypto.randomUUID(), this.runtimeRoot,
    ], data);
  }

  private async writeWithExactParent(target: string, data: string | Buffer, mode: number, expectedParent: string): Promise<void> {
    await this.runGuestCommand([
      'sh', '-c',
      [
        'set -eu',
        'umask 077',
        'parent=$(realpath "$(dirname "$1")")',
        'case "$parent" in "$3"|"$3"/*) ;; *) exit 73;; esac',
        '[ "$parent" = "$4" ]',
        'cd "$parent"',
        'current=$(pwd -P)',
        'case "$current" in "$3"|"$3"/*) ;; *) exit 73;; esac',
        '[ "$current" = "$4" ]',
        'name=$(basename "$1")',
        '[ ! -L "$name" ] && [ ! -d "$name" ]',
        'next=$(mktemp ./.sulla-write.XXXXXXXX)',
        'cleanup() { rm -f -- "$next"; }',
        'trap cleanup EXIT',
        'cat > "$next"',
        'chmod "$2" "$next"',
        'mv -f -- "$next" "$name"',
        'trap - EXIT',
      ].join('; '),
      'sulla-guest-write-exact-parent', target, mode.toString(8), this.runtimeRoot, expectedParent,
    ], data);
  }

  private assertGuestPath(candidate: string, roots: readonly string[]): string {
    const resolved = path.posix.resolve(candidate);
    if (!roots.some(root => resolved === path.posix.resolve(root) || resolved.startsWith(path.posix.resolve(root) + '/'))) {
      throw new Error('Guest runtime path escaped its trusted root');
    }
    return resolved;
  }
}
