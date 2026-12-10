// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { VERSIONED_PROVIDER_CLI_IDS, type VersionedProviderCliId } from '@pkg/shared/providerCliSelection';
import type { GuestDeletionOutcome, GuestDirectoryEntry } from '@pkg/main/vmStorageRetention/GuestShellScripts';

export const PROVIDER_CLI_ROOT = '/mnt/data/sulla/provider-clis';
const VERSION = /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/;

/** Saved per-provider selections (approvedProviderCliVersions). */
export interface ProviderCliSelectionSource {
  read(): Promise<Record<string, unknown>>;
}

/**
 * Versions pinned by a durable task's providerCliSnapshot (a reopen or resume
 * relaunches with exactly that version). Must throw when the store cannot be
 * read: the pruner then deletes nothing.
 */
export interface ProviderCliPinnedVersionSource {
  pinnedVersions(): Promise<ReadonlyMap<VersionedProviderCliId, ReadonlySet<string>>>;
}

/** Lists and guard-deletes direct children of a VM directory (see GuestDirectoryJanitor). */
export interface ProviderCliVersionDirectory {
  list(root: string): Promise<GuestDirectoryEntry[] | undefined>;
  delete(root: string, names: readonly string[], dryRun: boolean): Promise<GuestDeletionOutcome[]>;
}

/** Orders release strings; true when `candidate` is newer than `current`. */
export type ProviderCliReleaseComparator = (current: string | undefined, candidate: string) => boolean;

export interface ProviderCliPruneProviderResult {
  provider: string;
  kept: string[];
  outcomes: GuestDeletionOutcome[];
  note?: string;
}

/**
 * Keeps the selected version plus one previous version per provider (or the
 * newest one when nothing is selected) and never deletes a version newer than
 * the selection (an install may be between activation and its settings save).
 * Every version a live or still-reopenable task pinned in its
 * providerCliSnapshot is kept too; when those pins cannot be read nothing is
 * deleted (fail closed). Staging dirs (.install-*) are never touched. Each delete goes through the
 * guest guard, which re-checks every container's mounts (any state) first.
 */
export class ProviderCliVersionPruner {
  constructor(
    private readonly selections: ProviderCliSelectionSource,
    private readonly directory: ProviderCliVersionDirectory,
    private readonly isNewer: ProviderCliReleaseComparator,
    private readonly pins: ProviderCliPinnedVersionSource,
    private readonly root = PROVIDER_CLI_ROOT,
  ) {}

  async prune(options: { dryRun?: boolean } = {}): Promise<ProviderCliPruneProviderResult[]> {
    const selected = await this.selections.read();
    if (!selected || typeof selected !== 'object' || Array.isArray(selected)) throw new Error('provider-cli-selection-invalid');
    let pinned: ReadonlyMap<VersionedProviderCliId, ReadonlySet<string>>;
    try {
      pinned = await this.pins.pinnedVersions();
    } catch {
      throw new Error('provider-cli-task-pins-unreadable');
    }
    const results: ProviderCliPruneProviderResult[] = [];
    for (const provider of VERSIONED_PROVIDER_CLI_IDS) {
      const providerRoot = `${ this.root }/${ provider }`;
      const entries = await this.directory.list(providerRoot);
      if (!entries) { results.push({ provider, kept: [], outcomes: [], note: 'absent' }); continue }
      const versions = entries.filter(entry => entry.type === 'd' && VERSION.test(entry.name)).map(entry => entry.name);
      const newestFirst = [...versions].sort((a, b) => this.isNewer(a, b) ? 1 : this.isNewer(b, a) ? -1 : 0);
      const choice = selected[provider];
      const selection = typeof choice === 'string' && VERSION.test(choice) ? choice : undefined;
      const keep = new Set<string>(pinned.get(provider) ?? []);
      if (selection) {
        keep.add(selection);
        // isNewer(a, b) means b is newer than a.
        for (const version of newestFirst) if (this.isNewer(selection, version)) keep.add(version);
        const previous = newestFirst.find(version => version !== selection && this.isNewer(version, selection));
        if (previous) keep.add(previous);
      } else if (newestFirst[0]) {
        keep.add(newestFirst[0]);
      }
      const pinnedHere = [...(pinned.get(provider) ?? [])].filter(version => versions.includes(version));
      const candidates = newestFirst.filter(version => !keep.has(version));
      const outcomes = candidates.length ? await this.directory.delete(providerRoot, candidates, options.dryRun === true) : [];
      const notes = [...(selection ? [] : ['no-selection-kept-newest']), ...(pinnedHere.length ? [`task-pinned:${ pinnedHere.length }`] : [])];
      results.push({ provider, kept: newestFirst.filter(version => keep.has(version)), outcomes, ...(notes.length ? { note: notes.join(':') } : {}) });
    }
    return results;
  }
}

/** Whether scheduled VM storage maintenance (storage.maintenance.enabled) is on. */
export interface ProviderCliMaintenanceToggle {
  enabled(): Promise<boolean>;
}

export interface ProviderCliPruneLogger {
  warn(message: string): void;
}

/**
 * The best-effort prune right after a CLI install. It honours the same
 * maintenance toggle as the scheduled task (off means no deletes) and never
 * fails the install it follows.
 */
export class ProviderCliPostInstallPrune {
  constructor(
    private readonly toggle: ProviderCliMaintenanceToggle,
    private readonly createPruner: () => Promise<Pick<ProviderCliVersionPruner, 'prune'>>,
    private readonly logger: ProviderCliPruneLogger,
  ) {}

  async run(): Promise<void> {
    try {
      if (!await this.toggle.enabled()) return;
      await (await this.createPruner()).prune();
    } catch (error) {
      this.logger.warn(`[provider-cli] Old CLI version cleanup after install failed: ${ error instanceof Error ? error.message : String(error) }`);
    }
  }
}
