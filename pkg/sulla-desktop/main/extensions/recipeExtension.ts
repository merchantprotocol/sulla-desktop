// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

import Electron from 'electron';
import { argon2id } from 'hash-wasm';
import yaml from 'yaml';

import { fetchMarketplaceData, MarketplaceEntry } from './marketplaceData';
import {
  Extension, ExtensionErrorCode, ExtensionErrorImpl, ExtensionMetadata,
} from './types';

import { SullaSettingsModel } from '@pkg/agent/database/models/SullaSettingsModel';
import { getIntegrationService } from '@pkg/agent/services/IntegrationService';
import mainEvents from '@pkg/main/mainEvents';
import { spawnFile } from '@pkg/utils/childProcess';
import Logging from '@pkg/utils/logging';
import paths from '@pkg/utils/paths';
import { sullaLog } from '@pkg/utils/sullaLog';

import type { InstallationManifest } from './recipeTypes';

const console = Logging.extensions;
const RECIPE_OWNERSHIP_LABEL = 'com.sulla.extension.id';

/**
 * RecipeExtensionImpl implements the Extension interface for recipe-based
 * extensions that are driven by a remote installation.yaml file from the
 * Sulla marketplace (github.com/merchantprotocol/sulla-recipes).
 *
 * Install flow:
 *   1. Fetch installation.yaml from the `installable` URL in the marketplace catalog
 *   2. Download all recipe assets (icon, compose files, etc.) from the recipe folder
 *   3. Store everything in the local extension directory (APP_DIR)
 *   4. Run setup commands from installation.yaml in order
 *   5. Mark installed
 *
 * Runtime:
 *   - start/stop/restart/status/update/logs commands are read from installation.yaml
 *   - ${APP_DIR} = extension directory, ${COMPOSE_FILE} = full path to compose file
 *   - The system is intentionally dumb — it just runs whatever commands the yaml says
 */
export class RecipeExtensionImpl implements Extension {
  constructor(
    slug: string,
    version: string,
    private readonly catalogEntry: MarketplaceEntry,
  ) {
    this.id = slug;
    // YAML parses unquoted versions like 2026.04 as numbers; fs.writeFile
    // rejects numbers, which failed every install at "mark installed".
    this.version = String(version);
    // dir is set after manifest is fetched — use extensionRoot/<manifest.id>
    // For now, derive a safe name from the slug (last segment)
    const safeName = slug.replace(/[/:]/g, '-').replace(/^-+|-+$/g, '');

    this._dirFallback = path.join(paths.extensionRoot, safeName);
  }

  readonly id:      string;
  readonly version: string;

  /** Fallback dir derived from slug; replaced once manifest.id is known. */
  private _dirFallback: string;
  private _dirOverride: string | undefined;

  /** The extension directory inside extensionRoot, named after manifest.id. */
  get dir(): string {
    return this._dirOverride ?? this._dirFallback;
  }

  protected _metadata: Promise<ExtensionMetadata> | undefined;
  protected _labels:   Promise<Record<string, string>> | undefined;
  protected _manifest: InstallationManifest | undefined;
  protected _resolvedComposeProjectName: string | undefined;
  protected _shouldPersistComposeProjectName = false;
  protected readonly activeResolvedComposeFiles = new Set<string>();

  protected readonly MANIFEST_FILE = 'installation.yaml';
  protected readonly VERSION_FILE = 'version.txt';
  protected readonly INSTALLED_LOCK = 'installed.lock';
  protected readonly RUNNING_STATE = 'running.state';

  get image(): string {
    return `${ this.id }:${ this.version }`;
  }

  // ─── Metadata ───────────────────────────────────────────────────────

  get metadata(): Promise<ExtensionMetadata> {
    this._metadata ??= (async() => {
      const icon = this.catalogEntry.logo ||
        this.catalogEntry.labels?.['com.docker.desktop.extension.icon'] ||
        this.catalogEntry.labels?.['com.docker.extension.icon'] ||
        '';

      if (!icon) {
        throw new ExtensionErrorImpl(
          ExtensionErrorCode.INVALID_METADATA,
          `Recipe extension ${ this.id } has no icon in catalog`,
        );
      }

      return { icon } as ExtensionMetadata;
    })();

    return this._metadata;
  }

  get labels(): Promise<Record<string, string>> {
    this._labels ??= Promise.resolve(this.catalogEntry.labels ?? {});

    return this._labels;
  }

  get extraUrls(): Promise<{ label: string; url: string }[]> {
    return (async() => {
      const manifest = await this.getManifest();

      return manifest.extraUrls ?? [];
    })();
  }

  // ─── Manifest ───────────────────────────────────────────────────────

  async getManifest(): Promise<InstallationManifest> {
    if (this._manifest) {
      return this._manifest;
    }

    // Try local first (already installed)
    const localPath = path.join(this.dir, this.MANIFEST_FILE);

    try {
      const raw = await fs.promises.readFile(localPath, 'utf-8');

      this._manifest = yaml.parse(raw) as InstallationManifest;

      return this._manifest;
    } catch { /* not installed locally, fetch remote */ }

    // Fetch from remote
    const installableUrl = this.catalogEntry.installable;

    if (!installableUrl) {
      throw new ExtensionErrorImpl(
        ExtensionErrorCode.INVALID_METADATA,
        `No installable URL for recipe extension ${ this.id }`,
      );
    }

    const response = await fetch(installableUrl);

    if (!response.ok) {
      throw new ExtensionErrorImpl(
        ExtensionErrorCode.FILE_NOT_FOUND,
        `Failed to fetch installation.yaml for ${ this.id }: ${ response.status }`,
      );
    }

    const text = await response.text();

    this._manifest = yaml.parse(text) as InstallationManifest;

    return this._manifest;
  }

  // ─── Install ────────────────────────────────────────────────────────

