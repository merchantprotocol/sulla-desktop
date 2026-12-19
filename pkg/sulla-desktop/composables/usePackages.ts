// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * usePackages — controller for the Packages screen (formerly the
 * Marketplace tab). A package is one use case in one download: it bundles
 * the agents, skills, routines, functions, integrations and recipes it
 * needs.
 *
 *   load()            → marketplace-browse { kind: 'package' }
 *   loadDetail(id)    → marketplace-detail (manifest carries description_md + contents)
 *   loadInstalled()   → packages:list-installed
 *   install(id)       → packages:install { templateId }  (all-or-nothing)
 *   update(slug, id)  → packages:update { slug, templateId } (in-place atomic update)
 *   uninstall(slug)   → packages:uninstall { slug }
 *
 * Package fields (title, line, topic, icon, app, ...) are read from the
 * browse row first, then its `summary`, then the manifest, so the screen
 * keeps working whichever level the API ends up putting them on.
 */

import { computed, ref } from 'vue';

import { ipcRenderer } from '@pkg/utils/ipcRenderer';

import { PackageRowMapper } from './PackageRowMapper';
import { PackageUpdater } from './PackageUpdater';

export type PackageApp = 'none' | 'dashboard' | 'app';

export interface PackageRow {
  id:       string;
  slug:     string;
  name:     string;
  title:    string;
  line:     string;
  topic:    string;
  icon:     string;
  app:      PackageApp;
  where:    'both' | 'desktop';
  keywords: string[];
  version:  string;
  publisher: string;
  bundleSize: number;
  updatedAt: string;
  contents: PackageContentItem[];
  dashboardPort?: number;
}

export interface PackageContentItem {
  kind:        string;
  slug:        string;
  name:        string;
  version:     string;
  description: string;
  required:    boolean;
  containers:  string[];
  dataVolume:  string;
  targetPath?: string;
  seedOnly?:   string[];
  isFilesApp?: boolean;
  fileCount?:  number;
  appEntry?:   string;
}

export interface PackageDetail {
  row:           PackageRow;
  descriptionMd: string;
  contents:      PackageContentItem[];
  /** Kind of the template that was opened — non-packages arrive via old deep links. */
  templateKind:  string;
  raw:           Record<string, unknown>;
  manifest:      Record<string, unknown>;
}

export interface InstalledPackage {
  slug:        string;
  version:     string;
  name:        string;
  title:       string;
  icon:        string;
  installedAt: string;
  manifest:    Record<string, any>;
  active:      boolean;
  items:       { kind: string; slug: string }[];
}

export interface PackageInstallResult {
  ok:         boolean;
  package?:   { slug: string; version: string };
  installed?: { kind: string; slug: string }[];
  error?:     string;
}

export interface PackageUninstallResult {
  ok:       boolean;
  removed?: { kind: string; slug: string }[];
  error?:   string;
}

// ── IPC call boundary ────────────────────────────────────────────────
// `packages:*` handlers are built by the package-installer task (main
// process). STUB BOUNDARY: until those handlers are registered, Electron
// rejects with "No handler registered", which we turn into an honest
// "not available yet" answer. Remove the fallback once the installer
// lands; nothing else in the screen needs to change.
const invoke = ipcRenderer.invoke as unknown as (channel: string, ...args: unknown[]) => Promise<any>;

function isMissingHandler(err: unknown): boolean {
  return /no handler registered/i.test(err instanceof Error ? err.message : String(err));
}

const NOT_AVAILABLE = 'Installing abilities needs a newer Sulla Desktop. Update and try again.';

export const packagesIpc = {
  async install(templateId: string): Promise<PackageInstallResult> {
    try {
      return await invoke('packages:install', { templateId });
    } catch (err) {
      if (isMissingHandler(err)) return { ok: false, error: NOT_AVAILABLE }; // STUB BOUNDARY

      throw err;
    }
  },
  async update(slug: string, templateId: string, overwrite?: boolean): Promise<PackageInstallResult> {
    try {
      return await invoke('packages:update', {
        slug,
        templateId,
        ...(overwrite !== undefined ? { overwrite } : {}),
      });
    } catch (err) {
      if (isMissingHandler(err)) return { ok: false, error: NOT_AVAILABLE }; // STUB BOUNDARY

      throw err;
    }
  },
  async uninstall(slug: string, removeData = false): Promise<PackageUninstallResult> {
    try {
      return await invoke('packages:uninstall', { slug, removeData });
    } catch (err) {
      if (isMissingHandler(err)) return { ok: false, error: NOT_AVAILABLE }; // STUB BOUNDARY

      throw err;
    }
  },
  async setActive(slug: string, active: boolean): Promise<{ ok: boolean; active?: boolean; recipes?: string[]; error?: string }> {
    try {
      return await invoke('packages:set-active', { slug, active });
    } catch (err) {
      if (isMissingHandler(err)) return { ok: false, error: NOT_AVAILABLE };
      throw err;
    }
  },
  async listInstalled(): Promise<InstalledPackage[]> {
    try {
      const res = await invoke('packages:list-installed');

      return Array.isArray(res) ? res : [];
    } catch (err) {
      if (isMissingHandler(err)) return []; // STUB BOUNDARY

      throw err;
    }
  },
};

