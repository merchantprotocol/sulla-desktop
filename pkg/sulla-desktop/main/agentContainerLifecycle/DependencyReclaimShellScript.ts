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
 *  1. Busy guard (`$3 = 1`, container mode; `$4` is the proc root, `/proc` in production). Any
 *     process in the container counts as busy when it shows EVIDENCE of using the workspace. The
 *     scan (`busyscan`) runs before anything is looked at AND again immediately before every
 *     rename in step 7; a busy result prints the B lines and ends the run, so dirs already deleted
 *     stay deleted and nothing further is renamed. Evidence is:
 *       - its cwd (/proc/<pid>/cwd) is the workspace root or below it (PID 1, the container's
 *         own entry command started in the workdir, is exempt from this one signal), or
 *       - it holds an open fd (ls -l /proc/<pid>/fd) on a path inside a heavy dir of the root, or
 *       - by name (second signal, for processes whose /proc entries we cannot read): argv0, the
 *         script an interpreter (node/python/bun/deno/sh) runs with flag args skipped, a
 *         `python -m` module, `node --test`, or the npm package a node_modules script belongs to
 *         is in BUSY_COMMANDS.
 *     Exempt: this script's own processes (any argv equal to PROCESS_NAME; the script `cd /`s
 *     first so the helpers it spawns sit outside the root) and the agent's own provider CLI
 *     (PROVIDER_CLI_NAMES by argv0 or script name, or a script inside PROVIDER_CLI_PACKAGES).
 *     The provider CLI always runs with its cwd in the workspace while the agent is idle, so
 *     counting it would keep C1 from ever firing; the commands it spawns are judged on their own.
 *  2. Leftover `.sulla-reclaim-*` dirs from a run that was cut off are deleted first.
 *  3. Only directories (never symlinks) with a heavy name, found without crossing filesystems and
 *     never inside `.git`; nested heavy dirs are covered by their outer one.
 *  4. Inside a git work tree (looked up no higher than the workspace root): `git check-ignore` must
 *     say the dir is ignored AND `git ls-files` must list nothing tracked under it. A repo whose git
 *     fails, or a repo with no git binary, keeps the dir. Outside any repo only node_modules,
 *     .pnpm-store and a .venv/venv holding pyvenv.cfg are removed; every other name (dist, build,
 *     out, target, .next, .cache, coverage, ...) is kept because it may be work.
 *  5. A dir that holds a `.git` (a nested checkout), that is a mount point, or that has a mount
 *     below it is kept. Mount points come from field 5 of <proc>/self/mountinfo, unescaped
 *     (\040 etc.), matched exactly or as a prefix.
 *  6. With an idle cutoff (`$2` epoch seconds, `0` = none), the newest write across all heavy dirs
 *     (dir + first two levels, .vite/.vitest/.cache markers, sibling lockfiles) must be at or
 *     before it, or nothing is deleted. Package files keep their tarball mtimes, so only
 *     directory/marker/lockfile times are trusted as activity.
 *  7. Right before each rename the busy scan (container mode) and that dir's own idle cutoff are
 *     re-checked; a dir written after the cutoff since the scan is kept as `became-active`.
 *     Each dir is then renamed to `<parent>/.sulla-reclaim-<rand>` (atomic, the commit point),
 *     then the renamed dir is deleted. A run killed by its time budget therefore leaves either the
 *     whole dir (with its package-manager marker such as node_modules/.package-lock.json or
 *     .modules.yaml) or nothing at the original path, never a half-emptied dir that a later
 *     `npm install` would trust. A dir that cannot be renamed is kept, never emptied in place.
 * Output lines (tab separated): B pid why | U | E msg | S path reason | R newest | N newest |
 * D path kb | P path kb (renamed, partially deleted) | L leftover kb.
 * B lines can follow D/P/L lines when an install starts mid-run; the bytes already freed count.
 */
export class DependencyReclaimShellScript {
  static readonly PROCESS_NAME = 'sulla-deps-reclaim';

