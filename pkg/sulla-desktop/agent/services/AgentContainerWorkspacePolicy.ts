// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ContainerSpec } from '@pkg/runtime/containerRuntime';
import { AgentContainerCacheTmpfsPolicy } from './AgentContainerCacheTmpfsPolicy';
import { CONTAINER_GIT_CACHE_ROOT, VM_GIT_CACHE_ROOT } from './gitCache/GitCachePaths';
import { ensureGuestRuntimeDirectory, GUEST_RUNTIME_ROOT } from './GuestRuntimeTransport';

/** Owns the storage boundary shared by both worker-container launch paths. */
export class AgentContainerWorkspacePolicy {
  static readonly WORKSPACE_ROOT = '/workspace';
  static readonly GIT_CACHE_HOST_PATH = VM_GIT_CACHE_ROOT;
  static readonly GIT_CACHE_CONTAINER_PATH = CONTAINER_GIT_CACHE_ROOT;

  constructor(
    private readonly ensureRuntimeDirectory: typeof ensureGuestRuntimeDirectory = ensureGuestRuntimeDirectory,
    private readonly cacheTmpfs: AgentContainerCacheTmpfsPolicy = new AgentContainerCacheTmpfsPolicy(),
  ) {}

  runtimeEnvironment(): Record<string, string> {
    return {
      HOME:                '/home/sulla',
      TMPDIR:              '/tmp',
      TMP:                 '/tmp',
      TEMP:                '/tmp',
      XDG_CACHE_HOME:      AgentContainerCacheTmpfsPolicy.XDG_CACHE_PATH,
      XDG_CONFIG_HOME:     '/tmp/.config',
      npm_config_cache:    AgentContainerCacheTmpfsPolicy.NPM_CACHE_PATH,
      NPM_CONFIG_CACHE:    AgentContainerCacheTmpfsPolicy.NPM_CACHE_PATH,
      PIP_CACHE_DIR:       '/tmp/.cache/pip',
      UV_CACHE_DIR:        '/tmp/.cache/uv',
      POETRY_CACHE_DIR:    '/tmp/.cache/pypoetry',
      YARN_CACHE_FOLDER:   '/tmp/.cache/yarn',
      COREPACK_HOME:       '/tmp/.cache/corepack',
      PNPM_HOME:           '/tmp/.local/share/pnpm',
      npm_config_store_dir: '/tmp/.cache/pnpm/store',
      pnpm_config_store_dir: '/tmp/.cache/pnpm/store',
      CARGO_HOME:          '/tmp/.cargo',
      GOCACHE:             '/tmp/.cache/go-build',
      GOMODCACHE:          '/tmp/.cache/go-mod',
      DENO_DIR:            '/tmp/.cache/deno',
      GRADLE_USER_HOME:    '/tmp/.gradle',
      GEM_HOME:            '/tmp/.gem',
      BUNDLE_PATH:         '/tmp/.bundle',
      COMPOSER_CACHE_DIR:  '/tmp/.cache/composer',
      CLAUDE_CONFIG_DIR:   '/home/sulla/.claude',
      CLAUDE_CODE_TMPDIR:  '/tmp',
      CODEX_HOME:          '/home/sulla/.codex',
    };
  }

  gitCacheBind(): string {
    return `${ AgentContainerWorkspacePolicy.GIT_CACHE_HOST_PATH }:${ AgentContainerWorkspacePolicy.GIT_CACHE_CONTAINER_PATH }:ro`;
  }

  /** A bind mount's host source must exist before Docker creates the worker. */
  async createAfterGitCacheReady<T>(create: () => Promise<T>): Promise<T> {
    await this.ensureRuntimeDirectory(GUEST_RUNTIME_ROOT, 'git-cache');
    return await create();
  }

  /**
   * Applies the worker-only storage policy without changing service containers.
   * Package-manager caches go on capped tmpfs so they never reach the writable layer.
   */
  apply(spec: ContainerSpec): ContainerSpec {
    const binds = (spec.binds ?? []).filter(bind => !this.isSharedWorkspaceBind(bind));
    const gitCacheBind = this.gitCacheBind();
    if (!binds.includes(gitCacheBind)) binds.push(gitCacheBind);

    return {
      ...spec,
      autoRemove: false,
      workingDir: spec.workingDir ?? AgentContainerWorkspacePolicy.WORKSPACE_ROOT,
      env: { ...spec.env, ...this.runtimeEnvironment() },
      binds,
      tmpfs: this.cacheTmpfs.tmpfsFor({ tmpfs: spec.tmpfs, binds, user: spec.user }),
    };
  }

  private isSharedWorkspaceBind(bind: string): boolean {
    const [source = '', destination = ''] = bind.split(':');
    const forbiddenPath = (candidate: string) => candidate === '/mnt/worktrees' || candidate.startsWith('/mnt/worktrees/') ||
      candidate.startsWith('/mnt/data/sulla/runtime/agents/') ||
      (/^\/mnt\/data\/sulla\/runtime\/conversations\//.test(candidate) && /(?:^|\/)workspace(?:\/|$)/.test(candidate));

    return forbiddenPath(source) || forbiddenPath(destination) || destination === AgentContainerWorkspacePolicy.WORKSPACE_ROOT ||
      destination.startsWith(`${ AgentContainerWorkspacePolicy.WORKSPACE_ROOT }/`);
  }
}
