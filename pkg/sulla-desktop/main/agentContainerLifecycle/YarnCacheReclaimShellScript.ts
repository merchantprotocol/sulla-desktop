// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import path from 'node:path';

/** Narrow, process-aware cleanup for Yarn 1's disposable download cache. */
export class YarnCacheReclaimShellScript {
  static readonly CACHE_PATH = '/tmp/.cache/yarn';
  static readonly PROCESS_NAME = 'sulla-yarn-cache-reclaim';

  readonly script: string;

  constructor(
    private readonly cachePath = YarnCacheReclaimShellScript.CACHE_PATH,
    private readonly procRoot = '/proc',
  ) {
    if (!this.isSafePath(cachePath) || !this.isSafePath(procRoot)) throw new Error('Yarn cache reclaim paths must be normalized absolute paths');
    this.script = [
    'set -u',
    'cd / 2>/dev/null || :',
    `cache='${ cachePath }'`,
    `procroot='${ procRoot }'`,
    'for p in "$procroot"/[0-9]*; do',
    '  [ -r "$p/cmdline" ] || continue',
    '  cmd=$(tr "\\000" " " < "$p/cmdline" 2>/dev/null) || continue',
    `  case "$cmd" in *${ YarnCacheReclaimShellScript.PROCESS_NAME }*) continue;; esac`,
    '  oldifs=$IFS; IFS=" "; set -f; set -- $cmd; set +f; IFS=$oldifs',
    '  [ "$#" -gt 0 ] || continue',
    '  program=${1##*/}',
    '  busy=0',
    '  case "$program" in npm|npm-cli.js|npx|npx-cli.js|yarn|yarn.js|yarn.cjs|pnpm|pnpm.cjs|pnpm.js) busy=1;; esac',
    '  case "$program" in node|nodejs)',
    '    shift',
    '    for arg do',
    '      base=${arg##*/}',
    '      case "$base" in npm-cli.js|npx-cli.js|yarn.js|yarn.cjs|pnpm.cjs|pnpm.js) busy=1;; esac',
    '      case "$arg" in install|i|ci|add|upgrade|update|rebuild|link) busy=1;; esac',
    '    done;;',
    '  esac',
    '  if [ "$busy" = 1 ]; then printf "B\\t%s\\n" "$program"; exit 0; fi',
    'done',
    '[ -d "$cache" ] && [ ! -L "$cache" ] || { printf "U\\n"; exit 0; }',
    'kb=$(du -sk "$cache" 2>/dev/null | cut -f1) || { printf "E\\tdu-failed\\n"; exit 0; }',
    'case "$kb" in ""|*[!0-9]*) printf "E\\tinvalid-size\\n"; exit 0;; esac',
    'rm -rf -- "$cache" 2>/dev/null || { printf "E\\tremove-failed\\n"; exit 0; }',
    '[ ! -e "$cache" ] && [ ! -L "$cache" ] || { printf "E\\tcache-remains\\n"; exit 0; }',
    'printf "D\\t%s\\n" "$kb"',
    ].join('\n');
  }

  argv(timeoutSeconds: number): string[] {
    const name = YarnCacheReclaimShellScript.PROCESS_NAME;
    const wrapper = `if command -v timeout >/dev/null 2>&1; then exec timeout "$1" sh -c "$2" ${ name }; else exec sh -c "$2" ${ name }; fi`;
    return ['sh', '-c', wrapper, `${ name }-wrapper`, String(Math.max(1, Math.floor(timeoutSeconds))), this.script];
  }

  parse(stdout: string): { bytesFreed: number; removed: boolean; skippedReason?: 'busy' | 'unavailable' | 'error'; detail?: string } {
    for (const line of stdout.split('\n')) {
      const [kind, value] = line.split('\t');
      if (kind === 'D' && value && /^\d+$/.test(value)) return { bytesFreed: Number(value) * 1024, removed: true };
      if (kind === 'B') return { bytesFreed: 0, removed: false, skippedReason: 'busy', detail: value };
      if (kind === 'U') return { bytesFreed: 0, removed: false, skippedReason: 'unavailable' };
      if (kind === 'E') return { bytesFreed: 0, removed: false, skippedReason: 'error', detail: value };
    }

    return { bytesFreed: 0, removed: false, skippedReason: 'error', detail: 'invalid reclaim report' };
  }

  private isSafePath(value: string): boolean {
    return value.startsWith('/') && path.posix.normalize(value) === value && value !== '/' && /^[a-zA-Z0-9_./-]+$/.test(value);
  }
}
