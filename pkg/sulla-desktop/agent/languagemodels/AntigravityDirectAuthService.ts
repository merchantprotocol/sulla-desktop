// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import * as childProcess from 'node:child_process';
import crypto from 'node:crypto';

import { ANTIGRAVITY_CONTAINER_GEMINI_DIR } from './antigravityCliConfig';

import type { ProviderCliBridgeLease } from '../../vault-broker';
import { GUEST_CONVERSATIONS_ROOT } from '../services/GuestRuntimeTransport';
import { sullaRuntimeDirectory } from '@pkg/backend/sullaRuntime/artifacts';
import paths from '@pkg/utils/paths';

const ANTIGRAVITY_DIRECT_UPSTREAM = 'https://daily-cloudcode-pa.googleapis.com';
const TOKEN_SUBPATH = 'antigravity-cli/antigravity-oauth-token';
const SETTINGS_SUBPATH = 'antigravity-cli/settings.json';
const GUEST_EXEC_TIMEOUT_MS = 15_000;

export type GuestShellRunner = (script: string, args?: readonly string[], timeoutMs?: number) => Promise<string>;

export interface AntigravityDirectLeaseOptions {
  /** Persistent guest path mounted at /home/sulla/.gemini, when this container persists conversation state. */
  antigravityHome?: string;
  signal?:          AbortSignal;
}

export interface AntigravityContainerHomeOptions {
  homeDirectory: string;
  /** Numeric uid:gid for a shared-workspace session. */
  user:          string;
}

/**
 * Manages Option 2a direct container auth for unmodified `agy acp`:
 * - Never runs an HTTP/MITM OAuth bridge or reads OAuth tokens into Electron.
 * - Syncs the VM-owned `antigravity-oauth-token` directly inside the VM into the
 *   container's per-conversation `.gemini` directory so `agy` talks natively to Google.
 * - Scrubs copied token files when a container closes, disconnects, or switches accounts.
 */
export class AntigravityDirectAuthService {
  constructor(private readonly execGuest: GuestShellRunner = AntigravityDirectAuthService.defaultExecGuest) {}