// ── Row normalization (see PackageRowMapper) ────────────────────────

/** @deprecated use PackageRowMapper.toPackageRow */
export const toPackageRow = (raw: Record<string, any>, manifestIn?: Record<string, unknown>): PackageRow =>
  PackageRowMapper.toPackageRow(raw, manifestIn);

/** @deprecated use PackageRowMapper.matches */
export const packageMatches = (row: PackageRow, query: string): boolean => PackageRowMapper.matches(row, query);

// ── Composable ───────────────────────────────────────────────────────

export function usePackages() {
  const packages = ref<PackageRow[]>([]);
  const isLoading = ref(false);
  const error = ref<string | null>(null);

  const detail = ref<PackageDetail | null>(null);
  const detailLoading = ref(false);
  const detailError = ref<string | null>(null);

  const installed = ref<InstalledPackage[]>([]);
  const installedError = ref<string | null>(null);
  const busySlug = ref<string | null>(null); // package currently installing / uninstalling

  const installedSlugs = computed(() => new Set(installed.value.map(p => p.slug)));

  async function load(): Promise<void> {
    isLoading.value = true;
    error.value = null;
    try {
      const res = await invoke('marketplace-browse', { kind: 'package', sort: 'popular', limit: 100 });
      if (res && 'error' in res) {
        // Until the marketplace API knows the `package` kind it rejects
        // the filter outright. That simply means nothing is published yet.
        if (/unknown kind/i.test(String(res.error))) {
          packages.value = [];
        } else {
          error.value = String(res.error);
          packages.value = [];
        }

        return;
      }
      packages.value = (res?.templates ?? [])
        .filter((t: Record<string, any>) => !t.kind || t.kind === 'package')
        .map((t: Record<string, any>) => toPackageRow(t));
    } catch (err) {
      error.value = err instanceof Error ? err.message : String(err);
      packages.value = [];
    } finally {
      isLoading.value = false;
    }
  }

  async function loadInstalled(): Promise<void> {
    try {
      installed.value = await packagesIpc.listInstalled();
      installedError.value = null;
    } catch (err) {
      // Never block browsing on this, but My Library must not claim to be empty when it failed to load.
      installedError.value = err instanceof Error ? err.message : String(err);
    }
  }

  async function loadDetail(id: string): Promise<void> {
    detailLoading.value = true;
    detailError.value = null;
    detail.value = null;
    try {
      const res = await invoke('marketplace-detail', id);
      if (!res || 'error' in res) {
        detailError.value = String(res?.error ?? 'Could not load that ability.');

        return;
      }
      const { manifest: rawManifest, ...rawRow } = PackageRowMapper.obj(res.template);
      const manifest = PackageRowMapper.obj(rawManifest);

      detail.value = {
        row:           toPackageRow(rawRow, manifest),
        descriptionMd: PackageRowMapper.str(manifest.description_md, PackageRowMapper.obj(manifest.spec).description_md),
        contents:      PackageRowMapper.toContents(manifest),
        templateKind:  PackageRowMapper.str(rawRow.kind),
        raw:           rawRow,
        manifest,
      };
    } catch (err) {
      detailError.value = err instanceof Error ? err.message : String(err);
    } finally {
      detailLoading.value = false;
    }
  }

  function clearDetail(): void {
    detail.value = null;
    detailError.value = null;
  }

  async function install(row: PackageRow): Promise<PackageInstallResult> {
    busySlug.value = row.slug;
    try {
      const res = await packagesIpc.install(row.id);
      if (res?.ok) await loadInstalled();

      return res ?? { ok: false, error: 'No response from the installer.' };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      busySlug.value = null;
    }
  }

  async function setActive(slug: string, active: boolean): Promise<{ ok: boolean; error?: string }> {
    busySlug.value = slug;
    try {
      const res = await packagesIpc.setActive(slug, active);
      if (res?.ok) await loadInstalled();
      return res ?? { ok: false, error: 'No response from Sulla Desktop.' };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      busySlug.value = null;
    }
  }

  /** Update an installed package to the listed version (see PackageUpdater). */
  async function update(current: InstalledPackage, row: PackageRow): Promise<{ ok: boolean; error?: string }> {
    busySlug.value = row.slug;
    try {
      const result = await new PackageUpdater(packagesIpc).update(current, row);
      await loadInstalled();

      return result;
    } catch (err) {
      await loadInstalled();

      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      busySlug.value = null;
    }
  }

  async function uninstall(slug: string, removeData = false): Promise<PackageUninstallResult> {
    busySlug.value = slug;
    try {
      const res = await packagesIpc.uninstall(slug, removeData);
      if (res?.ok) await loadInstalled();

      return res ?? { ok: false, error: 'No response from the installer.' };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      busySlug.value = null;
    }
  }

  return {
    packages,
    isLoading,
    error,
    detail,
    detailLoading,
    detailError,
    installed,
    installedError,
    installedSlugs,
    busySlug,
    load,
    loadInstalled,
    loadDetail,
    clearDetail,
    install,
    setActive,
    update,
    uninstall,
  };
}
