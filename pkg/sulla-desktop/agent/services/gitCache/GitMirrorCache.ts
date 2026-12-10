// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { withGitHubBrokerRemote } from '../../tools/github/gitBrokerTransport';
import { GitTraceSummary } from '../../tools/github/gitTraceSummary';
import type { ToolExecutionContext } from '../../tools/executionContext';
import { usesContainerVaultAuthority } from '../../../vault-broker';
import { getIntegrationService } from '../IntegrationService';
import { ensureGuestRuntimeDirectory, GUEST_RUNTIME_ROOT, runGuest } from '../GuestRuntimeTransport';
import Logging from '@pkg/utils/logging';

import { VM_GIT_CACHE_ROOT } from './GitCachePaths';

const REFRESH_INTERVAL_SECONDS = 15 * 60;
const GUEST_COMMAND_TIMEOUT_MS = 30 * 60_000;

export interface GitMirrorCacheLogger {
  info(message: string): void;
}

export type GitMirrorGuestRunner = (
  args: string[],
  input?: string | Buffer,
  timeoutMs?: number,
) => Promise<string>;

export interface GitMirrorCacheDependencies {
  runGuest?: GitMirrorGuestRunner;
  ensureCacheRoot?: () => Promise<unknown>;
  usesVaultAuthority?: () => boolean;
  getIntegrationToken?: () => Promise<string | undefined>;
  withBrokerRemote?: typeof withGitHubBrokerRemote;
  logger?: GitMirrorCacheLogger;
  cacheRoot?: string;
  refreshIntervalSeconds?: number;
  remoteUrl?: (owner: string, repo: string) => string;
}

export interface GitMirrorCachePort {
  ensure(owner: string, repo: string, context?: ToolExecutionContext): Promise<string>;
}

export interface GitMirrorMaintenanceResult {
  repository: string;
  /** `busy`: an ensure() held the mirror lock, so maintenance skipped it rather than wait. */
  status: 'repacked' | 'already-consolidated' | 'would-repack' | 'busy' | 'failed';
  bytesBefore: number;
  bytesAfter: number;
  packsBefore: number;
  /** Not refreshed for 30+ days. Never evicted: clones keep using it through alternates. */
  unusedForEvictionWindow: boolean;
}

/** Mirrors unused this long are reported, not evicted (see maintain()). */
const EVICTION_REPORT_AGE_SECONDS = 30 * 24 * 60 * 60;
/** Below this many packs a mirror is left alone; fetches add roughly one pack each. */
const MAINTENANCE_MIN_PACKS = 10;
/** Guest-side bound on one mirror's repack while it holds the mirror lock. */
const MAINTENANCE_REPACK_TIMEOUT_SECONDS = 600;
/** Lock attempts (one second apart) before maintenance skips a mirror an ensure() is using. */
const MAINTENANCE_LOCK_ATTEMPTS = 5;
const MAINTENANCE_TIMEOUT_MS = (MAINTENANCE_REPACK_TIMEOUT_SECONDS + 120) * 1_000;

/** Serializes ensures for one repository inside a service instance. VM flock below
 * extends the same guarantee across graph-bound tool instances and app processes. */
class GitMirrorCacheLock {
  private readonly tails = new Map<string, Promise<void>>();

  async run<T>(key: string, action: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>(resolve => { release = resolve; });
    this.tails.set(key, current);
    await previous;
    try {
      return await action();
    } finally {
      release();
      if (this.tails.get(key) === current) this.tails.delete(key);
    }
  }
}

/** Maintains VM-resident, token-free bare mirrors for agent clone acceleration. */
export class GitMirrorCache implements GitMirrorCachePort {
  private readonly lock = new GitMirrorCacheLock();
  private readonly guest: GitMirrorGuestRunner;
  private readonly prepareRoot: () => Promise<unknown>;
  private readonly vaultAuthority: () => boolean;
  private readonly integrationToken: () => Promise<string | undefined>;
  private readonly brokerRemote: typeof withGitHubBrokerRemote;
  private readonly logger: GitMirrorCacheLogger;
  private readonly root: string;
  private readonly refreshIntervalSeconds: number;
  private readonly remoteUrl: (owner: string, repo: string) => string;

