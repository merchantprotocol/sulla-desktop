// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import * as path from 'node:path';

import { AgentSessionDirectory } from '../AgentSessionDirectory';
import { GUEST_PROVIDER_FILES_ROOT } from '../GuestRuntimeTransport';

import type { SharedWorkspaceLayout } from './SharedWorkspaceLayout';
import type { GuestIdentityProvider, WorkspaceGuestCommands } from './SharedWorkspaceTypes';

/** Guest tmpfs root of every agent secret dir (per-agent sandboxes use `<root>/<container>-<jti>`). */
export const AGENT_SECRETS_ROOT = '/dev/shm/sulla-agent-secrets';
/** In-container mount of a workspace's secret parent; each session's dir is a direct child. */
export const SHARED_WORKSPACE_SECRETS_MOUNT = AgentSessionDirectory.SHARED_ROOT;
/** In-container mount of a workspace's provider-files parent; each session's dir is a direct child. */
export const SHARED_WORKSPACE_PROVIDER_FILES_MOUNT = '/run/sulla-provider-files-ws';
/** Virtual per-session pod id prefix. Never `sulla-agent-`: per-agent cleanup paths match that. */
export const SHARED_WORKSPACE_SESSION_PREFIX = 'sulla-wss-';

/**
 * The per-workspace parents that hold every session's secrets, provider files
 * and homes. The secret and provider-files parents are bind-mounted read-only
 * into the workspace container once, at create; a session that joins later
 * only adds a child dir, which the bind shows without a re-create.
 *
 * Both guest parents sit under a `ws-<slug>/` dir, so the launcher's
 * per-agent sweeps (`container-*`, `file-*`, depth-2 secret files) never
 * match a session dir (S2 plan §2.3b/§2.3c).
 */
export class SharedWorkspaceSessionRoots {
  private constructor(private readonly layout: SharedWorkspaceLayout) {}

  static forLayout(layout: SharedWorkspaceLayout): SharedWorkspaceSessionRoots {
    return new SharedWorkspaceSessionRoots(layout);
  }

  get secretsParent(): string { return `${ AGENT_SECRETS_ROOT }/ws-${ this.layout.slug }` }
  get providerFilesParent(): string { return `${ GUEST_PROVIDER_FILES_ROOT }/ws-${ this.layout.slug }` }
  /** Inside the workspace root bind, so homes are at the same path in the guest and the container. */
  get sessionsDir(): string { return `${ this.layout.stateDir }/agents` }

  /** `--volume` args for the workspace container (read-only; the guest writes, the provider reads). */
  bindArgs(): string[] {
    return [
      '--volume', `${ this.secretsParent }:${ SHARED_WORKSPACE_SECRETS_MOUNT }:ro`,
      '--volume', `${ this.providerFilesParent }:${ SHARED_WORKSPACE_PROVIDER_FILES_MOUNT }:ro`,
    ];
  }
}

/** A session id parsed back into the job task that owns it. */
export interface SharedWorkspaceSessionOwner {
  jobId:     string;
  taskIndex: number;
  /** Writer-lease holder id: `<jobId>#<taskIndex>`. */
  holderId:  string;
}

/**
 * Formats and parses session ids: `sulla-wss-<jobId>-<taskIndex>`.
 *
 * Job ids are limited to `[A-Za-z0-9_-]` (no `.`), so `.` can separate a
 * session id from a per-lifecycle suffix (`<sessionId>.<jti>` secret dirs,
 * `<sessionId>.XXXXXXXX` provider-file dirs) and a sweeper can always map a
 * leftover dir back to its owner. Everything stays inside the
 * `[A-Za-z0-9_.-]` charset the lease and CLI secret-dir checks accept.
 */
export class SharedWorkspaceSessionId {
  private static readonly JOB_ID = /^[A-Za-z0-9_-]{1,120}$/;
  private static readonly SESSION = /^sulla-wss-([A-Za-z0-9_-]{1,120})-(\d{1,6})$/;