  private static defaultExecGuest(script: string, args: readonly string[] = [], timeoutMs = GUEST_EXEC_TIMEOUT_MS): Promise<string> {
    return new Promise((resolve, reject) => {
      const proc = childProcess.spawn(paths.sullaRuntime, ['exec', '--', 'sh', '-c', script, 'sulla-antigravity-auth', ...args], {
        env: { ...process.env, TERM: 'dumb', SULLA_RUNTIME_DIR: sullaRuntimeDirectory() },
      });
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => {
        try { proc.kill('SIGKILL') } catch { /* already exited */ }
        reject(new Error('Timed out syncing Antigravity auth inside the Sulla runtime.'));
      }, timeoutMs);
      timer.unref?.();
      proc.stdout.on('data', chunk => { stdout += chunk.toString('utf8') });
      proc.stderr.on('data', chunk => { stderr += chunk.toString('utf8') });
      proc.on('error', err => { clearTimeout(timer); reject(err) });
      proc.on('close', code => {
        clearTimeout(timer);
        if (code === 0) resolve(stdout);
        else reject(new Error(stderr.trim() || `Antigravity auth sync exited with code ${ code }`));
      });
    });
  }

  /**
   * Create a direct-auth container lease (no local HTTP proxy, no synthetic capability token).
   * On close, removes any copied token from persistent conversation storage while preserving
   * `conversations/` so `session/load` resume continues to work on the next wake.
   */
  createLease(options: AntigravityDirectLeaseOptions = {}): ProviderCliBridgeLease {
    if (options.signal?.aborted) throw new Error('Antigravity container auth aborted before start');
    const opaqueConfigRef = crypto.randomUUID();
    const lifetime = new AbortController();
    const onAbort = () => lifetime.abort();
    options.signal?.addEventListener('abort', onAbort, { once: true });

    let closed = false;
    const close = async(): Promise<void> => {
      if (closed) return;
      closed = true;
      lifetime.abort();
      options.signal?.removeEventListener('abort', onAbort);
      if (options.antigravityHome) {
        await this.scrubPersistentHomeToken(options.antigravityHome).catch(() => {});
      }
    };

    return {
      config: {
        opaqueConfigRef,
        baseUrl:     ANTIGRAVITY_DIRECT_UPSTREAM,
        environment: Object.freeze({}),
      },
      signal: lifetime.signal,
      revoke: () => lifetime.abort(),
      close,
    };
  }

  /**
   * Copy the VM-owned `antigravity-oauth-token` directly inside the VM into the running
   * container's default or session-private `.gemini/antigravity-cli/` (only if missing/empty
   * so active refreshes are preserved) and deny native `read_file` on that exact directory.
   * The token bytes never leave the VM into Electron.
   */
  async syncContainerHome(containerName: string, session?: AntigravityContainerHomeOptions): Promise<void> {
    if (!/^[A-Za-z0-9_.-]+$/.test(containerName)) {
      throw new Error('Invalid Antigravity container name.');
    }
    if (session && (!/^\/[A-Za-z0-9_.\/-]+$/.test(session.homeDirectory) || session.homeDirectory.split('/').includes('..') ||
        !/^[1-9][0-9]{0,9}:[0-9]{1,10}$/.test(session.user))) {
      throw new Error('Invalid Antigravity shared-session home.');
    }
    const containerGeminiDir = session ? `${ session.homeDirectory }/.gemini` : ANTIGRAVITY_CONTAINER_GEMINI_DIR;
    const settingsPayload = JSON.stringify({ permissions: { deny: [`read_file(${ containerGeminiDir })`] } });
    const script = [
      'set -eu',
      'src="$HOME/.gemini/antigravity-cli/antigravity-oauth-token"',
      'if [ ! -r "$src" ] || [ ! -s "$src" ]; then',
      '  echo "Google Antigravity is not connected. Open the Google Antigravity integration in Sulla and sign in." >&2',
      '  exit 41',
      'fi',
      'container="$1"; settings_json="$2"; container_home="$3"; session_user="$4"; gemini_dir="$5"',
      'run_container() {',
      '  mode="$1"; shift',
      '  if [ -n "$session_user" ]; then',
      '    if [ "$mode" = interactive ]; then',
      '      docker exec --interactive --user "$session_user" --env "HOME=$container_home" "$container" "$@"',
      '    else',
      '      docker exec --user "$session_user" --env "HOME=$container_home" "$container" "$@"',
      '    fi',
      '  elif [ "$mode" = interactive ]; then',
      '    docker exec --interactive "$container" "$@"',
      '  else',
      '    docker exec "$container" "$@"',
      '  fi',
      '}',
      // Ensure settings.json has the read_file(.gemini) deny boundary without clobbering existing keys.
      `run_container interactive /bin/sh -c 'set -eu; umask 077; dir="$1/antigravity-cli"; mkdir -p "$dir"; s="$dir/settings.json"; if [ ! -s "$s" ]; then printf "%s\\n" "$2" > "$s.tmp.$$"; chmod 0600 "$s.tmp.$$"; mv "$s.tmp.$$" "$s"; fi' sulla-agy-settings "$gemini_dir" "$settings_json"`,
      // Copy the token when absent, empty, or left behind by the retired local proxy bridge so
      // upgrades from older Sulla builds migrate seamlessly while active native refreshes stay intact.
      `if run_container plain /bin/sh -c '[ -s "$1" ] && ! grep -q "sulla-brokered" "$1" 2>/dev/null' sulla-agy-token "$gemini_dir/${ TOKEN_SUBPATH }"; then exit 0; fi`,
      `run_container interactive /bin/sh -c 'set -eu; umask 077; dir="$1/antigravity-cli"; mkdir -p "$dir"; tmp="$dir/.antigravity-oauth-token.$$.tmp"; token="$dir/antigravity-oauth-token"; trap "rm -f \\"$tmp\\"" EXIT; cat > "$tmp"; chmod 0600 "$tmp"; mv "$tmp" "$token"; trap - EXIT' sulla-agy-copy "$gemini_dir" < "$src"`,
    ].join('\n');
    await this.execGuest(script, [containerName, settingsPayload, session?.homeDirectory ?? '/home/sulla', session?.user ?? '', containerGeminiDir]);
  }

  /** Remove copied token from one persistent conversation directory (preserves `conversations/`). */
  async scrubPersistentHomeToken(antigravityHome: string): Promise<void> {
    if (!antigravityHome.startsWith(`${ GUEST_CONVERSATIONS_ROOT }/`) || /[\0\r\n]/.test(antigravityHome)) {
      return;
    }
    const script = [
      'set -eu',
      'target="$1/antigravity-cli/antigravity-oauth-token"',
      'rm -f -- "$target" "$1/antigravity-cli/.antigravity-oauth-token."*.tmp 2>/dev/null || true',
    ].join('\n');
    await this.execGuest(script, [antigravityHome], 5_000);
  }

  /**
   * Purge every copied Antigravity OAuth token from retained conversation directories and
   * running agent containers. Called on disconnect and account switch.
   */
  async purgeAllContainerTokens(): Promise<void> {
    const script = [
      'set -eu',
      `root="${ GUEST_CONVERSATIONS_ROOT }"`,
      'if [ -d "$root" ]; then',
      '  find "$root" -maxdepth 5 -path "*/home/antigravity/antigravity-cli/antigravity-oauth-token*" -type f -delete 2>/dev/null || true',
      'fi',
      `for cid in $(docker ps -q --filter "label=com.sulla.workload=agent" 2>/dev/null || true); do`,
      `  docker exec "$cid" /bin/sh -c 'rm -f -- "${ ANTIGRAVITY_CONTAINER_GEMINI_DIR }/${ TOKEN_SUBPATH }" "${ ANTIGRAVITY_CONTAINER_GEMINI_DIR }/antigravity-cli/.antigravity-oauth-token."*.tmp' 2>/dev/null || true`,
      'done',
    ].join('\n');
    await this.execGuest(script, [], 15_000);
  }
}