  async install(_allowedImages: readonly string[] | undefined): Promise<boolean> {
    if (await this.isInstalled()) {
      console.debug(`Recipe extension ${ this.id } already installed.`);

      return false;
    }

    sullaLog({ topic: 'extensions', level: 'info', message: `[install:${ this.id }] Phase 1/4: fetch manifest` });

    // ── Phase 1: Fetch the installable manifest ──
    const manifest = await this.getManifest();

    // Now that we have the manifest, set the real dir using manifest.id
    this._dirOverride = path.join(paths.extensionRoot, manifest.id);

    sullaLog({
      topic:   'extensions',
      level:   'info',
      message: `Installing recipe extension ${ this.id } (${ manifest.name })`,
      data:    { dir: this.dir, manifestId: manifest.id },
    });
    sullaLog({ topic: 'extensions', level: 'info', message: `[install:${ this.id }] Phase 1/4 complete: manifest loaded`, data: { manifestId: manifest.id, composeFile: manifest.compose?.composeFile || 'docker-compose.yml' } });

    // Clean up any leftover directory from a previous failed install
    sullaLog({ topic: 'extensions', level: 'debug', message: `[install:${ this.id }] cleaning stale directory`, data: { dir: this.dir } });
    try {
      await fs.promises.rm(this.dir, { recursive: true, maxRetries: 3 });
    } catch (ex: any) {
      if ((ex as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.debug(`Could not clean stale dir ${ this.dir }: ${ ex }`);
      }
    }

    sullaLog({ topic: 'extensions', level: 'info', message: `[install:${ this.id }] Phase 2/4: create extension dir + pull assets`, data: { dir: this.dir } });

    // ── Phase 2: Create the extension folder and pull recipe assets ──
    await fs.promises.mkdir(this.dir, { recursive: true });

    try {
      // Save the installation manifest locally
      await this.saveManifest(manifest);
      sullaLog({ topic: 'extensions', level: 'debug', message: `[install:${ this.id }] wrote installation manifest`, data: { path: path.join(this.dir, this.MANIFEST_FILE) } });

      // Pull all recipe assets (icon, manifest.yaml, etc.) from the remote recipe folder
      await this.pullRecipeAssets();
      sullaLog({ topic: 'extensions', level: 'debug', message: `[install:${ this.id }] pulled recipe assets` });

      // Save labels from catalog
      await fs.promises.writeFile(
        path.join(this.dir, 'labels.json'),
        JSON.stringify(await this.labels, undefined, 2),
      );
      sullaLog({ topic: 'extensions', level: 'debug', message: `[install:${ this.id }] wrote labels`, data: { path: path.join(this.dir, 'labels.json') } });

      sullaLog({ topic: 'extensions', level: 'info', message: `Recipe assets saved to ${ this.dir }` });

      // ── Phase 2b: Write .env for non-compose manifest env vars ──
      // NOTE: compose files are intentionally left as {{templates}} on disk.
      // Variables are resolved in-memory at start() time so secrets never persist to disk.
      await this.writeEnvFile();
      sullaLog({ topic: 'extensions', level: 'info', message: `[install:${ this.id }] Phase 2/4 complete: assets + variable resolution done` });

      // ── Phase 3: Process the installable file (setup steps) ──
      sullaLog({ topic: 'extensions', level: 'info', message: `[install:${ this.id }] Phase 3/4: run setup steps`, data: { setupStepCount: manifest.setup?.length ?? 0 } });
      await this.runSetup(manifest);
      sullaLog({ topic: 'extensions', level: 'info', message: `[install:${ this.id }] Phase 3/4 complete: setup finished` });

      // ── Phase 4: Mark installed ──
      sullaLog({ topic: 'extensions', level: 'info', message: `[install:${ this.id }] Phase 4/4: mark installed` });
      await fs.promises.writeFile(
        path.join(this.dir, this.VERSION_FILE),
        this.version,
        'utf-8',
      );
      await fs.promises.writeFile(
        path.join(this.dir, this.INSTALLED_LOCK),
        JSON.stringify({ installedAt: new Date().toISOString(), version: this.version }),
        'utf-8',
      );
      sullaLog({ topic: 'extensions', level: 'info', message: `[install:${ this.id }] Phase 4/4 complete: version marker + lock written`, data: { path: path.join(this.dir, this.VERSION_FILE), version: this.version } });
    } catch (ex) {
      const err = ex as any;

      sullaLog({
        topic:   'extensions',
        level:   'error',
        message: `Failed to install recipe extension ${ this.id }, cleaning up`,
        error:   ex,
        data:    {
          message: err?.message,
          code:    err?.code,
          signal:  err?.signal,
          stdout:  err?.stdout,
          stderr:  err?.stderr,
          stack:   err?.stack,
          dir:     this.dir,
        },
      });
      await fs.promises.rm(this.dir, { recursive: true, maxRetries: 3 }).catch((e) => {
        sullaLog({ topic: 'extensions', level: 'error', message: `Failed to cleanup extension directory ${ this.dir }`, error: e });
      });
      throw ex;
    }

    mainEvents.emit('settings-write', {
      application: { extensions: { installed: { [this.id]: this.version } } },
    });

    // Clear the default session cache so updated icons are loaded fresh
    Electron.session.defaultSession.clearCache();

    sullaLog({ topic: 'extensions', level: 'info', message: `Recipe extension ${ this.id } installed successfully.` });

    // Save integration credentials declared in the manifest
    if (manifest.integrations) {
      await this.saveIntegrationCredentials(manifest.integrations);
    }

    // Start the extension after install
    try {
      sullaLog({ topic: 'extensions', level: 'info', message: `[install:${ this.id }] post-install start: invoking start()` });
      await this.start();
    } catch (ex) {
      const err = ex as any;

      sullaLog({
        topic:   'extensions',
        level:   'error',
        message: `Failed to start ${ this.id } after install`,
        error:   ex,
        data:    {
          message: err?.message,
          code:    err?.code,
          signal:  err?.signal,
          stdout:  err?.stdout,
          stderr:  err?.stderr,
          stack:   err?.stack,
        },
      });
    }

    return true;
  }

  protected async saveManifest(manifest: InstallationManifest): Promise<void> {
    await fs.promises.writeFile(
      path.join(this.dir, this.MANIFEST_FILE),
      yaml.stringify(manifest),
      'utf-8',
    );
  }

  // ─── Install from local assets (marketplace path) ──────────────────
  // The GitHub-pull `install()` above fetches files from the sulla-recipes
  // repo. This sibling method assumes the bundle has already been extracted
  // to `extensionDir` on disk — the code path used when a user installs a
  // recipe from the sulla/v3 marketplace (the zip was downloaded and unpacked
  // in place). Skips `pullRecipeAssets()` entirely; every other phase of
  // install (variable resolution, setup, mark-installed, integration
  // credentials) runs identically. Does NOT auto-start by default —
  // marketplace installs are two-step: drop into library, user clicks Launch.

  /**
   * Install a recipe whose files are already present on disk at
   * `extensionDir`. Assumed invariant: `installation.yaml` and any
   * referenced compose/icon files are at that path.
   *
   * @param extensionDir Absolute path where the bundle was extracted.
   *                     Typically `paths.extensionRoot/<manifest.id>/`.
   * @param opts.autoStart If true, run `start()` after install. Default false
   *                       — user triggers launch from the library UI.
   */
  async installFromLocalAssets(
    extensionDir: string,
    opts: { autoStart?: boolean } = {},
  ): Promise<boolean> {
    this._dirOverride = extensionDir;

    if (await this.isInstalled()) {
      console.debug(`Recipe extension ${ this.id } already installed.`);

      return false;
    }

    sullaLog({ topic: 'extensions', level: 'info', message: `[install-local:${ this.id }] start`, data: { dir: extensionDir } });

    // Phase 1: manifest is already on disk (we extracted the zip). `getManifest()`
    // reads local by default, so this populates `this._manifest` without any
    // HTTP call.
    const manifest = await this.getManifest();

    // Confirm the dir aligns with manifest.id — marketplace caller should
    // have already renamed tmpdir to extensionRoot/<manifest.id>. Defensive.
    const canonicalDir = path.join(paths.extensionRoot, manifest.id);
    if (path.resolve(extensionDir) !== path.resolve(canonicalDir)) {
      throw new ExtensionErrorImpl(
        ExtensionErrorCode.INVALID_METADATA,
        `Install dir ${ extensionDir } does not match canonical ${ canonicalDir } (manifest.id=${ manifest.id })`,
      );
    }

    try {
      // Save labels.json — empty object is fine for marketplace installs.
      // Authors can enrich via Docker labels on the image itself later.
      await fs.promises.writeFile(
        path.join(this.dir, 'labels.json'),
        JSON.stringify(await this.labels, undefined, 2),
      );

      // Phase 2b: write .env for non-compose manifest env vars.
      // Compose files stay as {{templates}} — resolved in-memory at start() time.
      await this.writeEnvFile();
      sullaLog({ topic: 'extensions', level: 'info', message: `[install-local:${ this.id }] variable resolution done` });

      // Phase 3: run setup commands from installation.yaml
      await this.runSetup(manifest);
      sullaLog({ topic: 'extensions', level: 'info', message: `[install-local:${ this.id }] setup finished` });

      // Phase 4: mark installed
      await fs.promises.writeFile(
        path.join(this.dir, this.VERSION_FILE),
        this.version,
        'utf-8',
      );
      await fs.promises.writeFile(
        path.join(this.dir, this.INSTALLED_LOCK),
        JSON.stringify({ installedAt: new Date().toISOString(), version: this.version }),
        'utf-8',
      );
    } catch (ex) {
      const err = ex as any;

      sullaLog({
        topic:   'extensions',
        level:   'error',
        message: `installFromLocalAssets failed for ${ this.id }`,
        error:   ex,
        data:    {
          message: err?.message,
          code:    err?.code,
          stdout:  err?.stdout,
          stderr:  err?.stderr,
          dir:     this.dir,
        },
      });
      // Do NOT auto-clean the dir here — the user may want to inspect what
      // landed. The marketplace install IPC is responsible for rollback.
      throw ex;
    }

    mainEvents.emit('settings-write', {
      application: { extensions: { installed: { [this.id]: this.version } } },
    });
    Electron.session.defaultSession.clearCache();

    if (manifest.integrations) {
      await this.saveIntegrationCredentials(manifest.integrations);
    }

    sullaLog({ topic: 'extensions', level: 'info', message: `[install-local:${ this.id }] installed successfully (autoStart=${ !!opts.autoStart })` });

    if (opts.autoStart) {
      try {
        await this.start();
      } catch (ex) {
        sullaLog({ topic: 'extensions', level: 'warn', message: `post-install start failed (non-fatal)`, error: ex });
      }
    }

    return true;
  }

  /**
   * Pull all assets from the remote recipe folder into the local extension dir.
   * Uses the GitHub Contents API to list files, then downloads each one.
   */
  protected async pullRecipeAssets(): Promise<void> {
    const installableUrl = this.catalogEntry.installable;

    if (!installableUrl) {
      return;
    }

    // Derive the GitHub Contents API URL for the recipe folder.
    // installableUrl looks like:
    //   https://raw.githubusercontent.com/<owner>/<repo>/refs/heads/<branch>/recipes/<name>/installation.yaml
    // We need:
    //   https://api.github.com/repos/<owner>/<repo>/contents/recipes/<name>
    const rawMatch = /raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/.+?\/(recipes\/[^/]+)\/[^/]+$/.exec(installableUrl);

    if (!rawMatch) {
      // Fallback: just download the icon from the base URL
      sullaLog({ topic: 'extensions', level: 'debug', message: `Could not parse recipe folder URL from ${ installableUrl }, skipping asset pull` });
      await this.downloadIconFallback();

      return;
    }

    const [, owner, repo, recipePath] = rawMatch;
    const contentsUrl = `https://api.github.com/repos/${ owner }/${ repo }/contents/${ recipePath }`;

    sullaLog({ topic: 'extensions', level: 'info', message: `Fetching recipe assets from ${ contentsUrl }` });

    try {
      const stats = { downloaded: 0, skipped: 0, failed: 0 };

      await this.pullDirectoryContents(contentsUrl, this.dir, stats);

      sullaLog({ topic: 'extensions', level: 'info', message: `Recipe asset pull summary for ${ this.id }`, data: { ...stats, source: contentsUrl } });
    } catch (ex) {
      sullaLog({ topic: 'extensions', level: 'warn', message: `Failed to pull recipe assets from ${ contentsUrl }`, error: ex });
      await this.downloadIconFallback();
    }
  }

  /**
   * Recursively fetch a GitHub Contents API directory listing and download
   * all files into `localDir`, descending into subdirectories.
   */
  protected async pullDirectoryContents(
    contentsUrl: string,
    localDir: string,
    stats: { downloaded: number; skipped: number; failed: number },
  ): Promise<void> {
    const response = await fetch(contentsUrl);

    if (!response.ok) {
      sullaLog({ topic: 'extensions', level: 'warn', message: `GitHub Contents API returned ${ response.status } for ${ contentsUrl }` });

      return;
    }

    const items: { name: string; path: string; download_url: string | null; type: string; url: string }[] = await response.json();

    for (const item of items) {
      if (item.type === 'dir') {
        // Recurse into subdirectory
        const subDir = path.join(localDir, item.name);

        await fs.promises.mkdir(subDir, { recursive: true });
        await this.pullDirectoryContents(item.url, subDir, stats);
        continue;
      }

      // Skip non-files, files without download URLs, and installation.yaml (already saved at root)
      if (item.type !== 'file' || !item.download_url || (localDir === this.dir && item.name === 'installation.yaml')) {
        stats.skipped += 1;
        continue;
      }

      sullaLog({ topic: 'extensions', level: 'debug', message: `Downloading recipe asset: ${ item.name }` });

      try {
        const fileResp = await fetch(item.download_url);

        if (fileResp.ok) {
          const data = Buffer.from(await fileResp.arrayBuffer());

          await fs.promises.writeFile(path.join(localDir, item.name), data);
          stats.downloaded += 1;
        } else {
          stats.failed += 1;
          sullaLog({ topic: 'extensions', level: 'warn', message: `Failed to download ${ item.name }: HTTP ${ fileResp.status }` });
        }
      } catch (dlErr) {
        stats.failed += 1;
        sullaLog({ topic: 'extensions', level: 'warn', message: `Failed to download ${ item.name }`, error: dlErr });
      }
    }
  }

  /**
   * Fallback icon download when the GitHub Contents API approach fails.
   */
  protected async downloadIconFallback(): Promise<void> {
    const iconSource = this.catalogEntry.logo || this._manifest?.icon;

    if (!iconSource) {
      return;
    }

    if (/^https?:\/\//.test(iconSource)) {
      try {
        const response = await fetch(iconSource);

        if (response.ok) {
          const ext = path.extname(new URL(iconSource).pathname) || '.png';

          await fs.promises.writeFile(path.join(this.dir, `icon${ ext }`), Buffer.from(await response.arrayBuffer()));
        }
      } catch { /* best effort */ }
    } else {
      const installableUrl = this.catalogEntry.installable;

      if (installableUrl) {
        const baseUrl = installableUrl.replace(/\/[^/]+$/, '/');

        try {
          const response = await fetch(`${ baseUrl }${ iconSource }`);

          if (response.ok) {
            const ext = path.extname(iconSource) || '.png';

            await fs.promises.writeFile(path.join(this.dir, `icon${ ext }`), Buffer.from(await response.arrayBuffer()));
          }
        } catch { /* best effort */ }
      }
    }
  }

  protected async runSetup(manifest: InstallationManifest): Promise<void> {
    if (!manifest.setup?.length) {
      return;
    }

    for (const [index, step] of manifest.setup.entries()) {
      const resolvedCommand = this.resolveCommand(step.command);
      const resolvedCwd = step.cwd
        ? step.cwd.replace(/\$\{APP_DIR\}/g, this.dir)
        : this.dir;
      const isOptional = step.optional !== false;

      sullaLog({ topic: 'extensions', level: 'info', message: `Running setup step ${ index + 1 }/${ manifest.setup.length }`, data: { command: resolvedCommand, cwd: resolvedCwd, optional: isOptional } });

      try {
        const { stdout, stderr } = await spawnFile('/bin/sh', ['-c', resolvedCommand], {
          stdio: 'pipe',
          cwd:   resolvedCwd,
          env:   this.spawnEnv,
        });

        if (stdout?.trim()) {
          sullaLog({ topic: 'extensions', level: 'debug', message: `[setup ${ this.id } #${ index + 1 } stdout] ${ stdout.trim() }` });
        }
        if (stderr?.trim()) {
          sullaLog({ topic: 'extensions', level: 'debug', message: `[setup ${ this.id } #${ index + 1 } stderr] ${ stderr.trim() }` });
        }
        sullaLog({ topic: 'extensions', level: 'info', message: `Setup step ${ index + 1 } succeeded` });
      } catch (err: any) {
        sullaLog({
          topic:   'extensions',
          level:   'warn',
          message: `Setup step ${ index + 1 } failed`,
          error:   err,
          data:    {
            command:  resolvedCommand,
            cwd:      resolvedCwd,
            code:     err?.code,
            signal:   err?.signal,
            stdout:   err?.stdout,
            stderr:   err?.stderr,
            optional: isOptional,
            stack:    err?.stack,
          },
        });
        if (!isOptional) {
          throw err;
        }
        sullaLog({ topic: 'extensions', level: 'info', message: `Skipping optional step failure, continuing install...` });
      }
    }
  }

  // ─── Variable Resolution ───────────────────────────────────────────

  /**
   * Apply a pipe modifier to a resolved value.
   *
   * Supported modifiers:
   *  - `urlencode`  — percent-encode for safe use in URLs/connection strings
   *  - `base64`     — base64-encode
   *  - `quote`      — wrap in single quotes with internal escaping
   *  - `json`       — JSON-stringify (produces a quoted string)
   *  - `md5`        — MD5 hex digest (always 32 chars)
   *  - `argon2`     — Argon2id password hash (e.g. `{{sullaServicePassword|argon2}}`)
   *  - `bcrypt`     — bcrypt password hash (e.g. `{{sullaServicePassword|bcrypt}}`)
   */
  protected async applyModifier(value: string, modifier: string): Promise<string> {
    switch (modifier) {
    case 'urlencode':
      return encodeURIComponent(value);
    case 'base64':
      return Buffer.from(value).toString('base64');
    case 'quote':
      return `'${ value.replace(/'/g, "'\\''") }'`;
    case 'json':
      return JSON.stringify(value);
    case 'md5':
      return crypto.createHash('md5').update(value).digest('hex');
    case 'argon2': {
      const salt = crypto.randomBytes(16);

      return await argon2id({
        password:    value,
        salt,
        parallelism: 1,
        iterations:  2,
        memorySize:  19456,
        hashLength:  32,
        outputType:  'encoded',
      });
    }
    case 'bcrypt': {
      const bcrypt = await import('bcryptjs');
      const salt = await bcrypt.genSalt(10);

      return await bcrypt.hash(value, salt);
    }
    default:
      sullaLog({ topic: 'extensions', level: 'warn', message: `Unknown variable modifier: ${ modifier }` });

      return value;
    }
  }

  /**
   * Resolve a built-in `path.*` variable to a user directory.
   *
   * Supported keys:
   *  - `home`        — user home directory
   *  - `documents`   — ~/Documents
   *  - `downloads`   — ~/Downloads
   *  - `desktop`     — ~/Desktop
   *  - `movies`      — ~/Movies
   *  - `music`       — ~/Music
   *  - `pictures`    — ~/Pictures
   *  - `data`        — extension's own data/ directory (auto-created)
   *  - `appdata`     — shared app data directory (paths.appHome/data/, cross-platform)
   *  - `appdir`      — extension directory (same as ${APP_DIR})
   */
  protected resolvePathVariable(key: string): string | null {
    const home = os.homedir();

    const builtins: Record<string, string> = {
      home,
      documents: path.join(home, 'Documents'),
      downloads: path.join(home, 'Downloads'),
      desktop:   path.join(home, 'Desktop'),
      movies:    path.join(home, 'Movies'),
      music:     path.join(home, 'Music'),
      pictures:  path.join(home, 'Pictures'),
      images:    path.join(home, 'Pictures'),
      photos:    path.join(home, 'Pictures'),
      videos:    path.join(home, 'Movies'),
      data:      path.join(this.dir, 'data'),
      appdata:   path.join(paths.appHome, 'data'),
      appdir:    this.dir,
    };

    const resolved = builtins[key];

    if (!resolved) {
      sullaLog({ topic: 'extensions', level: 'debug', message: `Unknown path variable: path.${ key }` });

      return null;
    }

    // Ensure the directory exists (best effort, don't fail if it can't be created)
    try {
      fs.mkdirSync(resolved, { recursive: true });
    } catch { /* best effort */ }

    return resolved;
  }

  /**
   * Resolve `{{variable}}` placeholders in a string.
   *
   * Forms supported:
   *  - `{{propertyName}}`              → SullaSettingsModel.get(propertyName)
   *  - `{{INTEGRATION_ID.PROP}}`       → IntegrationService.getIntegrationValue(INTEGRATION_ID, PROP)
   *  - `{{propertyName|modifier}}`     → value piped through a modifier (urlencode, base64, quote, json)
   *  - `{{INTEGRATION_ID.PROP|mod}}`   → same, for integration values
   *
   * Unresolvable integration placeholders default to empty string.
   * Unresolvable settings placeholders are left as-is so the file stays debuggable.
   */
  protected async resolveVariables(content: string): Promise<string> {
    const pattern = /\{\{\s*([^}]+?)\s*\}\}/g;
    const matches = [...content.matchAll(pattern)];

    if (matches.length === 0) {
      return content;
    }

    // Build a lookup map: full expression (including modifier) → final value
    const resolved = new Map<string, string>();

    for (const match of matches) {
      const expr = match[1];

      if (resolved.has(expr)) {
        continue;
      }

      // Split off optional pipe modifier: "key|modifier"
      const pipeIndex = expr.indexOf('|');
      const rawKey = pipeIndex > 0 ? expr.substring(0, pipeIndex).trim() : expr;
      const modifier = pipeIndex > 0 ? expr.substring(pipeIndex + 1).trim() : null;

      let rawValue: string | null = null;
      const dotIndex = rawKey.indexOf('.');

      if (rawKey.startsWith('path.')) {
        // Built-in path variable: {{path.movies}}, {{path.home}}, etc.
        rawValue = this.resolvePathVariable(rawKey.substring(5));
      } else if (dotIndex > 0) {
        // Integration variable: {{INTEGRATION_ID.PROPERTY}}
        const integrationId = rawKey.substring(0, dotIndex);
        const property = rawKey.substring(dotIndex + 1);

        try {
          const svc = getIntegrationService();
          const iv = await svc.getIntegrationValue(integrationId, property);

          if (iv) {
            rawValue = iv.value;
          } else {
            sullaLog({ topic: 'extensions', level: 'debug', message: `Variable {{${ rawKey }}} not found in integrations, defaulting to empty` });
            rawValue = '';
          }
        } catch (ex) {
          sullaLog({ topic: 'extensions', level: 'debug', message: `Could not resolve integration variable {{${ rawKey }}}, defaulting to empty`, error: ex });
          rawValue = '';
        }
      } else {
        // Sulla settings variable: {{propertyName}}
        try {
          const value = await SullaSettingsModel.get(rawKey);

          if (value !== null && value !== undefined) {
            rawValue = String(value);
          } else {
            sullaLog({ topic: 'extensions', level: 'debug', message: `Variable {{${ rawKey }}} not found in settings, skipping` });
          }
        } catch (ex) {
          sullaLog({ topic: 'extensions', level: 'debug', message: `Could not resolve setting variable {{${ rawKey }}}`, error: ex });
        }
      }

      if (rawValue !== null) {
        resolved.set(expr, modifier ? await this.applyModifier(rawValue, modifier) : rawValue);
      }
    }

    // Replace all resolved placeholders
    return content.replace(pattern, (original, key) => {
      const trimmed = key.trim();

      return resolved.has(trimmed) ? resolved.get(trimmed)! : original;
    });
  }