  /** Prefix of a dir that was renamed away and is being (or failed to be) deleted. */
  static readonly RECLAIM_PREFIX = '.sulla-reclaim-';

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

  /** Process names (argv0, interpreter script, -m module or npm package) that mean install/test/build. */
  static readonly BUSY_COMMANDS = [
    'npm', 'npm-cli.js', 'npx', 'npx-cli.js', 'pnpm', 'pnpm.cjs', 'pnpm.js', 'pnpx', 'yarn', 'yarn.js', 'yarn.cjs',
    'bun', 'bunx', 'deno', 'pip', 'pip3', 'uv', 'uvx', 'poetry', 'pytest', 'py.test', 'cargo', 'rustc', 'go',
    'tsc', 'tsx', 'ts-node', 'vitest', 'vitest.mjs', 'jest', 'jest.js', 'vite', 'vite.js', 'webpack', 'webpack.js',
    'playwright', 'next', 'nest', 'esbuild', 'rollup', 'turbo', 'nx', 'node-test',
    'make', 'gmake', 'gradle', 'mvn', 'java', 'dotnet', 'bundle', 'rake',
  ] as const;

  /** The agent's own provider CLIs: never busy, or an idle agent would block C1 forever. */
  static readonly PROVIDER_CLI_NAMES = ['claude', 'codex', 'codex-*', 'gemini', 'opencode', 'cursor-agent', 'antigravity'] as const;

  /** npm packages that hold the provider CLIs when they run as `node <pkg>/cli.js`. */
  static readonly PROVIDER_CLI_PACKAGES = ['@anthropic-ai/claude-code', '@openai/codex', '@google/gemini-cli'] as const;

  readonly script: string;