  static format(jobId: string, taskIndex: number): string {
    if (!SharedWorkspaceSessionId.JOB_ID.test(jobId)) throw new Error(`Job id not usable for a shared workspace session: ${ jobId }`);
    if (!Number.isSafeInteger(taskIndex) || taskIndex < 0 || taskIndex > 999_999) throw new Error(`Invalid task index for a shared workspace session: ${ taskIndex }`);
    return `${ SHARED_WORKSPACE_SESSION_PREFIX }${ jobId }-${ taskIndex }`;
  }

  /** Accepts a bare session id or a `<sessionId>.<suffix>` dir name. `null` for anything else. */
  static parse(name: string): SharedWorkspaceSessionOwner | null {
    const sessionId = name.split('.', 1)[0];
    const match = SharedWorkspaceSessionId.SESSION.exec(sessionId);
    if (!match) return null;
    const taskIndex = Number(match[2]);
    return { jobId: match[1], taskIndex, holderId: `${ match[1] }#${ taskIndex }` };
  }
}

/**
 * One agent's session inside a shared workspace container: its virtual pod
 * id, its writer-lease holder id, and every path it owns. Pure: nothing is
 * created here (see SharedWorkspaceSessionDirectories).
 */
export class SharedWorkspaceSession {
  readonly sessionId: string;
  readonly holderId: string;
  readonly roots: SharedWorkspaceSessionRoots;

  private constructor(readonly layout: SharedWorkspaceLayout, readonly jobId: string, readonly taskIndex: number) {
    this.sessionId = SharedWorkspaceSessionId.format(jobId, taskIndex);
    this.holderId = `${ jobId }#${ taskIndex }`;
    this.roots = SharedWorkspaceSessionRoots.forLayout(layout);
  }

  static for(layout: SharedWorkspaceLayout, jobId: string, taskIndex: number): SharedWorkspaceSession {
    return new SharedWorkspaceSession(layout, jobId, taskIndex);
  }

  /** The container the session's commands run in (physical); `sessionId` is the logical pod id. */
  get containerName(): string { return this.layout.containerName }
  get sessionDir(): string { return `${ this.roots.sessionsDir }/${ this.sessionId }` }
  get homeDir(): string { return `${ this.sessionDir }/home` }
  get tmpDir(): string { return `${ this.sessionDir }/tmp` }

  /** Prefix for this session's provider-file dir under the workspace provider-files parent. */
  get providerFilesPrefix(): string { return `${ this.sessionId }.` }

  /** `<sessionId>.<jti>`: one per lifecycle, so a relaunch never reuses a revoked lease dir. */
  secretDirName(capabilityJti: string): string {
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(capabilityJti)) throw new Error('Invalid capability id for a session secret dir');
    return `${ this.sessionId }.${ capabilityJti }`;
  }

  /** Guest path the launcher provisions secrets and lease files into. */
  secretGuestDir(capabilityJti: string): string {
    return `${ this.roots.secretsParent }/${ this.secretDirName(capabilityJti) }`;
  }

  /** The same dir as the session's processes see it; the value of `SULLA_AGENT_SESSION_DIR`. */
  secretMountPath(capabilityJti: string): string {
    return `${ SHARED_WORKSPACE_SECRETS_MOUNT }/${ this.secretDirName(capabilityJti) }`;
  }
}

/** Inputs for one session's per-exec environment. */
export interface SharedWorkspaceSessionEnvironmentInput {
  secretMountPath: string;
  provider:        string;
  model?:          string | null;
  /** The egress env the launcher computed (proxy URLs, CA path); merged last. */
  egressEnv?:      Record<string, string>;
}

/**
 * Builds the env each `docker exec` of a session passes, so N agents in one
 * container get N homes, temp dirs and secret dirs (S2 plan §2.8).
 *
 * `runtimeBase` is the per-agent runtime env
 * (`AgentContainerWorkspacePolicy.runtimeEnvironment()`); its `/home/sulla`
 * and `/tmp` paths are moved into the session's home and tmp. Keys the
 * shared package store sets at container create are dropped, so every
 * session keeps using the one shared store.
 */
export class SharedWorkspaceSessionEnvironment {
  private static readonly KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
  private static readonly SANDBOX_HOME = '/home/sulla';
  private static readonly SANDBOX_TMP = '/tmp';

  constructor(
    private readonly runtimeBase: Record<string, string>,
    private readonly sharedStoreEnv: Record<string, string>,
    private readonly toolApi: { host: string; url: string } = { host: 'sulla_tools', url: 'http://sulla_tools:3000' },
  ) {}

