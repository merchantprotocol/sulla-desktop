// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { DependencyReclaimSkippedPath } from './AgentDependencyReclaimTypes';

/** What one run of the reclaim script reported. */
export interface DependencyReclaimScriptReport {
  busyProcesses:    string[];
  /** `R`: a heavy dir was written after the idle cutoff; nothing was deleted. */
  recentActivity:   boolean;
  /** Newest write (epoch seconds) across the heavy dirs; 0 when there were none. */
  newestActivitySec: number;
  removed:          Array<{ path: string; bytes: number }>;
  skipped:          DependencyReclaimSkippedPath[];
  unavailable:      boolean;
  errors:           string[];
}

/**
 * POSIX sh (dash/busybox/bash) script that finds and deletes git-ignored dependency and build
 * output directories under one workspace root. Safety rules, in order:
 *  1. Busy guard (`$3 = 1`, container mode; `$4` is the proc root, `/proc` in production): any npm/pnpm/yarn/bun/pip/uv/cargo/go/tsc/vitest/
 *     jest/vite/webpack/make process in the container (argv0, or the script an interpreter runs)
 *     aborts the whole run before anything is looked at.
 *  2. Only directories (never symlinks) with a heavy name, found without crossing filesystems and
 *     never inside `.git`; nested heavy dirs are covered by their outer one.
 *  3. Inside a git work tree (looked up no higher than the workspace root): `git check-ignore` must
 *     say the dir is ignored AND `git ls-files` must list nothing tracked under it. A repo whose git
 *     fails, or a repo with no git binary, keeps the dir. Outside any repo only node_modules,
 *     .pnpm-store and a .venv/venv holding pyvenv.cfg are removed; every other name (dist, build,
 *     out, target, .next, .cache, coverage, ...) is kept because it may be work.
 *  4. A dir that holds a `.git` (a nested checkout) or a mount point is kept.
 *  5. With an idle cutoff (`$2` epoch seconds, `0` = none), the newest write across all heavy dirs
 *     (dir + first two levels, .vite/.vitest/.cache markers, sibling lockfiles) must be at or
 *     before it, or nothing is deleted. Package files keep their tarball mtimes, so only
 *     directory/marker/lockfile times are trusted as activity.
 * Output lines (tab separated): B pid cmd | U | E msg | S path reason | R newest | N newest |
 * D path kb | P path kb (partially removed).
 */
export class DependencyReclaimShellScript {
  static readonly PROCESS_NAME = 'sulla-deps-reclaim';

  /** Heavy directory names that may be removed when git says they are ignored. */
  static readonly HEAVY_NAMES = [
    'node_modules', '.pnpm-store', '.venv', 'venv', 'target', 'dist', 'build',
    '.next', '.nuxt', '.turbo', '.cache', 'coverage', 'out',
  ] as const;

  /** Unambiguous dependency dirs that may also be removed outside any repo. */
  static readonly CACHE_NAMES = ['node_modules', '.pnpm-store'] as const;

  /** Python virtualenvs: removable outside a repo only when they hold `pyvenv.cfg`. */
  static readonly VENV_NAMES = ['.venv', 'venv'] as const;

  /** Lockfiles beside a heavy dir; installs rewrite them, so their mtime is install evidence. */
  static readonly LOCKFILES = [
    'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb',
    'Cargo.lock', 'poetry.lock', 'uv.lock', 'go.sum', 'requirements.txt',
  ] as const;

  /** Process names (argv0, or argv1 of node/python, or the -m module) that mean install/test/build. */
  static readonly BUSY_COMMANDS = [
    'npm', 'npm-cli.js', 'npx', 'npx-cli.js', 'pnpm', 'pnpm.cjs', 'pnpm.js', 'pnpx', 'yarn', 'yarn.js', 'yarn.cjs',
    'bun', 'bunx', 'pip', 'pip3', 'uv', 'uvx', 'poetry', 'cargo', 'rustc', 'go', 'tsc', 'vitest', 'vitest.mjs',
    'jest', 'jest.js', 'vite', 'vite.js', 'webpack', 'webpack.js', 'make', 'gmake', 'gradle', 'mvn',
  ] as const;

  readonly script: string;

