// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';

import paths from '@pkg/utils/paths';

/** Packaging owns this single resource directory constant. */
export const TAILSCALE_RESOURCE_DIRECTORY = 'tailscale';

export interface TailscaleBinaries {
  daemon: string;
  cli: string;
}

export interface TailscaleBinaryLocatorDeps {
  platform?: NodeJS.Platform;
  /** Retained as an injectable compatibility field; packaged resources are not arch-scoped. */
  arch?: string;
  resourcesPath?: string;
  appPath?: string;
  pathExists?: (candidate: string) => Promise<boolean>;
}

/** Resolves the bundled runtime first and the OS Tailscale CLI separately. */
export class TailscaleBinaryLocator {
  private readonly platform: NodeJS.Platform;
  private readonly resourcesPath: string;
  private readonly appPath: string;
  private readonly pathExists: (candidate: string) => Promise<boolean>;

  constructor(deps: TailscaleBinaryLocatorDeps = {}) {
    this.platform = deps.platform ?? process.platform;
    this.resourcesPath = deps.resourcesPath ?? paths.resources;
    this.appPath = deps.appPath ?? process.cwd();
    this.pathExists = deps.pathExists ?? (async(candidate) => {
      try {
        await fs.access(candidate, constants.X_OK);
        return true;
      } catch {
        return false;
      }
    });
  }

  /** Resolve the platform's extraResources layout, shared by packaged and development resources. */
  private bundleDirectory(root: string): string {
    return path.join(root, this.platform, TAILSCALE_RESOURCE_DIRECTORY);
  }

  /** E1b stages sulla-netd beside the tailscale/ directory, not inside it. */
  private netdPath(root: string): string {
    return path.join(root, this.platform, 'sulla-netd');
  }

  /** Resolves the existing daemon/CLI pair without changing the established return shape. */
  async bundled(): Promise<TailscaleBinaries | null> {
    const roots = [this.resourcesPath, path.join(this.appPath, 'resources')].filter(Boolean);
    for (const root of roots) {
      const directory = this.bundleDirectory(root);
      const daemon = path.join(directory, 'tailscaled');
      const cli = path.join(directory, 'tailscale');
      if (await this.pathExists(daemon) && await this.pathExists(cli)) return { daemon, cli };
    }
    return null;
  }

  /** Resolves the separately staged netd executable from packaged or development resources. */
  async bundledNetd(): Promise<string | null> {
    const roots = [this.resourcesPath, path.join(this.appPath, 'resources')].filter(Boolean);
    for (const root of roots) {
      const candidate = this.netdPath(root);
      if (await this.pathExists(candidate)) return candidate;
    }
    return null;
  }

  /** Stable expected daemon path even when the developer has not unpacked the assets yet. */
  bundledDaemonPath(): string {
    return path.join(this.bundleDirectory(this.resourcesPath || path.join(this.appPath, 'resources')), 'tailscaled');
  }

  /** Stable expected CLI path even when the developer has not unpacked the assets yet. */
  bundledCliPath(): string {
    return path.join(this.bundleDirectory(this.resourcesPath || path.join(this.appPath, 'resources')), 'tailscale');
  }

  /** Stable expected path for the bundled Sulla control/DERP sidecar. */
  bundledNetdPath(): string {
    return this.netdPath(this.resourcesPath || path.join(this.appPath, 'resources'));
  }

  /** System app CLI candidates retained from TailscaleServeService, never including Sulla's bundle. */
  systemCliCandidates(): readonly string[] {
    const candidates: Readonly<Record<string, readonly string[]>> = {
      darwin: [
        '/usr/local/bin/tailscale',
        '/opt/homebrew/bin/tailscale',
        '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
        'tailscale',
      ],
      linux: ['/usr/bin/tailscale', '/usr/local/bin/tailscale', 'tailscale'],
      win32: ['C:\\Program Files\\Tailscale\\tailscale.exe', 'tailscale'],
    };
    return candidates[this.platform] ?? ['tailscale'];
  }

  /** Checks a concrete system candidate; bare names are resolved by the OS at exec time. */
  async systemCandidateExists(candidate: string): Promise<boolean> {
    return !candidate.includes('/') && !candidate.includes('\\') || this.pathExists(candidate);
  }
}