  constructor() {
    const names = DependencyReclaimShellScript.HEAVY_NAMES.map(name => `-name '${ name }'`).join(' -o ');
    const heavyPaths = DependencyReclaimShellScript.HEAVY_NAMES.map(name => `*/${ name }/*`).join('|');
    const caches = DependencyReclaimShellScript.CACHE_NAMES.join('|');
    const venvs = DependencyReclaimShellScript.VENV_NAMES.join('|');
    const lockfiles = DependencyReclaimShellScript.LOCKFILES.join(' ');
    const busy = DependencyReclaimShellScript.BUSY_COMMANDS.join('|');
    const providers = DependencyReclaimShellScript.PROVIDER_CLI_NAMES.join('|');
    const providerPackages = DependencyReclaimShellScript.PROVIDER_CLI_PACKAGES.map(pkg => `*/node_modules/${ pkg }/*`).join('|');
    const self = DependencyReclaimShellScript.PROCESS_NAME;
    const prefix = DependencyReclaimShellScript.RECLAIM_PREFIX;
    this.script = [
      'set -u',
      'root=$1; cutoff=$2; busycheck=$3; procroot=${4:-/proc}',
      'export GIT_OPTIONAL_LOCKS=0 GIT_TERMINAL_PROMPT=0 LC_ALL=C',
      'nl=\'',
      '\'',
      // Our own helpers then never have a cwd inside the root.
      'cd / 2>/dev/null || :',
      'hasgit=0; command -v git >/dev/null 2>&1 && hasgit=1',
      'g() { git -c safe.directory="*" -c core.fsmonitor=false "$@"; }',
      `isbusyname() { case "$1" in ${ busy }) return 0;; esac; return 1; }`,
      `isprovider() { case "$1" in ${ providers }) return 0;; esac; return 1; }`,
      `heavypath() { case "/$1/" in ${ heavyPaths }) return 0;; esac; return 1; }`,
      String.raw`ismount() { [ -r "$procroot/self/mountinfo" ] || return 1; SULLA_D=$1 awk 'function un(s) { gsub(/\\040/, " ", s); gsub(/\\011/, "\t", s); gsub(/\\012/, "\n", s); gsub(/\\134/, "\\\\", s); return s } BEGIN { d = ENVIRON["SULLA_D"]; f = 1 } { m = un($5); if (m == d || index(m, d "/") == 1) f = 0 } END { exit f }' "$procroot/self/mountinfo"; }`,
      'case "$root" in /?*) ;; *) printf "E\\troot must be an absolute path below /\\n"; exit 0;; esac',
      // Busy scan as a function: run once up front and again right before every rename.
      'busyscan() {',
      '  busy=0',
      '  for p in "$procroot"/[0-9]*; do',
      '    pid=${p##*/}',
      '    [ "$pid" = "$$" ] && continue',
      '    [ -r "$p/cmdline" ] || continue',
      '    args=$(tr "\\000" "\\n" < "$p/cmdline" 2>/dev/null | head -n 64)',
      '    [ -n "$args" ] || continue',
      `    case "\${nl}\${args}\${nl}" in *"\${nl}${ self }\${nl}"*|*"\${nl}${ self }-wrapper\${nl}"*) continue;; esac`,
      '    oldifs=$IFS; IFS=$nl; set -f; set -- $args; set +f; IFS=$oldifs',
      '    a0=${1:-}; b0=${a0##*/}; s=; n=',
      '    case "$b0" in node|nodejs|python|python[0-9]*|pypy*|sh|bash|dash|ash|zsh|bun|deno)',
      '      shift',
      '      while [ $# -gt 0 ]; do',
      '        case "$1" in',
      '          --test|--test=*) n=node-test; break;;',
      '          -m) n=${2:-}; break;;',
      '          -c|-e|--eval|-p|--print) n="<inline>"; break;;',
      '          -r|--require|--import|--loader|--experimental-loader|-C|--conditions|-W|-X) shift; [ $# -gt 0 ] && shift;;',
      '          -*) shift;;',
      '          *) s=$1; n=${1##*/}; break;;',
      '        esac',
      '      done;;',
      '    esac',
      `    case "$s" in ${ providerPackages }) continue;; esac`,
      '    isprovider "$b0" && continue',
      '    [ -n "$n" ] && isprovider "$n" && continue',
      '    p1=; p2=',
      '    case "$s" in */node_modules/*) r=${s##*node_modules/}; p1=${r%%/*}; case "$p1" in @*) r=${r#*/}; p2=${r%%/*}; p1=${p1#@};; esac;; esac',
      '    why=',
      '    if isbusyname "$b0" || { [ -n "$n" ] && isbusyname "$n"; } || { [ -n "$p1" ] && isbusyname "$p1"; } || { [ -n "$p2" ] && isbusyname "$p2"; }; then why=command; fi',
      '    if [ -z "$why" ] && [ "$pid" != 1 ]; then c=$(readlink "$p/cwd" 2>/dev/null) || c=; case "$c" in "$root"|"$root"/*) why="cwd $c";; esac; fi',
      '    if [ -z "$why" ]; then',
      '      fds=$(ls -l "$p/fd/" 2>/dev/null | sed -n "s/.* -> //p")',
      '      while IFS= read -r t; do',
      '        case "$t" in "$root"/*) heavypath "${t#"$root"/}" && { why="open $t"; break; };; esac',
      '      done <<SULLA_EOF',
      '$fds',
      'SULLA_EOF',
      '    fi',
      '    [ -n "$why" ] || continue',
      '    busy=1; printf "B\\t%s\\t%.200s: %.160s %.160s\\n" "$pid" "$why" "$a0" "$s"',
      '  done',
      '  [ "$busy" = 0 ]',
      '}',
      'if [ "$busycheck" = 1 ]; then busyscan || exit 0; fi',
      '[ -d "$root" ] && [ ! -L "$root" ] || { printf "U\\n"; exit 0; }',
      // Dirs a cut-off run already renamed away: deleting them is always safe.
      `left=$(find "$root" -xdev -name .git -prune -o -type d -name '${ prefix }*' -print -prune 2>/dev/null)`,
      'while IFS= read -r d; do',
      '  [ -n "$d" ] && [ -d "$d" ] && [ ! -L "$d" ] || continue',
      '  case "$d" in "$root"/*) ;; *) continue;; esac',
      '  kb=$(du -sk "$d" 2>/dev/null | cut -f1); kb=${kb:-0}',
      '  rm -rf -- "$d" 2>/dev/null',
      '  lk=0; [ -e "$d" ] && { lk=$(du -sk "$d" 2>/dev/null | cut -f1); lk=${lk:-0}; }',
      '  printf "L\\t%s\\t%s\\n" "$d" "$((kb - lk))"',
      'done <<SULLA_EOF',
      '$left',
      'SULLA_EOF',
      // Never looks above the workspace root: a repo there is not ours to judge.
      'gitancestor() { a=$1; while :; do [ -e "$a/.git" ] && return 0; [ "$a" = "$root" ] && return 1; case "$a" in "$root"/*) ;; *) return 1;; esac; a=$(dirname "$a"); done; }',
      `newestof() { { find "$1" -maxdepth 2 -exec stat -c %Y {} + 2>/dev/null; for c in .vite .vitest .cache; do [ -d "$1/$c" ] && find "$1/$c" -maxdepth 4 -exec stat -c %Y {} + 2>/dev/null; done; for l in ${ lockfiles }; do [ -f "$2/$l" ] && stat -c %Y "$2/$l" 2>/dev/null; done; } | sort -n | tail -n 1; }`,
      `list=$(find "$root" -xdev \\( -name .git -o -name '${ prefix }*' \\) -prune -o -type d \\( ${ names } \\) -print -prune 2>/dev/null)`,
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
      '  if ismount "$d"; then printf "S\\t%s\\tmount-point\\n" "$d"; continue; fi',
      '  elig="$elig$d$nl"',
      'done <<SULLA_EOF',
      '$list',
      'SULLA_EOF',
      'if [ "$cutoff" != 0 ] && [ "$newest" -gt "$cutoff" ]; then printf "R\\t%s\\n" "$newest"; exit 0; fi',
      'printf "N\\t%s\\n" "$newest"',
      'i=0',
      'while IFS= read -r d; do',
      '  [ -n "$d" ] || continue',
      '  i=$((i + 1))',
      '  kb=$(du -sk "$d" 2>/dev/null | cut -f1); kb=${kb:-0}',
      '  rnd=$(od -An -N6 -tx1 /dev/urandom 2>/dev/null | tr -d " \\n")',
      `  tmp="$(dirname "$d")/${ prefix }$$-$i\${rnd:+-$rnd}"`,
      // Re-checked right before each rename: an install may have started while earlier dirs were
      // scanned or deleted. Dirs already deleted stay deleted; nothing further is renamed.
      '  if [ "$cutoff" != 0 ]; then m=$(newestof "$d" "$(dirname "$d")"); if [ -n "$m" ] && [ "$m" -gt "$cutoff" ]; then printf "S\\t%s\\tbecame-active\\n" "$d"; continue; fi; fi',
      '  if [ "$busycheck" = 1 ]; then busyscan || exit 0; fi',
      // The rename is the commit point; a dir that will not rename is kept whole.
      '  if [ -e "$tmp" ] || [ -L "$tmp" ] || ! mv -- "$d" "$tmp" 2>/dev/null; then printf "S\\t%s\\trename-failed\\n" "$d"; continue; fi',
      '  rm -rf -- "$tmp" 2>/dev/null',
      '  if [ ! -e "$tmp" ]; then printf "D\\t%s\\t%s\\n" "$d" "$kb"',
      '  else lk=$(du -sk "$tmp" 2>/dev/null | cut -f1); lk=${lk:-0}; printf "P\\t%s\\t%s\\n" "$d" "$((kb - lk))"; fi',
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
      case 'P':
      case 'L': if (rest.length >= 2) report.removed.push({ path: rest.slice(0, -1).join('\t'), bytes: this.integer(rest[rest.length - 1]) * 1024 }); break;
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