  constructor() {
    const names = DependencyReclaimShellScript.HEAVY_NAMES.map(name => `-name '${ name }'`).join(' -o ');
    const caches = DependencyReclaimShellScript.CACHE_NAMES.join('|');
    const venvs = DependencyReclaimShellScript.VENV_NAMES.join('|');
    const lockfiles = DependencyReclaimShellScript.LOCKFILES.join(' ');
    const busy = DependencyReclaimShellScript.BUSY_COMMANDS.join('|');
    this.script = [
      'set -u',
      'root=$1; cutoff=$2; busycheck=$3; procroot=${4:-/proc}',
      'export GIT_OPTIONAL_LOCKS=0 GIT_TERMINAL_PROMPT=0 LC_ALL=C',
      'nl=\'',
      '\'',
      'hasgit=0; command -v git >/dev/null 2>&1 && hasgit=1',
      'g() { git -c safe.directory="*" -c core.fsmonitor=false "$@"; }',
      'case "$root" in /?*) ;; *) printf "E\\troot must be an absolute path below /\\n"; exit 0;; esac',
      'if [ "$busycheck" = 1 ]; then',
      '  busy=0',
      '  for p in "$procroot"/[0-9]*; do',
      '    pid=${p##*/}',
      '    [ "$pid" = "$$" ] && continue',
      '    [ -r "$p/cmdline" ] || continue',
      '    a0=; a1=; a2=',
      '    { IFS= read -r a0; IFS= read -r a1; IFS= read -r a2; } <<SULLA_EOF',
      '$(tr "\\000" "\\n" < "$p/cmdline" 2>/dev/null | head -n 3)',
      'SULLA_EOF',
      '    n=${a0##*/}',
      '    case "$n" in node|nodejs|python|python3|python3.[0-9]*|sh|bash|dash|ash) if [ "$a1" = -m ]; then n=${a2##*/}; else n=${a1##*/}; fi;; esac',
      `    case "$n" in ${ busy }) busy=1; printf "B\\t%s\\t%.160s %.160s\\n" "$pid" "$a0" "$a1";; esac`,
      '  done',
      '  [ "$busy" = 0 ] || exit 0',
      'fi',
      '[ -d "$root" ] && [ ! -L "$root" ] || { printf "U\\n"; exit 0; }',
      // Never looks above the workspace root: a repo there is not ours to judge.
      'gitancestor() { a=$1; while :; do [ -e "$a/.git" ] && return 0; [ "$a" = "$root" ] && return 1; case "$a" in "$root"/*) ;; *) return 1;; esac; a=$(dirname "$a"); done; }',
      `newestof() { { find "$1" -maxdepth 2 -exec stat -c %Y {} + 2>/dev/null; for c in .vite .vitest .cache; do [ -d "$1/$c" ] && find "$1/$c" -maxdepth 4 -exec stat -c %Y {} + 2>/dev/null; done; for l in ${ lockfiles }; do [ -f "$2/$l" ] && stat -c %Y "$2/$l" 2>/dev/null; done; } | sort -n | tail -n 1; }`,
      `list=$(find "$root" -xdev -name .git -prune -o -type d \\( ${ names } \\) -print -prune 2>/dev/null)`,
      'newest=0; elig=',
      'while IFS= read -r d; do',
      '  [ -n "$d" ] || continue',
      '  [ -d "$d" ] && [ ! -L "$d" ] || continue',
      '  case "$d" in "$root"/*) ;; *) continue;; esac',
      '  parent=$(dirname "$d"); base=${d##*/}',
      '  m=$(newestof "$d" "$parent"); [ -n "$m" ] && [ "$m" -gt "$newest" ] && newest=$m',
      '  if gitancestor "$parent"; then',
      '    [ "$hasgit" = 1 ] || { printf "S\\t%s\\tgit-unavailable\\n" "$d"; continue; }',
      '    top=$(g -C "$parent" rev-parse --show-toplevel 2>/dev/null) && [ -n "$top" ] || { printf "S\\t%s\\tgit-error\\n" "$d"; continue; }',
      '    g -C "$parent" check-ignore -q -- "$d" 2>/dev/null || { printf "S\\t%s\\tnot-ignored\\n" "$d"; continue; }',
      '    tracked=$(g -C "$top" ls-files -- "$d" 2>/dev/null) || { printf "S\\t%s\\tgit-error\\n" "$d"; continue; }',
      '    [ -z "$tracked" ] || { printf "S\\t%s\\ttracked-files\\n" "$d"; continue; }',
      '  else',
      `    case "$base" in ${ caches }) ;; ${ venvs }) [ -f "$d/pyvenv.cfg" ] || { printf "S\\t%s\\toutside-repo\\n" "$d"; continue; };; *) printf "S\\t%s\\toutside-repo\\n" "$d"; continue;; esac`,
      '  fi',
      '  [ -z "$(find "$d" -xdev -name .git -print 2>/dev/null | head -n 1)" ] || { printf "S\\t%s\\tnested-repo\\n" "$d"; continue; }',
      '  if [ -r /proc/self/mountinfo ] && awk \'{print $5}\' /proc/self/mountinfo | grep -qF "$d/"; then printf "S\\t%s\\tmount-point\\n" "$d"; continue; fi',
      '  elig="$elig$d$nl"',
      'done <<SULLA_EOF',
      '$list',
      'SULLA_EOF',
      'if [ "$cutoff" != 0 ] && [ "$newest" -gt "$cutoff" ]; then printf "R\\t%s\\n" "$newest"; exit 0; fi',
      'printf "N\\t%s\\n" "$newest"',
      'while IFS= read -r d; do',
      '  [ -n "$d" ] || continue',
      '  kb=$(du -sk "$d" 2>/dev/null | cut -f1); kb=${kb:-0}',
      '  if rm -rf -- "$d" 2>/dev/null && [ ! -e "$d" ]; then printf "D\\t%s\\t%s\\n" "$d" "$kb"',
      '  else left=$(du -sk "$d" 2>/dev/null | cut -f1); left=${left:-0}; printf "P\\t%s\\t%s\\n" "$d" "$((kb - left))"; fi',
      'done <<SULLA_EOF',
      '$elig',
      'SULLA_EOF',
    ].join('\n');
  }

