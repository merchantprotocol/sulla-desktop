// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import path from 'path';

import { ShellCommandSegmenter } from './ShellCommandSegmenter';
import { DefaultVmCodeWorkRules, type VmCodeWorkRule } from './VmCodeWorkRules';

export const VM_CODE_WORK_REFUSAL = 'Code work doesn\'t go in the Sulla VM. Clone the repo into your own container workspace (your working directory), install dependencies there, and push with git or the Sulla GitHub tools. /mnt/worktrees is retired for agent code work.';

/** Roots agents may no longer create checkouts or dependency trees under. */
export const DEFAULT_VM_CODE_GUARDED_ROOTS: readonly string[] = ['/mnt/worktrees'];

export interface VmCodeWorkGuardConfig {
  /** Absolute directories that agent code work must not write into. Empty disables the guard. */
  readonly guardedRoots: readonly string[];
  /** Blocked command families. */
  readonly rules: readonly VmCodeWorkRule[];
}

export type VmCodeWorkVerdict =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly action: string; readonly path: string; readonly message: string };

/** Decides whether an agent's VM command would create code work under a guarded root. */
export interface VmCodeWorkGuardPort {
  /** `stdin` is inspected too when the command is a shell reading its script from stdin. */
  inspect(command: string, cwd?: string, stdin?: string): VmCodeWorkVerdict;
}

/**
 * Refuses agent checkouts, worktrees and dependency installs under the
 * guarded VM roots. It only inspects the command text: anything it cannot
 * resolve statically (variables, `~`, unknown working directory) is allowed,
 * because blocking a read-only or ops command by mistake is worse than
 * letting an unusual spelling through. Cleanup (`rm`, `du`, `df`, `ls`,
 * `docker`, `fstrim`) is never matched by any rule.
 */
export class VmCodeWorkGuard implements VmCodeWorkGuardPort {
  private readonly roots: readonly string[];

  constructor(
    private readonly config: VmCodeWorkGuardConfig = { guardedRoots: DEFAULT_VM_CODE_GUARDED_ROOTS, rules: new DefaultVmCodeWorkRules().create() },
    private readonly segmenter: ShellCommandSegmenter = new ShellCommandSegmenter(),
  ) {
    this.roots = config.guardedRoots
      .filter(root => typeof root === 'string' && root.startsWith('/'))
      .map(root => path.posix.normalize(root).replace(/\/+$/, '') || '/');
  }

  /** Builds the guard, honouring the `SULLA_VM_CODE_GUARD=off` emergency override. */
  static fromEnvironment(env: NodeJS.ProcessEnv = process.env): VmCodeWorkGuard {
    const off = /^(off|0|false|disabled?)$/i.test(String(env.SULLA_VM_CODE_GUARD ?? '').trim());

    return new VmCodeWorkGuard({
      guardedRoots: off ? [] : DEFAULT_VM_CODE_GUARDED_ROOTS,
      rules:        new DefaultVmCodeWorkRules().create(),
    });
  }

  inspect(command: string, cwd?: string, stdin?: string): VmCodeWorkVerdict {
    if (!this.roots.length) return { allowed: true };
    return this.inspectScript(command, this.staticDirectory(cwd, undefined), 0, stdin);
  }

