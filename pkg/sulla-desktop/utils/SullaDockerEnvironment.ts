// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'fs';
import path from 'path';

import { InstanceEnvironmentConfigurator } from '@pkg/utils/instance';
import paths from '@pkg/utils/paths';

export interface SullaDockerEnvironmentDeps {
  platform?:       NodeJS.Platform;
  baseEnv?:        NodeJS.ProcessEnv;
  instanceConfig?: Pick<InstanceEnvironmentConfigurator, 'runtimeDirectory'>;
  resourcesDir?:   string;
  integrationDir?: string;
  socketExists?:   (filePath: string) => boolean;
}

/**
 * Builds child-process environments for host-side Docker CLI invocations so
 * extension, recipe, MCP, heartbeat, and shutdown commands always target
 * Sulla's VM container engine rather than OrbStack, Docker Desktop, or
 * conflicting DOCKER_CONTEXT / remote TLS shell variables.
 */
export class SullaDockerEnvironment {
  private static readonly UNIX_FALLBACK_DIRS: readonly string[] = [
    '/usr/local/bin',
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/bin',
  ];

  private readonly platform:       NodeJS.Platform;
  private readonly baseEnv:        NodeJS.ProcessEnv;
  private readonly instanceConfig: Pick<InstanceEnvironmentConfigurator, 'runtimeDirectory'>;
  private readonly resourcesDir:   string;
  private readonly integrationDir: string;
  private readonly socketExists:   (filePath: string) => boolean;

  constructor(deps: SullaDockerEnvironmentDeps = {}) {
    this.platform = deps.platform ?? process.platform;
    this.baseEnv = deps.baseEnv ?? process.env;
    this.instanceConfig = deps.instanceConfig ?? new InstanceEnvironmentConfigurator();

    const defaultPaths = paths as Partial<typeof paths> | undefined;
    const rawResourcesDir = deps.resourcesDir ?? defaultPaths?.resources;
    const rawIntegrationDir = deps.integrationDir ?? defaultPaths?.integration;

    this.resourcesDir = typeof rawResourcesDir === 'string' && rawResourcesDir.trim().length > 0
      ? rawResourcesDir
      : '';
    this.integrationDir = typeof rawIntegrationDir === 'string' && rawIntegrationDir.trim().length > 0
      ? rawIntegrationDir
      : '';
    this.socketExists = deps.socketExists ?? fs.existsSync;
  }

  resolveDockerHost(env?: NodeJS.ProcessEnv): string | undefined {
    const targetEnv = env ?? this.baseEnv;
    const trimmedRuntimeDir = targetEnv.SULLA_RUNTIME_DIR?.trim() || '';

    if (this.platform === 'darwin') {
      const runtimeDir = trimmedRuntimeDir || this.instanceConfig.runtimeDirectory(targetEnv);

      return `unix://${ path.join(runtimeDir, 'docker.sock') }`;
    }

    if (this.platform === 'linux') {
      if (!trimmedRuntimeDir) {
        return undefined;
      }

      const socketPath = path.join(trimmedRuntimeDir, 'docker.sock');

      return this.socketExists(socketPath) ? `unix://${ socketPath }` : undefined;
    }

    return undefined;
  }

  buildPath(existingPath?: string): string {
    const sullaBin = this.resourcesDir ? path.join(this.resourcesDir, this.platform, 'bin') : '';
    const sullaPlugins = this.resourcesDir ? path.join(this.resourcesDir, this.platform, 'docker-cli-plugins') : '';
    const existingEntries = (existingPath ?? '').split(path.delimiter);
    const unixFallbacks = this.platform === 'darwin' || this.platform === 'linux'
      ? SullaDockerEnvironment.UNIX_FALLBACK_DIRS
      : [];

    const ordered = this.platform === 'darwin'
      ? [sullaBin, sullaPlugins, this.integrationDir, ...existingEntries, ...unixFallbacks]
      : [...existingEntries, sullaBin, sullaPlugins, this.integrationDir, ...unixFallbacks];

    const seen = new Set<string>();
    const deduped: string[] = [];

    for (const rawEntry of ordered) {
      const entry = rawEntry.trim();

      if (!entry || seen.has(entry)) {
        continue;
      }
      seen.add(entry);
      deduped.push(entry);
    }

    return deduped.join(path.delimiter);
  }

  buildEnv(extraEnv?: Record<string, string | undefined>, baseEnv?: NodeJS.ProcessEnv): Record<string, string> {
    const effectiveBase = baseEnv ?? this.baseEnv;
    const result: Record<string, string> = {};

    for (const [key, value] of Object.entries(effectiveBase)) {
      if (typeof value === 'string') {
        result[key] = value;
      }
    }

    if (extraEnv) {
      for (const [key, value] of Object.entries(extraEnv)) {
        if (value === undefined) {
          delete result[key];
        } else {
          result[key] = value;
        }
      }
    }

    result.PATH = this.buildPath(result.PATH);

    const pinnedDockerHost = this.resolveDockerHost(result);
    const extraHasHost = extraEnv !== undefined && Object.prototype.hasOwnProperty.call(extraEnv, 'DOCKER_HOST');
    const extraHasContext = extraEnv !== undefined && Object.prototype.hasOwnProperty.call(extraEnv, 'DOCKER_CONTEXT');
    const extraHost = extraEnv?.DOCKER_HOST?.trim() || '';
    const extraContext = extraEnv?.DOCKER_CONTEXT?.trim() || '';
    const baseHost = extraHasHost ? '' : (effectiveBase.DOCKER_HOST?.trim() || '');
    const baseContext = extraHasContext ? '' : (effectiveBase.DOCKER_CONTEXT?.trim() || '');

    delete result.DOCKER_HOST;
    delete result.DOCKER_CONTEXT;

    if (extraHost) {
      result.DOCKER_HOST = extraHost;
    } else if (pinnedDockerHost) {
      result.DOCKER_HOST = pinnedDockerHost;
    } else if (extraContext) {
      result.DOCKER_CONTEXT = extraContext;
    } else if (baseHost) {
      result.DOCKER_HOST = baseHost;
    } else if (baseContext) {
      result.DOCKER_CONTEXT = baseContext;
    }

    if (result.DOCKER_HOST?.startsWith('unix://')) {
      delete result.DOCKER_TLS_VERIFY;
      delete result.DOCKER_CERT_PATH;
    }

    return result;
  }
}
