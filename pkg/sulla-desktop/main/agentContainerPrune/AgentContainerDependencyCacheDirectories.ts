// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/** The agent container's runtime environment (AgentContainerWorkspacePolicy.runtimeEnvironment()). */
export interface AgentContainerRuntimeEnvironmentPort {
  runtimeEnvironment(): Record<string, string>;
}

/**
 * The package-manager cache directories an agent container is told to use, taken
 * from the same environment the launcher gives it, so the offline git probe skips
 * dependency clones (cargo git checkouts, bundler gems, ...) wherever they land.
 * Only cache/dependency variables count: HOME, the temp dirs, config dirs and
 * provider homes are where an agent may work, so they are never skipped.
 */
export class AgentContainerDependencyCacheDirectories {
  private static readonly CACHE_VARIABLES = [
    'XDG_CACHE_HOME', 'npm_config_cache', 'NPM_CONFIG_CACHE', 'PIP_CACHE_DIR', 'UV_CACHE_DIR', 'POETRY_CACHE_DIR',
    'YARN_CACHE_FOLDER', 'COREPACK_HOME', 'PNPM_HOME', 'npm_config_store_dir', 'pnpm_config_store_dir', 'CARGO_HOME',
    'GOCACHE', 'GOMODCACHE', 'DENO_DIR', 'GRADLE_USER_HOME', 'GEM_HOME', 'BUNDLE_PATH', 'COMPOSER_CACHE_DIR',
  ] as const;

  /** A cache dir must sit strictly below one of these, so it can never cover the workspace itself. */
  private static readonly ALLOWED_PARENTS = ['/tmp/', '/home/sulla/'];

  constructor(private readonly environment: AgentContainerRuntimeEnvironmentPort) {}

  paths(): string[] {
    const environment = this.environment.runtimeEnvironment();
    const paths = new Set<string>();
    for (const variable of AgentContainerDependencyCacheDirectories.CACHE_VARIABLES) {
      const value = (environment[variable] ?? '').replace(/\/+$/, '');
      if (!value.startsWith('/') || value.split('/').includes('..')) continue;
      if (!AgentContainerDependencyCacheDirectories.ALLOWED_PARENTS.some(parent => value.startsWith(parent))) continue;
      paths.add(value);
    }

    return [...paths];
  }
}