  build(session: SharedWorkspaceSession, input: SharedWorkspaceSessionEnvironmentInput): Record<string, string> {
    const env: Record<string, string> = {};
    // npm reads `npm_config_*` case-insensitively, so `NPM_CONFIG_CACHE` would shadow the store's `npm_config_cache`.
    const storeKeys = new Set(Object.keys(this.sharedStoreEnv).map(key => key.toLowerCase()));
    for (const [key, value] of Object.entries(this.runtimeBase)) {
      if (storeKeys.has(key.toLowerCase())) continue;
      env[key] = this.relocate(session, value);
    }
    Object.assign(env, {
      HOME:                    session.homeDir,
      CLAUDE_CONFIG_DIR:       `${ session.homeDir }/.claude`,
      CODEX_HOME:              `${ session.homeDir }/.codex`,
      TMPDIR:                  session.tmpDir,
      TMP:                     session.tmpDir,
      TEMP:                    session.tmpDir,
      CLAUDE_CODE_TMPDIR:      session.tmpDir,
      ...AgentSessionDirectory.environment(input.secretMountPath),
      SULLA_AGENT_PROVIDER:    input.provider,
      SULLA_AGENT_MODEL:       input.model ?? '',
      SULLA_AGENT_MODE:        'transport',
      SULLA_HOST:              this.toolApi.host,
      SULLA_TOOL_API_URL:      this.toolApi.url,
      ...(input.egressEnv ?? {}),
    });
    for (const [key, value] of Object.entries(env)) this.assertEntry(key, value);
    return env;
  }

  private relocate(session: SharedWorkspaceSession, value: string): string {
    const { SANDBOX_HOME, SANDBOX_TMP } = SharedWorkspaceSessionEnvironment;
    if (value === SANDBOX_HOME || value.startsWith(`${ SANDBOX_HOME }/`)) return `${ session.homeDir }${ value.slice(SANDBOX_HOME.length) }`;
    if (value === SANDBOX_TMP || value.startsWith(`${ SANDBOX_TMP }/`)) return `${ session.tmpDir }${ value.slice(SANDBOX_TMP.length) }`;
    return value;
  }

  /** Values go to `docker exec --env K=V`: no secrets here (tokens stay in files), and nothing that breaks a line. */
  private assertEntry(key: string, value: string): void {
    if (!SharedWorkspaceSessionEnvironment.KEY.test(key)) throw new Error(`Invalid session env name ${ key }`);
    if (/[\0\r\n]/.test(value)) throw new Error(`Invalid session env value for ${ key }`);
  }
}

/**
 * Creates and removes one session's home and tmp dirs in the guest. Each
 * session gets a stable uid; only its own home and lease dirs are owner-only.
 * Paths are re-derived from the session, never taken from input, and every
 * removal is confined to `<state>/agents/sulla-wss-*`.
 */
export class SharedWorkspaceSessionDirectories {
  private static readonly SESSION_UID_MIN = 10_000;
  private static readonly SESSION_UID_MAX = 59_999;

  constructor(
    private readonly guest: WorkspaceGuestCommands,
    private readonly identity: GuestIdentityProvider,
  ) {}