  constructor(dependencies: GitMirrorCacheDependencies = {}) {
    this.guest = dependencies.runGuest ?? runGuest;
    this.prepareRoot = dependencies.ensureCacheRoot ?? (() => ensureGuestRuntimeDirectory(GUEST_RUNTIME_ROOT, 'git-cache'));
    this.vaultAuthority = dependencies.usesVaultAuthority ?? usesContainerVaultAuthority;
    this.integrationToken = dependencies.getIntegrationToken ?? (async() => (await getIntegrationService().getIntegrationValue('github', 'token'))?.value);
    this.brokerRemote = dependencies.withBrokerRemote ?? withGitHubBrokerRemote;
    this.logger = dependencies.logger ?? Logging.background;
    this.root = dependencies.cacheRoot ?? VM_GIT_CACHE_ROOT;
    this.refreshIntervalSeconds = dependencies.refreshIntervalSeconds ?? REFRESH_INTERVAL_SECONDS;
    this.remoteUrl = dependencies.remoteUrl ?? ((owner, repo) => `https://github.com/${ owner }/${ repo }.git`);
  }

  async ensure(owner: string, repo: string, context?: ToolExecutionContext): Promise<string> {
    const normalizedOwner = owner.trim();
    const normalizedRepo = repo.trim().replace(/\.git$/i, '');
    if (!/^[A-Za-z0-9_.-]+$/.test(normalizedOwner) || !/^[A-Za-z0-9_.-]+$/.test(normalizedRepo) || normalizedOwner === '.' || normalizedOwner === '..' || normalizedRepo === '.' || normalizedRepo === '..') {
      throw new Error('Invalid owner or repository name for Git mirror cache');
    }
    const repository = `${ normalizedOwner }/${ normalizedRepo }`;
    const mirrorPath = `${ this.root }/${ normalizedOwner }/${ normalizedRepo }.git`;

    return this.lock.run(repository, async() => {
      let outcome = 'failed';
      let reason: string | undefined;
      let token: string | undefined;
      let brokerUrl: string | undefined;
      try {
        await this.prepareRoot();
        const remote = this.remoteUrl(normalizedOwner, normalizedRepo);
        if (!await this.isFresh(normalizedOwner, normalizedRepo)) {
          if (this.vaultAuthority()) {
            await this.brokerRemote(context, remote, proxyUrl => {
              brokerUrl = proxyUrl;
              return this.guest(
                this.syncCommand(normalizedOwner, normalizedRepo, remote, 'broker'),
                proxyUrl,
                GUEST_COMMAND_TIMEOUT_MS,
              );
            });
          } else {
            token = await this.integrationToken();
            await this.guest(
              this.syncCommand(normalizedOwner, normalizedRepo, remote, token ? 'token' : 'none'),
              token,
              GUEST_COMMAND_TIMEOUT_MS,
            );
          }
        }
        outcome = 'ready';
        return mirrorPath;
      } catch (error) {
        reason = this.safeError(error, token, brokerUrl);
        throw new Error(`Git mirror ensure failed for ${ repository }: ${ reason }`);
      } finally {
        await this.logStats(repository, outcome, reason);
      }
    });
  }

  /**
   * Consolidates a mirror's packs once fetches have piled up at least
   * MAINTENANCE_MIN_PACKS of them: `git pack-refs --all` then an incremental
   * `git repack -d --geometric=2` (only small packs are rolled up, so the hold
   * is short), at the lowest CPU and I/O priority available, under the same
   * per-repo flock ensure() uses. The lock is taken without blocking (a few
   * one-second retries); when an ensure() holds it the mirror is skipped as
   * `busy`, so maintenance never queues ahead of an agent clone. The repack is
   * bounded guest-side so the lock is always released. Objects are NEVER pruned:
   * clones made with --reference-if-able (no --dissociate) borrow them through
   * objects/info/alternates, including clones inside agent container layers
   * that the VM cannot enumerate. For the same reason a mirror is never
   * evicted here; mirrors unused for 30 days are only reported.
   */
  async maintain(options: { dryRun?: boolean } = {}): Promise<GitMirrorMaintenanceResult[]> {
    const listScript = [
      'set -eu',
      'root="$1"',
      '[ -d "$root" ] && [ ! -L "$root" ] || exit 0',
      '[ "$(realpath -e -- "$root")" = "$root" ] || exit 0',
      'find "$root" -mindepth 2 -maxdepth 2 -type d -name "*.git" -printf "%P\\n"',
    ].join('\n');
    const listed = await this.guest(['sh', '-c', listScript, 'sulla-git-cache-list', this.root], undefined, 60_000);
    const results: GitMirrorMaintenanceResult[] = [];
    for (const relative of listed.split('\n').map(line => line.trim()).filter(Boolean)) {
      const match = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\.git$/.exec(relative);
      if (!match || ['.', '..'].includes(match[1]) || ['.', '..'].includes(match[2])) continue;
      const repository = `${ match[1] }/${ match[2] }`;
      await this.lock.run(repository, async() => {
        try {
          results.push(await this.maintainMirror(match[1], match[2], options.dryRun === true));
        } catch {
          results.push({ repository, status: 'failed', bytesBefore: 0, bytesAfter: 0, packsBefore: 0, unusedForEvictionWindow: false });
        }
      });
    }
    return results;
  }

