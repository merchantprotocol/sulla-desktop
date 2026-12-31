// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';

/** Packaging owns this single resource directory constant. */
export const TAILSCALE_RESOURCE_DIRECTORY = 'tailscale';

export interface TailscaleBinaries {
  daemon: string;
  cli: string;
}

export interface TailscaleBinaryLocatorDeps {
  platform?: NodeJS.Platform;
  arch?: string;
  resourcesPath?: string;
  appPath?: string;
  pathExists?: (candidate: string) => Promise<boolean>;
}

/** Resolves the bundled runtime first and the OS Tailscale CLI separately. */
export class TailscaleBinaryLocator {
  private readonly platform: NodeJS.Platform;
  private readonly arch: string;
  private readonly resourcesPath: string;
  private readonly appPath: string;
  private readonly pathExists: (candidate: string) => Promise<boolean>;

  constructor(deps: TailscaleBinaryLocatorDeps = {}) {
    this.platform = deps.platform ?? process.platform;
    this.arch = deps.arch ?? process.arch;
    this.resourcesPath = deps.resourcesPath ?? (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath ?? '';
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

  /** Resource path expected by Epic C packaging: resources/<platform>-<arch>/tailscale/. */
  private bundleDirectory(root: string): string {
    return path.join(root, `${ this.platform }-${ this.arch }`, TAILSCALE_RESOURCE_DIRECTORY);
  }

  /** Resolves both bundled executables, including the source-tree development fallback. */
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

  /** Stable expected daemon path even when the developer has not unpacked the assets yet. */
  bundledDaemonPath(): string {
    return path.join(this.bundleDirectory(this.resourcesPath || path.join(this.appPath, 'resources')), 'tailscaled');
  }

  /** Stable expected CLI path even when the developer has not unpacked the assets yet. */
  bundledCliPath(): string {
    return path.join(this.bundleDirectory(this.resourcesPath || path.join(this.appPath, 'resources')), 'tailscale');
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