  /** argv for `docker exec <c> ...` or a VM command: bounded by `timeout` when the image has it. */
  argv(root: string, idleCutoffSec: number, busyCheck: boolean, budgetSeconds: number, procRoot = '/proc'): string[] {
    const name = DependencyReclaimShellScript.PROCESS_NAME;
    const args = '"$3" "$4" "$5" "$6"';
    const wrapper = `if command -v timeout >/dev/null 2>&1; then exec timeout "$1" sh -c "$2" ${ name } ${ args }; else exec sh -c "$2" ${ name } ${ args }; fi`;
    return ['sh', '-c', wrapper, `${ name }-wrapper`,
      String(Math.max(1, Math.floor(budgetSeconds))), this.script, root, String(Math.max(0, Math.floor(idleCutoffSec))), busyCheck ? '1' : '0', procRoot];
  }

  parse(stdout: string): DependencyReclaimScriptReport {
    const report: DependencyReclaimScriptReport = {
      busyProcesses: [], recentActivity: false, newestActivitySec: 0, removed: [], skipped: [], unavailable: false, errors: [],
    };
    for (const line of stdout.split('\n')) {
      const [kind, ...rest] = line.split('\t');
      switch (kind) {
      case 'B': report.busyProcesses.push(`${ rest[0] } ${ rest.slice(1).join(' ') }`.trim()); break;
      case 'U': report.unavailable = true; break;
      case 'E': report.errors.push(rest.join(' ')); break;
      case 'R': report.recentActivity = true; report.newestActivitySec = this.integer(rest[0]); break;
      case 'N': report.newestActivitySec = this.integer(rest[0]); break;
      case 'S': if (rest.length >= 2) report.skipped.push({ path: rest.slice(0, -1).join('\t'), reason: rest[rest.length - 1] }); break;
      case 'D':
      case 'P': if (rest.length >= 2) report.removed.push({ path: rest.slice(0, -1).join('\t'), bytes: this.integer(rest[rest.length - 1]) * 1024 }); break;
      default: break;
      }
    }
    return report;
  }

  private integer(value: string | undefined): number {
    const parsed = Number.parseInt((value ?? '').trim(), 10);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
  }
}
