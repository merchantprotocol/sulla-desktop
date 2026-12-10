// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Size caps for the RAM-backed cache mounts in agent worker containers.
 *
 * Package-manager caches are disposable, so they live on tmpfs instead of the
 * container's writable layer (which survives on the VM disk until the
 * container is pruned). Each cap is a Docker tmpfs `size=` value such as
 * `512m` or `1g`. Settings, all optional:
 *   SULLA_AGENT_CACHE_TMPFS=off          keep caches on the writable layer
 *   SULLA_AGENT_CACHE_TMPFS_SIZE=<size>  default cap for every cache mount
 *   SULLA_AGENT_NPM_CACHE_TMPFS_SIZE     cap for /tmp/.npm
 *   SULLA_AGENT_XDG_CACHE_TMPFS_SIZE     cap for /tmp/.cache (pip, yarn, pnpm, uv, go, ...)
 * An unreadable size falls back to the default rather than failing a launch.
 */
export class AgentContainerCacheTmpfsConfig {
  static readonly DEFAULT_SIZE = '1g';
  private static readonly SIZE_PATTERN = /^[1-9]\d*[kmg]?$/i;
  private static readonly DISABLED_VALUES = new Set(['0', 'off', 'false', 'no', 'disabled']);

  constructor(private readonly env: Readonly<Record<string, string | undefined>> = process.env) {}

  get enabled(): boolean {
    const value = this.env.SULLA_AGENT_CACHE_TMPFS?.trim().toLowerCase();

    return !value || !AgentContainerCacheTmpfsConfig.DISABLED_VALUES.has(value);
  }

  get defaultSize(): string {
    return this.size(this.env.SULLA_AGENT_CACHE_TMPFS_SIZE, AgentContainerCacheTmpfsConfig.DEFAULT_SIZE);
  }

  get npmCacheSize(): string {
    return this.size(this.env.SULLA_AGENT_NPM_CACHE_TMPFS_SIZE, this.defaultSize);
  }

  get xdgCacheSize(): string {
    return this.size(this.env.SULLA_AGENT_XDG_CACHE_TMPFS_SIZE, this.defaultSize);
  }

  private size(raw: string | undefined, fallback: string): string {
    const value = raw?.trim().toLowerCase();

    return value && AgentContainerCacheTmpfsConfig.SIZE_PATTERN.test(value) ? value : fallback;
  }
}
