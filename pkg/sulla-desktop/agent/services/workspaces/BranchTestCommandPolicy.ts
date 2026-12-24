// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BranchTestCommandRefusedError } from './SharedWorkspaceErrors';

/**
 * Refuses run_branch_tests commands that write to the tree they run in. The
 * command runs in the writer's live worktree when it has one (and against the
 * shared node_modules either way), so a package install or a snapshot update
 * would change the worker's branch or the packages every agent shares.
 * A best-effort guard over the command text, not a sandbox: the runner still
 * reports `worktreeChanged` for anything that slips through.
 */
export class BranchTestCommandPolicy {
  /** Package-manager subcommands that install, add, remove or relink packages. */
  static readonly INSTALL_SUBCOMMANDS: readonly string[] = Object.freeze([
    'install', 'i', 'ci', 'add', 'remove', 'rm', 'uninstall', 'un', 'up', 'update', 'upgrade', 'link', 'unlink', 'dedupe', 'rebuild', 'import',
  ]);

  static readonly PACKAGE_MANAGERS: readonly string[] = Object.freeze(['npm', 'yarn', 'pnpm', 'bun']);

  /** Flags that rewrite snapshot files (vitest/jest `-u`, `--update`, `--updateSnapshot`, `--update-snapshots`). */
  static readonly SNAPSHOT_FLAG = /^(?:-u|--update|--updateSnapshot|--update-snapshots?|--snapshot-update)(?:=.*)?$/;

  /** Throws BranchTestCommandRefusedError when `command` would install packages or update snapshots. */
  assertReadOnly(command: string): void {
    for (const segment of this.segments(command)) {
      const words = this.words(segment);
      const reason = this.refusal(words);
      if (reason) throw new BranchTestCommandRefusedError(command, reason);
    }
  }

  private refusal(words: string[]): string | null {
    if (words.length === 0) return null;
    const [tool, sub] = words;
    if (tool === 'corepack') return 'corepack changes the package manager installation';
    if (BranchTestCommandPolicy.PACKAGE_MANAGERS.includes(tool)) {
      // A bare `yarn` / `pnpm` (or with only flags) installs.
      if ((tool === 'yarn' || tool === 'pnpm' || tool === 'bun') && (sub === undefined || sub.startsWith('-'))) return `bare "${ tool }" installs packages`;
      if (sub !== undefined && BranchTestCommandPolicy.INSTALL_SUBCOMMANDS.includes(sub)) return `"${ tool } ${ sub }" changes installed packages`;
    }
    if ((tool === 'pip' || tool === 'pip3') && sub === 'install') return `"${ tool } install" changes installed packages`;
    const flag = words.find(word => BranchTestCommandPolicy.SNAPSHOT_FLAG.test(word));
    if (flag) return `"${ flag }" updates snapshot files`;
    return null;
  }

  /** Splits on shell command separators (`;`, `&&`, `||`, `|`, `&`, newlines). */
  private segments(command: string): string[] {
    return command.split(/&&|\|\||[;|&\n]/).map(part => part.trim()).filter(Boolean);
  }

  /** Words of one segment, quotes stripped, leading `VAR=value` assignments and `env`/`npx`/`exec` wrappers skipped. */
  private words(segment: string): string[] {
    const words = segment.split(/\s+/).map(word => word.replace(/^['"]|['"]$/g, '')).filter(Boolean);
    while (words.length > 0 && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]) || ['env', 'exec', 'command', 'npx', 'sudo'].includes(words[0]))) words.shift();
    return words;
  }
}
