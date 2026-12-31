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
 * Creates and removes one session's home and tmp dirs in the guest, owned by
 * the workspace user. Paths are re-derived from the session, never taken
 * from input, and every removal is confined to `<state>/agents/sulla-wss-*`.
 */
export class SharedWorkspaceSessionDirectories {
  constructor(
    private readonly guest: WorkspaceGuestCommands,
    private readonly identity: GuestIdentityProvider,
  ) {}

  /** Idempotent. `homeIsNew` tells the launcher whether provider homes must be reset (S2 plan §1, seam 1775). */
  async prepare(session: SharedWorkspaceSession): Promise<{ homeIsNew: boolean }> {
    const { uid, gid } = await this.identity.identity();
    const out = await this.guest.run(['sh', '-c', [
      'set -eu', 'umask 077',
      'uid="$1"; gid="$2"; home="$5"',
      'new=no; [ -d "$home" ] || new=yes',
      'shift 2',
      'for d in "$@"; do [ ! -L "$d" ]; sudo install -d -m 0700 -o "$uid" -g "$gid" "$d"; done',
      'echo "$new"',
    ].join('\n'), 'sulla-wss-dirs', String(uid), String(gid),
    // The parent first: a missing one would otherwise be created root-owned by `install -d`.
    session.roots.sessionsDir, session.sessionDir, session.homeDir, `${ session.homeDir }/.claude`, `${ session.homeDir }/.codex`, session.tmpDir]);
    return { homeIsNew: out.trim().split('\n').pop() === 'yes' };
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