  /** Binary file extensions that should never be processed for variable substitution. */
  private static readonly BINARY_EXTENSIONS = new Set([
    '.png', '.jpg', '.jpeg', '.gif', '.bmp', '.webp', '.ico', '.icns',
    '.svg', '.tiff', '.heic', '.heif',
    '.zip', '.gz', '.tar', '.tgz', '.bz2', '.xz', '.7z',
    '.woff', '.woff2', '.ttf', '.otf', '.eot',
    '.pdf', '.exe', '.dll', '.so', '.dylib',
    '.mp3', '.mp4', '.wav', '.ogg', '.flac', '.avi', '.mov',
    '.wasm', '.bin',
  ]);

  /**
   * Walk the extension directory recursively and resolve {{variables}} in
   * every text file.  Binary files (images, archives, fonts, etc.) are skipped.
   */
  protected async processAllRecipeFiles(): Promise<void> {
    // Compose files must NOT be processed here — secrets would be permanently written to disk.
    // They are resolved in-memory at start() time via resolveComposeToTemp().
    const composeFileName = this._manifest?.compose?.composeFile || 'docker-compose.yml';

    const walk = async(dir: string): Promise<void> => {
      let entries: fs.Dirent[];

      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }

      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);

        if (entry.isDirectory()) {
          await walk(fullPath);
          continue;
        }