  private async maintainMirror(owner: string, repo: string, dryRun: boolean): Promise<GitMirrorMaintenanceResult> {
    const inner = [
      'set -eu',
      'cache_root="$1"; owner="$2"; repo="$3"; dry="$4"; evict_age="$5"; min_packs="$6"',
      'mirror="$cache_root/$owner/$repo.git"',
      '[ -d "$mirror" ] && [ ! -L "$mirror" ] || { echo "mirror missing 0 0 0 0"; exit 0; }',
      '[ "$(realpath -e -- "$mirror")" = "$mirror" ] || { echo "mirror missing 0 0 0 0"; exit 0; }',
      'now="$(date +%s)"; last=0; marker="$mirror/sulla-cache-last-refresh"',
      'if [ -f "$marker" ]; then last="$(cat "$marker")"; fi',
      'case "$last" in ""|*[!0-9]*) last=0;; esac',
      'stale=0; if [ "$last" -gt 0 ] && [ "$((now - last))" -ge "$evict_age" ]; then stale=1; fi',
      'before="$(du -sb -- "$mirror" | awk \'{print $1}\')"',
      'packs="$(find "$mirror/objects/pack" -maxdepth 1 -type f -name "*.pack" | wc -l | tr -d "[:space:]")"',
      'if [ "$packs" -lt "$min_packs" ]; then echo "mirror consolidated $before $before $packs $stale"; exit 0; fi',
      'if [ "$dry" = 1 ]; then echo "mirror would-repack $before $before $packs $stale"; exit 0; fi',
      'low() { if command -v ionice >/dev/null 2>&1; then set -- ionice -c 2 -n 7 "$@"; fi; if command -v nice >/dev/null 2>&1; then set -- nice -n 19 "$@"; fi; "$@"; }',
      'low git -C "$mirror" -c gc.auto=0 pack-refs --all',
      // --geometric rolls whole packs together through --stdin-packs, so no object is ever dropped;
      // --keep-unreachable and gc.pruneExpire=never keep that guarantee explicit.
      'low git -C "$mirror" -c gc.auto=0 -c gc.pruneExpire=never -c maintenance.auto=false -c pack.threads=2 repack -d --geometric=2 --keep-unreachable --quiet',
      'after="$(du -sb -- "$mirror" | awk \'{print $1}\')"',
      'echo "mirror repacked $before $after $packs $stale"',
    ].join('\n');
    // Busybox flock (the VM's) has no -w: hold the lock on fd 9 with -n retries instead.
    const outer = [
      'set -eu',
      'cache_root="$1"; owner="$2"; repo="$3"; attempts="$7"; limit="$8"',
      'owner_root="$cache_root/$owner"',
      '[ -d "$owner_root" ] && [ ! -L "$owner_root" ] || { echo "mirror missing 0 0 0 0"; exit 0; }',
      'exec 9>>"$owner_root/.$repo.lock"',
      'got=0; i=0; while [ "$i" -lt "$attempts" ]; do if flock -x -n 9; then got=1; break; fi; i=$((i + 1)); sleep 1; done',
      '[ "$got" = 1 ] || { echo "mirror busy 0 0 0 0"; exit 0; }',
      `timeout "$limit" sh -c ${ shellQuote(inner) } sulla-git-cache-maintain "$@"`,
    ].join('\n');
    const output = await this.guest(
      [
        'sh', '-c', outer, 'sulla-git-cache', this.root, owner, repo, dryRun ? '1' : '0', String(EVICTION_REPORT_AGE_SECONDS),
        String(MAINTENANCE_MIN_PACKS), String(MAINTENANCE_LOCK_ATTEMPTS), String(MAINTENANCE_REPACK_TIMEOUT_SECONDS),
      ],
      undefined,
      MAINTENANCE_TIMEOUT_MS,
    );
    const parsed = /^mirror (\S+) (\d+) (\d+) (\d+) ([01])$/m.exec(output.trim());
    const repository = `${ owner }/${ repo }`;
    if (!parsed) return { repository, status: 'failed', bytesBefore: 0, bytesAfter: 0, packsBefore: 0, unusedForEvictionWindow: false };
    const status = parsed[1] === 'repacked' ? 'repacked'
      : parsed[1] === 'consolidated' ? 'already-consolidated'
        : parsed[1] === 'would-repack' ? 'would-repack'
          : parsed[1] === 'busy' ? 'busy' : 'failed';
    return {
      repository,
      status,
      bytesBefore: Number(parsed[2]),
      bytesAfter: Number(parsed[3]),
      packsBefore: Number(parsed[4]),
      unusedForEvictionWindow: parsed[5] === '1',
    };
  }

