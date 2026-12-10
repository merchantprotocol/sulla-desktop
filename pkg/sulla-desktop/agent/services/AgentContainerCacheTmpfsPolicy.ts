// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ContainerSpec } from '@pkg/runtime/containerRuntime';
import { AgentContainerCacheTmpfsConfig } from './AgentContainerCacheTmpfsConfig';

/**
 * Puts pure package-manager caches on size-capped tmpfs so `npm ci` and
 * friends stop growing the worker's writable layer on the VM disk.
 *
 * Only caches move: the job workspace and provider homes stay where they are,
 * so a stop or park loses nothing but cache. A resumed container simply starts
 * with an empty cache.
 *
 * The mounts are `exec` on purpose. Docker's --tmpfs default is noexec, and
 * npx runs package bins from <npm cache>/_npx, corepack runs the package
 * managers it downloads into COREPACK_HOME, and uvx runs tools from its cache.
 */
export class AgentContainerCacheTmpfsPolicy {
  /** npm_config_cache in AgentContainerWorkspacePolicy.runtimeEnvironment(). */
  static readonly NPM_CACHE_PATH = '/tmp/.npm';
  /** XDG_CACHE_HOME; pip, yarn, pnpm store, uv, go, corepack and deno caches live below it. */
  static readonly XDG_CACHE_PATH = '/tmp/.cache';

  constructor(private readonly config: AgentContainerCacheTmpfsConfig = new AgentContainerCacheTmpfsConfig()) {}

  /** Tmpfs mounts for the spec: the caller's own entries win over cache mounts. */
  tmpfsFor(spec: Pick<ContainerSpec, 'tmpfs' | 'binds' | 'user'>): Record<string, string> | undefined {
    if (!this.config.enabled) return spec.tmpfs;

    const occupied = new Set([...Object.keys(spec.tmpfs ?? {}), ...(spec.binds ?? []).map(bind => this.bindDestination(bind))]);
    const caches: Record<string, string> = {};

    for (const [target, size] of this.cacheMounts()) {
      if (!occupied.has(target)) caches[target] = this.mountOptions(size, spec.user);
    }

    return { ...caches, ...spec.tmpfs };
  }

  private cacheMounts(): Array<[string, string]> {
    return [
      [AgentContainerCacheTmpfsPolicy.NPM_CACHE_PATH, this.config.npmCacheSize],
      [AgentContainerCacheTmpfsPolicy.XDG_CACHE_PATH, this.config.xdgCacheSize],
    ];
  }

  private mountOptions(size: string, user: string | undefined): string {
    const options = ['rw', 'exec', 'nosuid', 'nodev', `size=${ size }`, 'mode=1777'];
    const [uid, gid] = (user ?? '').split(':');

    if (uid && /^\d+$/.test(uid)) options.push(`uid=${ uid }`);
    if (gid && /^\d+$/.test(gid)) options.push(`gid=${ gid }`);

    return options.join(',');
  }

  private bindDestination(bind: string): string {
    return bind.split(':')[1] ?? '';
  }
}