  private inspectScript(script: string, startCwd: string | undefined, depth: number, stdin?: string): VmCodeWorkVerdict {
    let cwd = startCwd;

    for (const segment of this.segmenter.segment(script)) {
      const words = this.stripPrefixes(segment.words);
      if (!words.length) continue;

      if (words[0] === 'cd' || words[0] === 'pushd') {
        const dest = words.slice(1).find(word => !word.startsWith('-') || word === '-');
        cwd = dest ? this.staticDirectory(dest, cwd) : undefined;
        continue;
      }

      const nested = this.nestedShellScript(words) ?? (this.readsScriptFromStdin(words) ? stdin : undefined);
      if (nested !== undefined && depth < 3) {
        const verdict = this.inspectScript(nested, cwd, depth + 1);
        if (!verdict.allowed) return verdict;
        continue;
      }

      for (const rule of this.config.rules) {
        const match = rule.match(words);
        if (!match) continue;
        const base = match.cwdOverride !== undefined ? this.staticDirectory(match.cwdOverride, cwd) : cwd;
        for (const target of match.targets) {
          const resolved = this.staticDirectory(target, base);
          if (resolved && this.isGuarded(resolved)) {
            return { allowed: false, action: match.action, path: resolved, message: VM_CODE_WORK_REFUSAL };
          }
        }
      }
    }

    return { allowed: true };
  }

  /** Drops env assignments and transparent wrappers such as `sudo`, `env`, `nohup`, `time`. */
  private stripPrefixes(words: readonly string[]): readonly string[] {
    let i = 0;
    for (;;) {
      const word = words[i];
      if (word === undefined) break;
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
        i++;
      } else if (word === 'sudo' || word === 'doas') {
        i++;
        while (words[i]?.startsWith('-')) i += ['-u', '-g', '-C', '-D', '-h', '-p', '-U', '-r', '-t'].includes(words[i]) ? 2 : 1;
      } else if (word === 'env') {
        i++;
        while (words[i]?.startsWith('-')) i += ['-u', '-C', '--chdir', '--unset', '-S'].includes(words[i]) ? 2 : 1;
      } else if (word === 'nohup' || word === 'time' || word === 'command' || word === 'exec' || word === 'nice' || word === 'stdbuf') {
        i++;
        while (words[i]?.startsWith('-')) i++;
      } else {
        break;
      }
    }

    return words.slice(i);
  }

  /** The script of `sh -c '…'`, `bash -lc '…'` and similar, when present. */
  private nestedShellScript(words: readonly string[]): string | undefined {
    if (!this.isShell(words[0])) return undefined;
    for (let i = 1; i < words.length; i++) {
      const word = words[i];
      if (!word.startsWith('-') || word.startsWith('--')) {
        if (word.startsWith('--')) continue;
        return undefined;
      }
      if (word.slice(1).includes('c')) return words[i + 1];
    }

    return undefined;
  }

  /** `bash`, `sh -s`, `bash -x`: a shell with no script operand runs stdin. */
  private readsScriptFromStdin(words: readonly string[]): boolean {
    return this.isShell(words[0]) && words.slice(1).every(word => word.startsWith('-'));
  }

  private isShell(word: string): boolean {
    return /^(?:\/(?:usr\/)?bin\/)?(?:sh|bash|zsh|dash|ash)$/.test(word);
  }

  /**
   * Resolves a path written in the command. Returns undefined when it cannot
   * be known statically. A variable after an absolute literal prefix keeps that
   * prefix, so `/mnt/worktrees/$NAME` still resolves under the root.
   */
  private staticDirectory(value: string | undefined, cwd: string | undefined): string | undefined {
    if (value === undefined || value === '' || value === '-' || value.startsWith('~')) return undefined;
    const dynamicAt = value.search(/[$`*?[]/);
    let literal = value;
    if (dynamicAt === 0) return undefined; // `$HOME/x`, `$(pwd)`: could be anywhere
    if (dynamicAt > 0) {
      const slash = value.lastIndexOf('/', dynamicAt);
      // `name$X` is still a relative entry inside cwd.
      literal = slash < 0 ? '.' : value.slice(0, slash + 1);
    }
    if (literal.startsWith('/')) return path.posix.normalize(literal);
    if (cwd === undefined) return undefined;

    return path.posix.resolve(cwd, literal);
  }

  private isGuarded(resolved: string): boolean {
    const normalized = resolved.replace(/\/+$/, '') || '/';

    return this.roots.some(root => normalized === root || normalized.startsWith(`${ root }/`));
  }
}