  private async isFresh(owner: string, repo: string): Promise<boolean> {
    const inner = [
      'set -eu',
      'cache_root="$1"; owner="$2"; repo="$3"; interval="$4"',
      'mirror="$cache_root/$owner/$repo.git"; marker="$mirror/sulla-cache-last-refresh"',
      'now="$(date +%s)"; last=0',
      'if [ -f "$marker" ]; then last="$(cat "$marker")"; fi',
      'case "$last" in ""|*[!0-9]*) last=0;; esac',
      'if [ -d "$mirror" ] && [ ! -L "$mirror" ] && [ "$last" -gt 0 ] && [ "$now" -ge "$last" ] && [ "$((now - last))" -lt "$interval" ]; then printf "fresh\\n"; else printf "stale\\n"; fi',
    ].join('\n');
    const outer = [
      'set -eu',
      'cache_root="$1"; owner="$2"; repo="$3"; interval="$4"',
      'owner_root="$cache_root/$owner"; mkdir -p "$owner_root"',
      `flock -x "$owner_root/.$repo.lock" sh -c ${ shellQuote(inner) } sulla-git-cache-probe "$cache_root" "$owner" "$repo" "$interval"`,
    ].join('\n');
    const result = await this.guest(['sh', '-c', outer, 'sulla-git-cache', this.root, owner, repo, String(this.refreshIntervalSeconds)], undefined, 15_000);
    return result.trim() === 'fresh';
  }