        if (!entry.isFile()) {
          continue;
        }

        // Skip the compose file — secrets in it are handled at runtime, not install time.
        if (entry.name === composeFileName) {
          continue;
        }

        // Skip binary files
        const ext = path.extname(entry.name).toLowerCase();

        if (RecipeExtensionImpl.BINARY_EXTENSIONS.has(ext)) {
          continue;
        }

        try {
          const raw = await fs.promises.readFile(fullPath, 'utf-8');
          const processed = await this.resolveVariables(raw);

          if (processed !== raw) {
            await fs.promises.writeFile(fullPath, processed, 'utf-8');
            const relPath = path.relative(this.dir, fullPath);

            sullaLog({ topic: 'extensions', level: 'info', message: `Resolved variables in ${ relPath }` });
          }
        } catch (ex: any) {
          if ((ex as NodeJS.ErrnoException).code !== 'ENOENT') {
            const relPath = path.relative(this.dir, fullPath);

            sullaLog({ topic: 'extensions', level: 'warn', message: `Failed to process recipe file ${ relPath }`, error: ex });
          }
        }
      }
    };

    await walk(this.dir);
  }

  /**
   * @deprecated Use {@link processAllRecipeFiles} instead.
   * Kept for back-compat — now just delegates to the recursive walker.
   */
  protected async processComposeFile(): Promise<void> {
    await this.processAllRecipeFiles();
  }

  /**
   * Save integration credentials declared in the manifest to the IntegrationService.
   * Template variables in values are resolved before saving.
   */
  protected async saveIntegrationCredentials(integrations: Record<string, Record<string, string>>): Promise<void> {
    try {
      const svc = getIntegrationService();

      for (const [integrationId, properties] of Object.entries(integrations)) {
        for (const [property, rawValue] of Object.entries(properties)) {
          const resolvedValue = await this.resolveVariables(rawValue);

          await svc.setIntegrationValue({
            integration_id: integrationId,
            property,
            value:          resolvedValue,
          });
        }
        sullaLog({ topic: 'extensions', level: 'info', message: `[install:${ this.id }] saved integration credentials for ${ integrationId }` });
      }
    } catch (ex) {
      sullaLog({ topic: 'extensions', level: 'warn', message: `[install:${ this.id }] failed to save integration credentials`, error: ex });
    }
  }

  /**
   * Write a `.env` file from the manifest's `env` field with {{variables}} resolved.
   * Docker Compose automatically reads `.env` from the working directory.
   */
  protected async writeEnvFile(): Promise<void> {
    const manifest = await this.getManifest();

    if (!manifest.env || Object.keys(manifest.env).length === 0) {
      return;
    }

    const lines: string[] = [];

    for (const [envKey, envVal] of Object.entries(manifest.env)) {
      const resolvedVal = await this.resolveVariables(envVal);

      lines.push(`${ envKey }=${ resolvedVal }`);
    }

    const envPath = path.join(this.dir, '.env');

    await fs.promises.writeFile(envPath, lines.join('\n') + '\n', 'utf-8');
    sullaLog({ topic: 'extensions', level: 'info', message: `Wrote .env with ${ lines.length } entries for ${ this.id }` });
  }

  // ─── Commands ───────────────────────────────────────────────────────

  /**
   * Shell-quote a path for safe use inside `/bin/sh -c` commands.
   * Wraps in single quotes and escapes any embedded single quotes.
   */
  protected shellQuote(value: string): string {
    return `'${ value.replace(/'/g, "'\\''") }'`;
  }

  protected resolveCommand(template: string): string {
    const composeFile = this._manifest?.compose?.composeFile || 'docker-compose.yml';
    const composePath = path.join(this.dir, composeFile);

    return template
      .replace(/\$\{COMPOSE_FILE\}/g, this.shellQuote(composePath))
      .replace(/\$\{APP_DIR\}/g, this.shellQuote(this.dir));
  }

  /**
   * Build a spawn environment with PATH augmented to include directories where
   * the docker CLI is likely to live.  On macOS, Electron apps launched from
   * the Dock inherit a minimal PATH that often lacks /usr/local/bin and
   * ~/.sulla-desktop-data/bin, causing "command not found" (exit 127) for docker commands.
   */
  protected get spawnEnv(): Record<string, string> {
    const extraDirs = [
      paths.integration,                                  // ~/.sulla-desktop-data/bin
      path.join(paths.resources, process.platform, 'bin'), // bundled binaries
      '/usr/local/bin',                                   // common on macOS
    ];
    const existing = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
    const combined = [...new Set([...existing, ...extraDirs])];

    return { ...process.env as Record<string, string>, PATH: combined.join(path.delimiter) };
  }

  /** Stable Compose identity for recipes installed after project-name persistence was added. */
  protected get stableComposeProjectName(): string {
    const slug = this.id.toLowerCase().replace(/[^a-z0-9_-]/g, '-').replace(/[-_]+$/g, '').slice(0, 54);

    return `sulla-${ slug || 'recipe' }`;
  }

  /** Match Docker Compose's project-name normalization for explicit and legacy names. */
  protected normalizeComposeProjectName(name: unknown): string | undefined {
    if (typeof name !== 'string') {
      return undefined;
    }

    const normalized = name.toLowerCase().replace(/[^a-z0-9_-]/g, '').replace(/^[-_]+/, '');

    return /^[a-z0-9][a-z0-9_-]*$/.test(normalized) ? normalized : undefined;
  }

  /**
   * Return only project names this recipe could legitimately have used. The
   * old resolver used the temp file's directory for templated compose files.
   */
  protected async getRecipeComposeProjectCandidates(
    composePath: string,
    configuration?: Record<string, any>,
    persistedProjectName?: string,
  ): Promise<{ projectNames: string[]; topLevelName?: string; legacyDefaultName?: string }> {
    const compose = configuration ?? await this.readComposeConfiguration(composePath);
    let hasTemplates = false;

    try {
      const raw = await fs.promises.readFile(composePath, 'utf-8');

      hasTemplates = /\{\{\s*[^}]+?\s*\}\}/.test(raw);
    } catch { /* a partial install has no compose file */ }

    const composeName = typeof compose.name === 'string' ? compose.name : '';
    const topLevelName = composeName.includes('__SULLA_RECIPE_TEMPLATE__') || composeName.includes('$')
      ? undefined
      : this.normalizeComposeProjectName(composeName);
    const legacyDefaultName = this.normalizeComposeProjectName(path.basename(hasTemplates ? os.tmpdir() : this.dir));
    const persisted = persistedProjectName ?? await this.readPersistedComposeProjectName();
    const projectNames = [...new Set([
      topLevelName,
      legacyDefaultName,
      persisted,
      this.normalizeComposeProjectName(this.stableComposeProjectName),
    ].filter((name): name is string => Boolean(name)))];

    return { projectNames, topLevelName, legacyDefaultName };
  }

  protected async hasRunningStateFile(): Promise<boolean> {
    try {
      await fs.promises.access(path.join(this.dir, this.RUNNING_STATE), fs.constants.F_OK);

      return true;
    } catch {
      return false;
    }
  }

  /** Reuse a persisted legacy project name when upgrading an existing recipe. */
  protected get composeProjectName(): string {
    return this._resolvedComposeProjectName ?? this.stableComposeProjectName;
  }

  protected get composeSpawnEnv(): Record<string, string> {
    return { ...this.spawnEnv, COMPOSE_PROJECT_NAME: this.composeProjectName };
  }

  /**
   * Mark each Compose-managed recipe resource so cleanup is independent of
   * whichever project name a recipe or an older release used.
   */
  protected addRecipeOwnershipLabels(composeText: string): string {
    try {
      const document = yaml.parse(composeText) as Record<string, any> | undefined;

      if (!document || typeof document !== 'object') {
        return composeText;
      }

      let changed = false;
      const addLabel = (labels: unknown): Record<string, string> | string[] => {
        if (Array.isArray(labels)) {
          const entries = labels.filter(label => typeof label !== 'string' ||
            (label !== RECIPE_OWNERSHIP_LABEL && !label.startsWith(`${ RECIPE_OWNERSHIP_LABEL }=`)));

          return [...entries, `${ RECIPE_OWNERSHIP_LABEL }=${ this.id }`];
        }

        return {
          ...(labels && typeof labels === 'object' ? labels : {}),
          [RECIPE_OWNERSHIP_LABEL]: this.id,
        };
      };

      const services = (document.services ?? {}) as Record<string, Record<string, unknown> | null | undefined>;
      const volumes = (document.volumes ?? {}) as Record<string, Record<string, unknown> | null | undefined>;

      for (const service of Object.values(services)) {
        if (!service || typeof service !== 'object') {
          continue;
        }
        service.labels = addLabel(service.labels);
        changed = true;
      }

      for (const [name, volume] of Object.entries(volumes)) {
        if (volume && typeof volume === 'object' && volume.external) {
          // External volumes are owned outside this recipe and must remain untouched.
          continue;
        }
        const volumeConfig: Record<string, unknown> = volume && typeof volume === 'object' ? volume : {};

        volumeConfig.labels = addLabel(volumeConfig.labels);
        volumes[name] = volumeConfig;
        document.volumes = volumes;
        changed = true;
      }

      return changed ? yaml.stringify(document) : composeText;
    } catch (error) {
      // If an unsupported Compose extension cannot be round-tripped, preserve
      // its original file. The project/working-directory labels remain a fallback.
      sullaLog({ topic: 'extensions', level: 'warn', message: `Could not add ownership labels to Compose resources for ${ this.id }`, error });

      return composeText;
    }
  }

  protected async runDockerCommand(args: string[], env = this.composeSpawnEnv): Promise<string> {
    const { stdout } = await spawnFile('docker', args, {
      stdio: 'pipe',
      cwd:   this.dir,
      env,
    });

    return stdout;
  }

  protected async readComposeConfiguration(composePath: string): Promise<Record<string, any>> {
    let raw: string;

    try {
      raw = await fs.promises.readFile(composePath, 'utf-8');
    } catch (error) {
      // A partially installed recipe may have no compose file. Ownership labels,
      // working-directory and persisted-project signals still find its resources,
      // so a missing file must not block uninstall.
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return {};
      }
      throw error;
    }
    // Ownership discovery needs literal Compose keys, not user secrets. Replace
    // template values with a YAML-safe sentinel instead of resolving credentials.
    const sanitized = raw.replace(/\{\{\s*[^}]+?\s*\}\}/g, '__SULLA_RECIPE_TEMPLATE__');
    const configuration = yaml.parse(sanitized) as Record<string, any> | undefined;

    return configuration && typeof configuration === 'object' ? configuration : {};
  }

  protected async listDockerResourceNames(resource: 'container' | 'volume', filters: string[]): Promise<string[]> {
    const args = resource === 'container' ? ['ps', '--all', '--quiet'] : ['volume', 'ls', '--quiet'];

    for (const filter of filters) {
      args.push('--filter', filter);
    }

    const output = await this.runDockerCommand(args);

    return output.split(/\r?\n/).map(value => value.trim()).filter(Boolean);
  }

  protected escapeDockerNameFilter(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  protected async listRecipeComposeContainers(composePath: string): Promise<{ ids: string[]; projects: string[]; exclusiveProjects: string[] }> {
    const configuration = await this.readComposeConfiguration(composePath);
    const projectCandidates = await this.getRecipeComposeProjectCandidates(composePath, configuration);
    const services = configuration.services ?? {};
    const serviceNames = new Set(Object.keys(services));
    const serviceImages = new Map<string, string>();

    for (const [name, service] of Object.entries(services) as [string, any][]) {
      if (typeof service?.image === 'string') {
        serviceImages.set(name, service.image);
      }
    }
    const explicitNames = Object.values(services)
      .map((service: any) => service?.container_name)
      .filter((name: unknown): name is string => typeof name === 'string' && name.length > 0 &&
        !name.includes('$') && !name.includes('__SULLA_RECIPE_TEMPLATE__'));
    const ids = new Set(await this.listDockerResourceNames('container', ['label=com.docker.compose.project']));
    const projects = new Set<string>();

    for (const filter of [
      `label=${ RECIPE_OWNERSHIP_LABEL }=${ this.id }`,
      `label=com.docker.compose.project.working_dir=${ this.dir }`,
      `label=com.docker.compose.project.config_files=${ composePath }`,
    ]) {
      for (const id of await this.listDockerResourceNames('container', [filter])) {
        ids.add(id);
      }
    }

    // Old recipes may set container_name, but were launched with a different
    // project name. Resolve those containers first, then include their project.
    for (const name of explicitNames) {
      for (const id of await this.listDockerResourceNames('container', [`name=^/${ this.escapeDockerNameFilter(name) }$`])) {
        ids.add(id);
      }
    }

    if (ids.size === 0) {
      return { ids: [], projects: [...projects], exclusiveProjects: [] };
    }

    const inspection = await this.runDockerCommand([
      'inspect', '--format', '{{.Id}}\t{{.Name}}\t{{json .Config.Labels}}\t{{.Config.Image}}', ...ids,
    ]);
    const containers: { id: string; name: string; labels: Record<string, string>; image: string; owned: boolean; exclusiveOwnership: boolean }[] = [];
    let inspectionComplete = true;

    for (const row of inspection.split(/\r?\n/).filter(Boolean)) {
      const [id, name, rawLabels, image] = row.split('\t');

      if (!id || !name || !rawLabels || !image) {
        inspectionComplete = false;
        continue;
      }

      try {
        const labels = JSON.parse(rawLabels) as Record<string, string> | null;

        if (!labels || typeof labels !== 'object') {
          inspectionComplete = false;
          continue;
        }

        containers.push({
          id,
          name,
          labels,
          image,
          owned:  false,
          exclusiveOwnership: false,
        });
      } catch {
        inspectionComplete = false;
      }
    }

    if (containers.length !== ids.size) {
      inspectionComplete = false;
    }

    const composeFiles = (labels: Record<string, string>) => (labels['com.docker.compose.project.config_files'] ?? '')
      .split(',')
      .map(file => file.trim())
      .filter(Boolean);
    const pathMatches = (value: string | undefined, expected: string) => {
      if (!value) {
        return false;
      }
      try {
        return path.resolve(value) === path.resolve(expected);
      } catch {
        return false;
      }
    };
    const directory = path.resolve(this.dir);
    const targetIds = new Set<string>();
    const exclusiveOwnershipProjects = new Set<string>();

    for (const container of containers) {
      const project = container.labels['com.docker.compose.project'];
      const workingDirectoryMatches = pathMatches(container.labels['com.docker.compose.project.working_dir'], directory);
      const configMatches = composeFiles(container.labels).some(file => pathMatches(file, composePath) ||
        (path.resolve(path.dirname(file)) === directory && path.basename(file).startsWith('.sulla-compose-')));
      const nameMatches = explicitNames.includes(container.name.replace(/^\/+/, '')) && Boolean(project);
      const ownershipLabel = container.labels[RECIPE_OWNERSHIP_LABEL];
      const foreignOwnershipLabel = Boolean(ownershipLabel && ownershipLabel !== this.id);
      const exclusiveOwnership = !foreignOwnershipLabel &&
        (ownershipLabel === this.id || workingDirectoryMatches || configMatches || nameMatches);

      container.exclusiveOwnership = exclusiveOwnership;
      if (exclusiveOwnership && project) {
        exclusiveOwnershipProjects.add(project);
      }
    }

    const knownProjects = new Set([...projectCandidates.projectNames, ...exclusiveOwnershipProjects]);

    for (const container of containers) {
      const project = container.labels['com.docker.compose.project'];
      const serviceName = container.labels['com.docker.compose.service'];
      const expectedImage = serviceName ? serviceImages.get(serviceName) : undefined;
      const ownershipLabel = container.labels[RECIPE_OWNERSHIP_LABEL];
      const workingDirectory = container.labels['com.docker.compose.project.working_dir'];
      const configFiles = composeFiles(container.labels);
      const workingDirectoryMatches = pathMatches(workingDirectory, directory);
      const configMatches = configFiles.some(file => pathMatches(file, composePath) ||
        (path.resolve(path.dirname(file)) === directory && path.basename(file).startsWith('.sulla-compose-')));
      const conflictingOwnershipSignal = Boolean(
        (ownershipLabel && ownershipLabel !== this.id) ||
        (workingDirectory && !workingDirectoryMatches) ||
        (configFiles.length > 0 && !configMatches && !workingDirectoryMatches),
      );
      const imageMatches = Boolean(expectedImage && !expectedImage.includes('$') &&
        !expectedImage.includes('__SULLA_RECIPE_TEMPLATE__') && container.image === expectedImage);
      const generatedNameMatches = Boolean(!conflictingOwnershipSignal && project && knownProjects.has(project) && serviceName && serviceNames.has(serviceName) &&
        imageMatches &&
        new RegExp(`^/?${ this.escapeDockerNameFilter(project) }[-_]${ this.escapeDockerNameFilter(serviceName) }[-_]\\d+$`).test(container.name));
      const owned = container.exclusiveOwnership || generatedNameMatches;

      container.owned = owned;

      if (owned) {
        targetIds.add(container.id);
        if (project) {
          projects.add(project);
        }
      }
    }

    // A shared legacy project (commonly the temp directory's default name) can
    // contain multiple recipes. Expand only when every inspected container in
    // that project independently proves ownership by this recipe.
    const exclusiveProjects = [...projects].filter(project => {
      const projectContainers = containers.filter(container => container.labels['com.docker.compose.project'] === project);

      return inspectionComplete && projectContainers.length > 0 && projectContainers.every(container => container.exclusiveOwnership);
    });

    for (const container of containers) {
      if (exclusiveProjects.includes(container.labels['com.docker.compose.project'])) {
        targetIds.add(container.id);
      }
    }

    return { ids: [...targetIds], projects: [...projects], exclusiveProjects };
  }

  protected async listRecipeComposeVolumeCandidates(
    projects: string[],
    composePath: string,
    configuration?: Record<string, any>,
  ): Promise<{ names: Set<string>; externalNames: Set<string>; declaredVolumeKeys: Set<string>; projectsWithVolumes: Set<string> }> {
    const compose = configuration ?? await this.readComposeConfiguration(composePath);
    const externalNames = new Set<string>();
    const explicitNames = new Set<string>();
    const declaredVolumeKeys = new Set<string>();

    for (const [key, volume] of Object.entries(compose.volumes ?? {}) as [string, any][]) {
      const name = typeof volume?.external?.name === 'string' ? volume.external.name :
        typeof volume?.name === 'string' ? volume.name : key;

      if (volume?.external) {
        externalNames.add(name);
      } else {
        declaredVolumeKeys.add(key);
        if (typeof volume?.name === 'string' && !volume.name.includes('$') && !volume.name.includes('__SULLA_RECIPE_TEMPLATE__')) {
          explicitNames.add(volume.name);
        }
      }
    }

    const names = new Set<string>();
    const projectCandidates = await this.getRecipeComposeProjectCandidates(composePath, compose);
    const candidateProjects = new Set([...projects, ...projectCandidates.projectNames]);
    const projectsWithVolumes = new Set<string>();

    // Even ownership-labelled volumes must still correspond to a declared key.
    for (const key of declaredVolumeKeys) {
      for (const name of await this.listDockerResourceNames('volume', [
        `label=${ RECIPE_OWNERSHIP_LABEL }=${ this.id }`,
        `label=com.docker.compose.volume=${ key }`,
      ])) {
        names.add(name);
      }
    }

    for (const name of explicitNames) {
      for (const volumeName of await this.listDockerResourceNames('volume', [`name=^${ this.escapeDockerNameFilter(name) }$`])) {
        names.add(volumeName);
      }
    }

    // New stable installs can use explicitly named volumes, so their Compose
    // labels are useful evidence even when the volume name has no project prefix.
    for (const key of declaredVolumeKeys) {
      const stableNames = await this.listDockerResourceNames('volume', [
        `label=com.docker.compose.project=${ this.stableComposeProjectName }`,
        `label=com.docker.compose.volume=${ key }`,
      ]);

      if (stableNames.length > 0) {
        projectsWithVolumes.add(this.stableComposeProjectName);
      }
      for (const name of stableNames) {
        names.add(name);
      }
    }

    // Legacy Compose volumes are named <project>_<volumeKey>. Restrict these
    // candidates to keys declared by this recipe; project labels alone are not
    // enough to establish ownership in a shared project. The tmp candidate is
    // intentionally included for recipes that were templated into os.tmpdir().
    for (const project of candidateProjects) {
      for (const key of declaredVolumeKeys) {
        const volumeName = `${ project }_${ key }`;
        const matchingNames = await this.listDockerResourceNames('volume', [
          `name=^${ this.escapeDockerNameFilter(volumeName) }$`,
        ]);

        if (matchingNames.length > 0) {
          projectsWithVolumes.add(project);
        }
        for (const name of matchingNames) {
          names.add(name);
        }
      }
    }

    return { names, externalNames, declaredVolumeKeys, projectsWithVolumes };
  }

  protected async listRecipeComposeVolumes(projects: string[], composePath: string, containerIds: string[]): Promise<string[]> {
    const { names, externalNames } = await this.listRecipeComposeVolumeCandidates(projects, composePath);
    // Older releases resolved every templated recipe into os.tmpdir(), so the
    // tmp-dir project's <project>_<key> volumes may be shared by several recipes.
    // Never delete that shared legacy data automatically.
    const sharedLegacyProject = this.normalizeComposeProjectName(path.basename(os.tmpdir()));

    const removalIds = new Set(containerIds);
    const ownedNames: string[] = [];

    for (const name of names) {
      if (externalNames.has(name)) {
        continue;
      }

      if (sharedLegacyProject && name.startsWith(`${ sharedLegacyProject }_`)) {
        sullaLog({ topic: 'extensions', level: 'warn', message: `Keeping legacy volume ${ name } for ${ this.id }; older releases shared the ${ sharedLegacyProject } project across recipes` });
        continue;
      }

      const mountedBy = await this.listDockerResourceNames('container', [`volume=${ name }`]);

      if (mountedBy.some(id => !removalIds.has(id))) {
        sullaLog({ topic: 'extensions', level: 'warn', message: `Keeping recipe volume ${ name } for ${ this.id }; another container still uses it` });
        continue;
      }

      ownedNames.push(name);
    }

    return ownedNames;
  }

  protected async readPersistedComposeProjectName(): Promise<string | undefined> {
    try {
      const state = JSON.parse(await fs.promises.readFile(path.join(this.dir, this.RUNNING_STATE), 'utf-8')) as { composeProjectName?: unknown };
      const name = state?.composeProjectName;

      return this.normalizeComposeProjectName(name);
    } catch {
      return undefined;
    }
  }

  protected async persistComposeProjectName(name: string): Promise<void> {
    const state = await this.getRunningState();

    await fs.promises.writeFile(
      path.join(this.dir, this.RUNNING_STATE),
      JSON.stringify({ state, composeProjectName: name }),
      'utf-8',
    );
    this._shouldPersistComposeProjectName = true;
  }

  protected async resolveComposeProjectName(
    composePath: string,
    existingContainers?: { ids: string[]; projects: string[]; exclusiveProjects: string[] },
    options?: { allowFreshInstallFallback?: boolean },
  ): Promise<string> {
    // status() polls this; reuse the in-memory choice and only re-inventory
    // Docker when start() may establish a fresh install's identity.
    if (this._resolvedComposeProjectName && !options?.allowFreshInstallFallback) {
      return this._resolvedComposeProjectName;
    }

    const persisted = await this.readPersistedComposeProjectName();
    const configuration = await this.readComposeConfiguration(composePath);
    const candidates = await this.getRecipeComposeProjectCandidates(composePath, configuration, persisted);
    const containers = existingContainers ?? await this.listRecipeComposeContainers(composePath);
    const projects = [...new Set(containers.projects)];
    const volumeCandidates = await this.listRecipeComposeVolumeCandidates(projects, composePath, configuration);
    const volumeProject = candidates.projectNames.find(project => volumeCandidates.projectsWithVolumes.has(project));
    const stateExists = await this.hasRunningStateFile();
    const stableProjectName = this.normalizeComposeProjectName(this.stableComposeProjectName);
    let selected: string;

    if (projects.length > 1) {
      throw new Error(`Recipe ${ this.id } has containers in multiple Compose projects (${ projects.join(', ') }); refusing to switch project names`);
    }

    // A Compose top-level name is part of the file's explicit runtime config;
    // don't replace it with Sulla's stable fallback.
    if (candidates.topLevelName) {
      selected = candidates.topLevelName;
    } else if (persisted && (persisted !== stableProjectName || !volumeProject)) {
      selected = persisted;
    } else if (volumeProject) {
      // Prefer data-backed legacy candidates over a generated name or a
      // container-only project. This recovers volumes after `compose down`.
      selected = volumeProject;
    } else if (projects.length === 1) {
      selected = projects[0];
    } else if (stateExists && candidates.legacyDefaultName) {
      // Older installs may have been stopped with `compose down` and no
      // remaining resources. Preserve their pre-stable default, but don't
      // mistake this fallback for proof or persist it from a status check.
      selected = candidates.legacyDefaultName;
    } else {
      selected = this.stableComposeProjectName;
    }

    this._resolvedComposeProjectName = selected;
    const selectedHasResourceEvidence = projects.includes(selected) || volumeCandidates.projectsWithVolumes.has(selected);
    const freshInstallStart = options?.allowFreshInstallFallback === true && !stateExists;
    const explicitProjectName = selected === candidates.topLevelName;

    // Status can persist resource-backed choices, but it must not turn a
    // convenience fallback into permanent recipe identity.
    this._shouldPersistComposeProjectName = persisted === selected || selectedHasResourceEvidence || freshInstallStart || explicitProjectName;

    if (persisted !== selected && (selectedHasResourceEvidence || freshInstallStart)) {
      await this.persistComposeProjectName(selected);
    }

    return selected;
  }

  /**
   * Collapse repetitive command output into a compact, readable summary.
   */
  protected summarizeCommandOutput(output: string, maxLines = 30): string {
    const lines = output
      .split(/\r?\n|\r/g)
      .map(line => line.trim())
      .filter(Boolean);

    if (lines.length === 0) {
      return '';
    }

    const counts = new Map<string, number>();

    for (const line of lines) {
      counts.set(line, (counts.get(line) ?? 0) + 1);
    }

    const batched = Array.from(counts.entries()).map(([line, count]) => {
      return count > 1 ? `${ line } (x${ count })` : line;
    });
    const visible = batched.slice(0, maxLines);

    if (batched.length > maxLines) {
      visible.push(`... (${ batched.length - maxLines } more lines batched)`);
    }

    return visible.join('\n');
  }

  /**
   * Resolve {{variables}} in the compose file in-memory and write to a short-lived
   * temp file (mode 0o600). The caller MUST delete it after use.
   * Returns the permanent compose path unchanged if there are no variables to resolve.
   */
  protected async resolveComposeToTemp(): Promise<string> {
    const composeFile = this._manifest?.compose?.composeFile || 'docker-compose.yml';
    const composePath = path.join(this.dir, composeFile);

    let raw: string;

    try {
      raw = await fs.promises.readFile(composePath, 'utf-8');
    } catch {
      return composePath;
    }

    const resolved = this.addRecipeOwnershipLabels(await this.resolveVariables(raw));

    if (resolved === raw) {
      return composePath;
    }

    // Keep the short-lived config beside the recipe so Compose's project and
    // relative-path discovery stays scoped to this recipe, not /tmp.
    const tmpPath = path.join(this.dir, `.sulla-compose-${ crypto.randomUUID() }.yml`);

    try {
      await fs.promises.writeFile(tmpPath, resolved, { encoding: 'utf-8', mode: 0o600 });
    } catch (error) {
      await fs.promises.unlink(tmpPath).catch(() => {});
      throw error;
    }
    this.activeResolvedComposeFiles.add(tmpPath);
    sullaLog({ topic: 'extensions', level: 'debug', message: `[${ this.id }] compose resolved to temp (deleted after use)` });

    return tmpPath;
  }

  protected async removeResolvedComposeFile(composePath: string): Promise<void> {
    this.activeResolvedComposeFiles.delete(composePath);

    try {
      await fs.promises.unlink(composePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        sullaLog({ topic: 'extensions', level: 'warn', message: `Could not remove a resolved compose file for ${ this.id }`, error });
        throw error;
      }
    }
  }

  protected async cleanupStaleResolvedComposeFiles(): Promise<void> {
    let entries: string[];

    try {
      entries = await fs.promises.readdir(this.dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return;
      }
      throw error;
    }

    for (const entry of entries) {
      if (!/^\.sulla-compose-.*\.yml$/.test(entry)) {
        continue;
      }

      const composePath = path.join(this.dir, entry);

      if (!this.activeResolvedComposeFiles.has(composePath)) {
        await this.removeResolvedComposeFile(composePath);
      }
    }
  }

  async start(): Promise<void> {
    const manifest = await this.getManifest();
    await this.cleanupStaleResolvedComposeFiles();
    const cmd = manifest.commands?.start;

    if (!cmd) {
      console.debug(`No start command for ${ this.id }`);

      return;
    }

    // Refresh .env before starting so settings changes take effect
    await this.writeEnvFile();

    // Resolve {{secrets}} in the compose file in-memory — never written permanently to disk.
    const composeFile = this._manifest?.compose?.composeFile || 'docker-compose.yml';
    const permanentComposePath = path.join(this.dir, composeFile);
    await this.resolveComposeProjectName(permanentComposePath, undefined, { allowFreshInstallFallback: true });

    sullaLog({ topic: 'extensions', level: 'info', message: `Starting ${ this.id }`, data: { cwd: this.dir } });

    let tempComposePath = permanentComposePath;

    try {
      tempComposePath = await this.resolveComposeToTemp();
      let resolved = this.resolveCommand(cmd);

      if (tempComposePath !== permanentComposePath) {
        resolved = resolved.replace(this.shellQuote(permanentComposePath), this.shellQuote(tempComposePath));
      }

      const { stdout, stderr } = await spawnFile('/bin/sh', ['-c', resolved], { stdio: 'pipe', cwd: this.dir, env: this.composeSpawnEnv });

      if (stdout) {
        const summarizedStdout = this.summarizeCommandOutput(stdout);

        if (summarizedStdout) {
          sullaLog({ topic: 'extensions', level: 'debug', message: `[${ this.id } start stdout]\n${ summarizedStdout }` });
        }
      }
      if (stderr) {
        const summarizedStderr = this.summarizeCommandOutput(stderr);

        if (summarizedStderr) {
          sullaLog({ topic: 'extensions', level: 'debug', message: `[${ this.id } start stderr]\n${ summarizedStderr }` });
        }
      }
    } catch (err: any) {
      const stderr = err?.stderr || '';
      sullaLog({ topic: 'extensions', level: 'error', message: `Failed to start ${ this.id }: ${ err.message || err }${ stderr ? `\n${ stderr }` : '' }` });
      throw err;
    } finally {
      if (tempComposePath !== permanentComposePath) {
        await this.removeResolvedComposeFile(tempComposePath);
      }
      await this.cleanupStaleResolvedComposeFiles();
    }
    sullaLog({ topic: 'extensions', level: 'info', message: `Started ${ this.id } successfully` });

    // Persist running state so we can restore on app restart
    await this.saveRunningState('running');
  }

  async stop(): Promise<void> {
    const manifest = await this.getManifest();
    const cmd = manifest.commands?.stop;

    if (!cmd) {
      console.debug(`No stop command for ${ this.id }`);

      return;
    }

    const composeFile = manifest.compose?.composeFile || 'docker-compose.yml';
    let resolved = this.resolveCommand(cmd);

    sullaLog({ topic: 'extensions', level: 'info', message: `Stopping ${ this.id }`, data: { command: resolved, cwd: this.dir } });

    try {
      await this.resolveComposeProjectName(path.join(this.dir, composeFile));
      resolved = this.resolveCommand(cmd);
      const { stdout, stderr } = await spawnFile('/bin/sh', ['-c', resolved], { stdio: 'pipe', cwd: this.dir, env: this.composeSpawnEnv });

      if (stdout) {
        sullaLog({ topic: 'extensions', level: 'debug', message: `[${ this.id } stop stdout] ${ stdout.trim() }` });
      }
      if (stderr) {
        sullaLog({ topic: 'extensions', level: 'debug', message: `[${ this.id } stop stderr] ${ stderr.trim() }` });
      }
      sullaLog({ topic: 'extensions', level: 'info', message: `Stopped ${ this.id } successfully` });
    } catch (err: any) {
      const stderr = err?.stderr || '';

      sullaLog({ topic: 'extensions', level: 'warn', message: `Stop command for ${ this.id } failed (exit code ${ err?.code ?? '?' }): ${ err.message || err }${ stderr ? `\n${ stderr }` : '' }` });
    }

    // Persist stopped state so we don't auto-start on app restart.
    // This runs even if the stop command failed — the user's intent was to
    // stop, and a missing docker CLI (code 127) means the container engine
    // isn't running anyway.
    await this.saveRunningState('stopped');
  }

  async restart(): Promise<void> {
    const manifest = await this.getManifest();
    const cmd = manifest.commands?.restart;

    if (!cmd) {
      await this.stop();
      await this.start();

      return;
    }

    const composeFile = manifest.compose?.composeFile || 'docker-compose.yml';

    await this.resolveComposeProjectName(path.join(this.dir, composeFile));

    const resolved = this.resolveCommand(cmd);

    sullaLog({ topic: 'extensions', level: 'info', message: `Restarting ${ this.id }`, data: { command: resolved, cwd: this.dir } });
    const { stdout, stderr } = await spawnFile('/bin/sh', ['-c', resolved], { stdio: 'pipe', cwd: this.dir, env: this.composeSpawnEnv });

    if (stdout) {
      sullaLog({ topic: 'extensions', level: 'debug', message: `[${ this.id } restart stdout] ${ stdout.trim() }` });
    }
    if (stderr) {
      sullaLog({ topic: 'extensions', level: 'debug', message: `[${ this.id } restart stderr] ${ stderr.trim() }` });
    }
    sullaLog({ topic: 'extensions', level: 'info', message: `Restarted ${ this.id } successfully` });
  }

  async status(): Promise<string> {
    const manifest = await this.getManifest();
    const cmd = manifest.commands?.status;

    if (!cmd) {
      return 'unknown';
    }

    const composeFile = manifest.compose?.composeFile || 'docker-compose.yml';
    const resolved = this.resolveCommand(cmd);

    try {
      await this.resolveComposeProjectName(path.join(this.dir, composeFile));
      const result = await spawnFile('/bin/sh', ['-c', resolved], { stdio: 'pipe', cwd: this.dir, env: this.composeSpawnEnv });

      return (result as any).stdout?.toString?.() ?? 'running';
    } catch {
      return 'stopped';
    }
  }

  // ─── Uninstall ──────────────────────────────────────────────────────

  async uninstall(options?: { deleteData?: boolean }): Promise<boolean> {
    await this.cleanupStaleResolvedComposeFiles();

    if (!(await this.isInstalled())) {
      return false;
    }

    const deleteData = options?.deleteData ?? false;

    sullaLog({ topic: 'extensions', level: 'info', message: `Uninstalling recipe extension ${ this.id }`, data: { deleteData } });

    const composeFile = this._manifest?.compose?.composeFile || 'docker-compose.yml';
    const composePath = path.join(this.dir, composeFile);
    const cleanupErrors: string[] = [];
    let projects: string[] = [];
    let exclusiveProjects: string[] = [];
    let containerIds: string[] = [];
    let containerDiscovery: { ids: string[]; projects: string[]; exclusiveProjects: string[] } | undefined;

    try {
      const containers = await this.listRecipeComposeContainers(composePath);

      containerDiscovery = containers;
      projects = containers.projects;
      exclusiveProjects = containers.exclusiveProjects;
      containerIds = containers.ids;
      if (containers.ids.length > 0) {
        // Give services a graceful stop; force-removal below is the fallback.
        try {
          await this.runDockerCommand(['stop', '--time', '10', ...containers.ids]);
        } catch (error) {
          sullaLog({ topic: 'extensions', level: 'warn', message: `Graceful container stop failed for ${ this.id }; forcing removal`, error });
        }
        await this.runDockerCommand(['rm', '--force', ...containers.ids]);
      }
      sullaLog({ topic: 'extensions', level: 'info', message: `Removed ${ containers.ids.length } recipe containers for ${ this.id }` });
    } catch (error) {
      cleanupErrors.push(`containers: ${ error instanceof Error ? error.message : String(error) }`);
      sullaLog({ topic: 'extensions', level: 'error', message: `Failed to remove recipe containers for ${ this.id }`, error });
    }

    if (deleteData) {
      try {
        if (!containerDiscovery) {
          throw new Error('container ownership discovery failed; skipping volume removal');
        }

        const persistedProject = projects.length === 0 ? await this.readPersistedComposeProjectName() : undefined;
        const volumeProjects = [...new Set([...projects, persistedProject])].filter((project): project is string => Boolean(project));

        const volumes = await this.listRecipeComposeVolumes(volumeProjects, composePath, containerIds);

        if (volumes.length > 0) {
          await this.runDockerCommand(['volume', 'rm', ...volumes]);
        }
        sullaLog({ topic: 'extensions', level: 'info', message: `Removed ${ volumes.length } recipe volumes for ${ this.id }` });
      } catch (error) {
        cleanupErrors.push(`volumes: ${ error instanceof Error ? error.message : String(error) }`);
        sullaLog({ topic: 'extensions', level: 'error', message: `Failed to remove recipe volumes for ${ this.id }`, error });
      }
    }

    if (cleanupErrors.length > 0) {
      // Preserve the installed marker and manifest so status cannot claim an
      // uninstall succeeded while Docker resources are still present.
      throw new Error(`Failed to uninstall ${ this.id }; Docker cleanup failed (${ cleanupErrors.join('; ') })`);
    }

    // Compose down can remove other recipes' containers when both recipes use
    // the same legacy project. Only run it for projects proven exclusive above.
    if (exclusiveProjects.length > 0) {
      let imageComposePath = composePath;

      try {
        imageComposePath = await this.resolveComposeToTemp();

        for (const project of exclusiveProjects) {
          try {
            await this.runDockerCommand([
              'compose', '--project-name', project, '--file', imageComposePath, 'down', '--rmi', 'all', '--remove-orphans',
            ]);
            sullaLog({ topic: 'extensions', level: 'debug', message: `Removed Compose images for ${ this.id } project ${ project }` });
          } catch (error) {
            sullaLog({ topic: 'extensions', level: 'warn', message: `Could not remove Compose images for ${ this.id } project ${ project }`, error });
          }
        }
      } catch (error) {
        sullaLog({ topic: 'extensions', level: 'warn', message: `Could not prepare resolved Compose file for image cleanup of ${ this.id }`, error });
      } finally {
        if (imageComposePath !== composePath) {
          await this.removeResolvedComposeFile(imageComposePath);
        }
        await this.cleanupStaleResolvedComposeFiles();
      }
    }

    // Remove extension directory contents, preserving data/ unless requested.
    try {
      const entries = await fs.promises.readdir(this.dir);

      for (const entry of entries) {
        if (entry === 'data' && !deleteData) {
          continue;
        }
        await fs.promises.rm(path.join(this.dir, entry), { recursive: true, maxRetries: 3 });
      }
    } catch (ex: any) {
      if ((ex as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw ex;
      }
    }

    // Clear caches
    this._metadata = undefined;
    this._labels = undefined;
    this._manifest = undefined;

    mainEvents.emit('settings-write', {
      application: { extensions: { installed: { [this.id]: undefined } } },
    });

    sullaLog({ topic: 'extensions', level: 'info', message: `Recipe extension ${ this.id } uninstalled. Containers removed. Local data/ ${ deleteData ? 'removed' : 'preserved' }.${ deleteData ? ' Docker volume cleanup finished.' : ' Docker volumes kept.' }` });

    return true;
  }

  // ─── Lifecycle ──────────────────────────────────────────────────────

  async isInstalled(): Promise<boolean> {
    try {
      await fs.promises.access(path.join(this.dir, this.INSTALLED_LOCK), fs.constants.F_OK);

      return true;
    } catch {
      return false;
    }
  }

  async shutdown(): Promise<void> {
    if (!(await this.isInstalled())) {
      return;
    }

    const state = await this.getRunningState();

    if (state !== 'running') {
      return;
    }

    // Stop containers gracefully so stateful services (postgres etc.) flush to disk.
    // We preserve the 'running' state file so startInstalledExtensions() re-starts
    // them on next app boot. We do NOT call saveRunningState('stopped') here.
    const manifest = await this.getManifest();
    const cmd = manifest.commands?.stop;

    if (!cmd) {
      return;
    }

    sullaLog({ topic: 'extensions', level: 'info', message: `Shutdown: stopping ${ this.id } for clean container shutdown` });

    try {
      const composeFile = manifest.compose?.composeFile || 'docker-compose.yml';

      await this.resolveComposeProjectName(path.join(this.dir, composeFile));
      await spawnFile('/bin/sh', ['-c', this.resolveCommand(cmd)], { stdio: 'pipe', cwd: this.dir, env: this.composeSpawnEnv });
      sullaLog({ topic: 'extensions', level: 'info', message: `Shutdown: ${ this.id } containers stopped cleanly` });
    } catch (err: any) {
      sullaLog({ topic: 'extensions', level: 'warn', message: `Shutdown: stop command for ${ this.id } failed (non-fatal): ${ err.message || err }` });
    }
  }

  // ─── Running State Persistence ──────────────────────────────────────

  /**
   * Save the desired running state and, when supported by evidence, its project.
   * This is read on next app launch to decide whether to auto-start; the reader
   * remains compatible with the earlier plain-text state format.
   */
  protected async saveRunningState(state: 'running' | 'stopped'): Promise<void> {
    try {
      await fs.promises.writeFile(
        path.join(this.dir, this.RUNNING_STATE),
        JSON.stringify({
          state,
          ...(this._resolvedComposeProjectName && this._shouldPersistComposeProjectName ? { composeProjectName: this._resolvedComposeProjectName } : {}),
        }),
        'utf-8',
      );
    } catch (ex) {
      sullaLog({ topic: 'extensions', level: 'warn', message: `Failed to save running state for ${ this.id }`, error: ex });
    }
  }

  /**
   * Read the persisted running state.  Returns 'running' if no state file
   * exists (default: auto-start after first install).
   */
  async getRunningState(): Promise<'running' | 'stopped'> {
    try {
      const stored = (await fs.promises.readFile(
        path.join(this.dir, this.RUNNING_STATE),
        'utf-8',
      )).trim();
      let state = stored;

      try {
        const parsed = JSON.parse(stored) as { state?: unknown };

        if (parsed && typeof parsed === 'object' && typeof parsed.state === 'string') {
          state = parsed.state;
        }
      } catch {
        // Earlier releases stored the state as the plain text "running" or "stopped".
      }

      return state === 'stopped' ? 'stopped' : 'running';
    } catch {
      return 'running';
    }
  }
}

/**
 * Create a RecipeExtensionImpl from a marketplace catalog entry.
 * Returns undefined if the entry does not have an installable URL.
 */
export async function createRecipeExtension(
  slug: string,
  version: string,
): Promise<RecipeExtensionImpl | undefined> {
  const entries = await fetchMarketplaceData();
  const entry = entries.find(e => e.slug === slug);

  if (!entry?.installable) {
    return undefined;
  }

  return new RecipeExtensionImpl(slug, version, entry);
}

/**
 * Create a RecipeExtensionImpl from a recipe already present on disk
 * (no catalog fetch required). Used by the sulla/v3 marketplace install
 * flow — the bundle zip has been extracted to `extensionDir`, so we
 * synthesize a MarketplaceEntry from the local installation.yaml instead
 * of hitting the sulla-recipes GitHub catalog.
 *
 * Caller should then invoke `.installFromLocalAssets(extensionDir)` on
 * the returned impl to run the (GitHub-fetch-free) install pipeline.
 */
export async function createRecipeExtensionFromLocalDir(
  extensionDir: string,
): Promise<RecipeExtensionImpl> {
  const manifestPath = path.join(extensionDir, 'installation.yaml');
  let manifestText: string;

  try {
    manifestText = await fs.promises.readFile(manifestPath, 'utf-8');
  } catch {
    throw new ExtensionErrorImpl(
      ExtensionErrorCode.FILE_NOT_FOUND,
      `installation.yaml not found at ${ manifestPath }`,
    );
  }

  let manifest: InstallationManifest;

  try {
    manifest = yaml.parse(manifestText) as InstallationManifest;
  } catch (err) {
    throw new ExtensionErrorImpl(
      ExtensionErrorCode.INVALID_METADATA,
      `installation.yaml is not valid YAML at ${ manifestPath }: ${ err instanceof Error ? err.message : String(err) }`,
    );
  }

  if (!manifest?.id || !manifest?.version) {
    throw new ExtensionErrorImpl(
      ExtensionErrorCode.INVALID_METADATA,
      `installation.yaml is missing required fields (id, version) at ${ manifestPath }`,
    );
  }

  // Synthesize a minimal catalog entry. The UI reads this for card metadata;
  // fields not available from a local recipe (publisher, containerd flag)
  // fall back to sensible defaults.
  const syntheticEntry: MarketplaceEntry = {
    slug:                  manifest.id,
    version:               String(manifest.version),
    containerd_compatible: false,
    labels:                {},
    title:                 manifest.name ?? manifest.id,
    logo:                  manifest.icon ?? '',
    publisher:             '',
    short_description:     manifest.description ?? '',
  };

  return new RecipeExtensionImpl(manifest.id, manifest.version, syntheticEntry);
}
