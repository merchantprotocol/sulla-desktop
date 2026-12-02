// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import * as path from 'node:path';

type GuestCommand = (args: string[], input?: string | Buffer) => Promise<string>;

/** Writes one file atomically while pinning its resolved parent inside the requested trusted root. */
export class GuestRuntimeAtomicFileWriter {
  constructor(
    private readonly runGuestCommand: GuestCommand,
    private readonly trustedRoots: readonly string[],
  ) {}

  async write(target: string, data: string | Buffer, mode = 0o600, expectedParent?: string): Promise<void> {
    const boundedTarget = this.assertGuestPath(target, this.trustedRoots);
    const trustedRoot = this.trustedRoots.map(root => path.posix.resolve(root))
      .find(root => boundedTarget === root || boundedTarget.startsWith(root + '/'));
    if (!trustedRoot) throw new Error('Guest file path has no trusted root');
    if (!Number.isInteger(mode) || mode < 0 || mode > 0o777) throw new Error('Invalid guest file mode');
    const boundedExpectedParent = expectedParent === undefined
      ? ''
      : this.assertGuestPath(expectedParent, [trustedRoot]);
    if (boundedExpectedParent && path.posix.dirname(boundedTarget) !== boundedExpectedParent) {
      throw new Error('Guest file parent does not match expected parent');
    }
    await this.runGuestCommand([
      'sh', '-c',
      [
        'set -eu',
        'umask 077',
        'parent=$(realpath "$(dirname "$1")")',
        'case "$parent" in "$3"|"$3"/*) ;; *) exit 73;; esac',
        '[ -z "$4" ] || [ "$parent" = "$4" ]',
        'cd "$parent"',
        'current=$(pwd -P)',
        'case "$current" in "$3"|"$3"/*) ;; *) exit 73;; esac',
        '[ -z "$4" ] || [ "$current" = "$4" ]',
        'name=$(basename "$1")',
        '[ ! -L "$name" ] && [ ! -d "$name" ]',
        'next=$(mktemp ./.sulla-write.XXXXXXXX)',
        'trap "rm -f -- $next" EXIT',
        'cat > "$next"',
        'chmod "$2" "$next"',
        'mv -f -- "$next" "$name"',
        'trap - EXIT',
      ].join('; '),
      'sulla-guest-write', boundedTarget, mode.toString(8), trustedRoot, boundedExpectedParent,
    ], data);
  }

  private assertGuestPath(candidate: string, roots: readonly string[]): string {
    const resolved = path.posix.resolve(candidate);
    if (!roots.some(root => resolved === root || resolved.startsWith(path.posix.resolve(root) + '/'))) {
      throw new Error('Guest runtime path escaped its trusted root');
    }
    return resolved;
  }
}