  private syncCommand(owner: string, repo: string, remote: string, authMode: 'broker' | 'token' | 'none'): string[] {
    const inner = [
      'set -eu',
      'cache_root="$1"; owner="$2"; repo="$3"; remote="$4"; interval="$5"; auth_mode="$6"',
      'owner_root="$cache_root/$owner"; mirror="$owner_root/$repo.git"; marker="$mirror/sulla-cache-last-refresh"',
      'if [ "$auth_mode" = broker ]; then proxy_url="$(cat "$SULLA_GIT_PROXY_FILE")"; export GIT_CONFIG_COUNT=1; export GIT_CONFIG_KEY_0="url.${proxy_url}.insteadOf"; export GIT_CONFIG_VALUE_0="$remote"; fi',
      'now="$(date +%s)"; last=0',
      'if [ -f "$marker" ]; then last="$(cat "$marker")"; fi',
      'case "$last" in ""|*[!0-9]*) last=0;; esac',
      'if [ -d "$mirror" ] && [ ! -L "$mirror" ] && [ "$last" -gt 0 ] && [ "$now" -ge "$last" ] && [ "$((now - last))" -lt "$interval" ]; then exit 0; fi',
      "helper='!f() { test \"$1\" = get && { printf \"username=x-access-token\\npassword=\"; cat \"$SULLA_GIT_TOKEN_FILE\"; printf \"\\n\"; }; }; f'",
      'configure_mirror() { git -C "$1" remote set-url origin "$remote"; git -C "$1" config --local gc.auto 0; git -C "$1" config --local gc.pruneExpire never; git -C "$1" config --local maintenance.auto false; [ "$(git -C "$1" config --local --get remote.origin.url)" = "$remote" ]; }',
      'if [ ! -d "$mirror" ]; then',
      '  tmp="$(mktemp -d "$owner_root/.$repo.git.tmp.XXXXXXXX")"',
      '  cleanup() { if [ -n "${tmp:-}" ] && [ -e "$tmp" ]; then rm -rf -- "$tmp"; fi; }',
      '  trap cleanup EXIT',
      '  if [ "$auth_mode" = broker ]; then GIT_TERMINAL_PROMPT=0 git -c gc.auto=0 -c gc.pruneExpire=never -c maintenance.auto=false clone --mirror "$remote" "$tmp";',
      '  elif [ "$auth_mode" = token ]; then GIT_TERMINAL_PROMPT=0 git -c credential.helper= -c credential.helper="$helper" -c gc.auto=0 -c gc.pruneExpire=never -c maintenance.auto=false clone --mirror "$remote" "$tmp";',
      '  else GIT_TERMINAL_PROMPT=0 git -c gc.auto=0 -c gc.pruneExpire=never -c maintenance.auto=false clone --mirror "$remote" "$tmp"; fi',
      '  git -C "$tmp" remote set-url origin "$remote"',
      '  configure_mirror "$tmp"',
      '  [ "$(git -C "$tmp" config --local --get remote.origin.url)" = "$remote" ]',
      '  date +%s > "$tmp/sulla-cache-last-refresh"',
      '  mv -- "$tmp" "$mirror"; tmp=""',
      'else',
      '  configure_mirror "$mirror"',
      '  if [ "$auth_mode" = broker ]; then GIT_TERMINAL_PROMPT=0 git -C "$mirror" fetch --prune origin "+refs/*:refs/*";',
      '  elif [ "$auth_mode" = token ]; then GIT_TERMINAL_PROMPT=0 git -c credential.helper= -c credential.helper="$helper" -C "$mirror" fetch --prune origin "+refs/*:refs/*";',
      '  else GIT_TERMINAL_PROMPT=0 git -C "$mirror" fetch --prune origin "+refs/*:refs/*"; fi',
      '  date +%s > "$marker.tmp.$$"; mv -- "$marker.tmp.$$" "$marker"',
      'fi',
    ].join('\n');
    const outer = [
      'set -eu',
      'cache_root="$1"; owner="$2"; repo="$3"; remote="$4"; interval="$5"; auth_mode="$6"',
      'if [ "$auth_mode" = token ] || [ "$auth_mode" = broker ]; then',
      '  umask 077; auth_dir="$(mktemp -d /dev/shm/sulla-git-cache-auth.XXXXXXXX)"',
      '  trap \'rm -rf -- "$auth_dir"\' EXIT',
      '  if [ "$auth_mode" = token ]; then export SULLA_GIT_TOKEN_FILE="$auth_dir/token"; else export SULLA_GIT_PROXY_FILE="$auth_dir/proxy"; fi',
      '  cat > "${SULLA_GIT_TOKEN_FILE:-$SULLA_GIT_PROXY_FILE}"; chmod 600 "${SULLA_GIT_TOKEN_FILE:-$SULLA_GIT_PROXY_FILE}"',
      'fi',
      'owner_root="$cache_root/$owner"; mkdir -p "$owner_root"',
      `flock -x "$owner_root/.$repo.lock" sh -c ${ shellQuote(inner) } sulla-git-cache-sync "$cache_root" "$owner" "$repo" "$remote" "$interval" "$auth_mode"`,
    ].join('\n');
    return ['sh', '-c', outer, 'sulla-git-cache', this.root, owner, repo, remote, String(this.refreshIntervalSeconds), authMode];
  }

  private async logStats(repository: string, outcome: string, reason?: string): Promise<void> {
    let mirrorCount: number | null = null;
    let mirrorBytes: number | null = null;
    try {
      const script = 'set -eu; root="$1"; count="$(find "$root" -mindepth 3 -maxdepth 3 -type f -name config -print | wc -l | tr -d "[:space:]")"; bytes="$(du -sb -- "$root" | awk "{print \\$1}")"; printf "%s %s\\n" "$count" "$bytes"';
      const output = await this.guest(['sh', '-c', script, 'sulla-git-cache-stats', this.root], undefined, 15_000);
      const [count, bytes] = output.trim().split(/\s+/).map(Number);
      if (Number.isFinite(count) && Number.isFinite(bytes)) { mirrorCount = count; mirrorBytes = bytes; }
    } catch { /* A failed VM statistics read must not change clone behavior. */ }
    try {
      this.logger.info(JSON.stringify({
        component: 'agent.git-mirror-cache', repository, outcome, mirrorCount, mirrorBytes,
        ...(reason ? { reason } : {}),
      }));
    } catch { /* Cache logging is best-effort, like the cache itself. */ }
  }

  private safeError(error: unknown, token?: string, brokerUrl?: string): string {
    let message = error instanceof Error ? error.message : String(error);
    if (token) message = message.split(token).join('[credential redacted]');
    return GitTraceSummary.redactCredentials(message, brokerUrl).slice(0, 1_000);
  }
}

function shellQuote(value: string): string {
  return `'${ value.replace(/'/g, `'"'"'`) }'`;
}