  /** Idempotent: each session gets a stable, distinct kernel uid across wakes. */
  async prepare(session: SharedWorkspaceSession, worktreePath: string): Promise<{ homeIsNew: boolean; identity: { uid: number; gid: number } }> {
    const base = await this.identity.identity();
    const worktree = path.posix.resolve(worktreePath);
    if (path.posix.dirname(worktree) !== session.layout.worktreesDir || !/^[A-Za-z0-9_.-]+$/.test(path.posix.basename(worktree))) {
      throw new Error('Invalid shared-workspace session worktree');
    }

    const script = [
      'set -eu', 'umask 077',
      'base_uid="$1"; gid="$2"; session_id="$3"; sessions="$4"; secrets="$5"; provider_files="$6"',
      'workspace_root="$7"; state="$8"; worktrees="$9"; worktree="${10}"; container="${11}"',
      'case "$session_id" in sulla-wss-[A-Za-z0-9_-]*) ;; *) exit 73 ;; esac',
      '[ ! -L "$workspace_root" ] && [ ! -L "$state" ] && [ ! -L "$worktree" ] && [ ! -L "$sessions" ] && [ ! -L "$secrets" ] && [ ! -L "$provider_files" ] && [ -d "$worktree" ]',
      'session_dir="$sessions/$session_id"; home="$session_dir/home"',
      '[ ! -L "$session_dir" ] && [ ! -L "$home" ] && [ ! -L "$home/.claude" ] && [ ! -L "$home/.codex" ] && [ ! -L "$home/.gemini" ] && [ ! -L "$session_dir/tmp" ]',
      'new=no; [ -d "$home" ] || new=yes',
      // The parent is deliberately not listable or writable by a session. It can traverse only to its own 0700 child.
      'install -d -m 0711 -o 0 -g 0 "$secrets" "$sessions"',
      'chown 0:0 "$secrets" "$sessions"; chmod 0711 "$secrets" "$sessions"',
      // The trusted guest publisher creates provider files as the base uid;
      // keep that parent writable by it but traversable by session uids.
      'install -d -m 0711 -o "$base_uid" -g "$gid" "$provider_files"',
      'chown "$base_uid:$gid" "$provider_files"; chmod 0711 "$provider_files"',
      'install -d -m 0710 -o "$base_uid" -g "$gid" "$workspace_root" "$state"',
      'chown "$base_uid:$gid" "$workspace_root" "$state"',
      'chmod 0710 "$workspace_root" "$state"',
      'chmod 0710 "$worktrees"',
      'container_passwd=$(docker exec "$container" cat /etc/passwd)',
      'active_uids=$(docker exec "$container" sh -c '\''for status in /proc/[0-9]*/status; do [ -r "$status" ] || continue; sed -n "s/^Uid:[[:space:]]*\\([0-9][0-9]*\\).*/\\1/p" "$status"; done'\'')',
      'exec 9>>"$secrets/.session-uid-lock"; chmod 0600 "$secrets/.session-uid-lock"; flock -x 9',
      'uid_taken() {',
      '  candidate="$1"; allow_current="${2:-no}"',
      '  [ "$candidate" != "$base_uid" ] || return 0',
      '  if printf "%s\\n" "$container_passwd" | awk -F: -v uid="$candidate" '\''$3 == uid { found=1 } END { exit !found }'\''; then return 0; fi',
      '  if awk -F: -v uid="$candidate" '\''$3 == uid { found=1 } END { exit !found }'\'' /etc/passwd; then return 0; fi',
      '  if [ "$allow_current" != yes ] && printf "%s\\n" "$active_uids" | grep -qx "$candidate"; then return 0; fi',
      '  for entry in "$sessions"/sulla-wss-* "$secrets"/*; do',
      '    [ -e "$entry" ] || continue',
      '    [ "$entry" = "$session_dir" ] && continue',
      '    case "$entry" in "$secrets/$session_id".*) continue ;; esac',
      '    [ "$(stat -c %u "$entry")" = "$candidate" ] && return 0',
      '  done',
      '  return 1',
      '}',
      'session_uid=""',
      'if [ -d "$session_dir" ]; then',
      '  existing_uid=$(stat -c %u "$session_dir")',
      `  if [ "$existing_uid" -ge "${ SharedWorkspaceSessionDirectories.SESSION_UID_MIN }" ] && [ "$existing_uid" -le "${ SharedWorkspaceSessionDirectories.SESSION_UID_MAX }" ] && ! uid_taken "$existing_uid" yes; then session_uid="$existing_uid"; fi`,
      'fi',
      'candidate=' + SharedWorkspaceSessionDirectories.SESSION_UID_MIN,
      `while [ -z "$session_uid" ] && [ "$candidate" -le "${ SharedWorkspaceSessionDirectories.SESSION_UID_MAX }" ]; do`,
      '  if ! uid_taken "$candidate"; then session_uid="$candidate"; fi',
      '  candidate=$((candidate + 1))',
      'done',
      '[ -n "$session_uid" ] || { echo "No shared-workspace session uid is available" >&2; exit 73; }',
      // Probe the exact Docker exec identity before assigning any lease to it; unsupported user namespaces fail closed.
      'docker exec --user "$session_uid:$gid" "$container" /bin/true',
      'install -d -m 0700 -o "$session_uid" -g "$gid" "$session_dir" "$home" "$home/.claude" "$home/.codex" "$home/.gemini" "$session_dir/tmp"',
      'find "$session_dir" -exec chown -h "$session_uid:$gid" {} +',
      'find "$session_dir" -type d -exec chmod 0700 {} +',
      // The worktree uid is session-specific; the shared workspace group preserves existing git-manager access.
      'find "$worktree" -exec chown -h "$session_uid:$gid" {} +',
      'find "$worktree" -type d -exec chmod 2770 {} +',
      'find "$worktree" -type f -exec chmod g+rw {} +',
      // Git metadata is shared by worktrees. Enable group writes once, then Git keeps future metadata group-writable.
      'permissions_marker="$state/.session-uid-git-permissions-v1"',
      'if [ ! -e "$permissions_marker" ]; then',
      '  docker exec --user 0:0 "$container" sh -c '\''set -eu; main="$1"; gid="$2"; base_uid="$3"; lock="$4"; exec 9>"$lock"; flock -x 9; git_dir=$(git -C "$main" rev-parse --git-common-dir); case "$git_dir" in /*) ;; *) git_dir="$main/$git_dir" ;; esac; case "$git_dir" in "$main/.git") ;; *) exit 73 ;; esac; [ -d "$git_dir" ] && [ ! -L "$git_dir" ]; find "$git_dir" -exec chgrp -h "$gid" {} +; find "$git_dir" -type d -exec chmod 2770 {} +; find "$git_dir" -type f -exec chmod g+rw {} +; git config --file "$git_dir/config" core.sharedRepository group; chown "$base_uid:$gid" "$git_dir/config"; chmod 0660 "$git_dir/config"'\'' sulla-wss-git-permissions "$workspace_root/main" "$gid" "$base_uid" "$state/git.lock"',
      '  install -m 0600 -o 0 -g 0 /dev/null "$permissions_marker"',
      'fi',
      // Previously created lease dirs for this holder are upgraded too; unrelated holders remain inaccessible.
      'for old_secret in "$secrets/$session_id".*; do [ -d "$old_secret" ] || continue; [ ! -L "$old_secret" ]; find "$old_secret" -exec chown -h "$session_uid:$gid" {} +; chmod 0700 "$old_secret"; done',
      'printf "%s %s\\n" "$new" "$session_uid"',
    ].join('\n');
    const out = await this.guest.run([
      'sudo', 'sh', '-c', script, 'sulla-wss-dirs', String(base.uid), String(base.gid), session.sessionId,
      session.roots.sessionsDir, session.roots.secretsParent, session.roots.providerFilesParent,
      session.layout.root, session.layout.stateDir, session.layout.worktreesDir, worktree, session.containerName,
    ], undefined, 5 * 60_000);
    const result = /^(yes|no) ([0-9]+)$/.exec(out.trim().split('\n').pop() ?? '');
    const uid = Number(result?.[2]);
    if (!result || !Number.isSafeInteger(uid) || uid < SharedWorkspaceSessionDirectories.SESSION_UID_MIN || uid > SharedWorkspaceSessionDirectories.SESSION_UID_MAX) {
      throw new Error('Shared-workspace session uid allocation returned an invalid result');
    }
    return { homeIsNew: result[1] === 'yes', identity: { uid, gid: base.gid } };
  }

  async remove(session: SharedWorkspaceSession): Promise<void> {
    await this.removeSessionDir(session.roots.sessionsDir, path.posix.basename(session.sessionDir));
  }

  /** Also used by the sweeper for leftovers of dead holders; `name` must be a session id. */
  async removeSessionDir(sessionsDir: string, name: string): Promise<void> {
    if (!SharedWorkspaceSessionId.parse(name) || name.includes('.')) throw new Error(`Refusing to remove an unexpected session dir: ${ name }`);
    await this.guest.run(['sh', '-c',
      'set -eu; d="$1/$2"; [ -L "$d" ] && exit 73; [ -e "$d" ] || exit 0; sudo rm -rf -- "$d"',
      'sulla-wss-rm', sessionsDir, name]);
  }
}
