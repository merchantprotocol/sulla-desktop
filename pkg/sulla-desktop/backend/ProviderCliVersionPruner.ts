// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { VERSIONED_PROVIDER_CLI_IDS, type VersionedProviderCliId } from '@pkg/shared/providerCliSelection';
import type { GuestDeletionOutcome, GuestDirectoryEntry } from '@pkg/main/vmStorageRetention/GuestShellScripts';
import { ProviderCliCacheOwnershipUnavailableError, type ProviderCliCacheOwnerSnapshot, type ProviderCliCacheOwnership } from './ProviderCliCacheOwnership';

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
 * Durable task pins and complete owner inventories are also retained. Pruning
 * is disabled unless a crash-visible cross-process lease can fence every
 * resolver/installer/launcher through this entire operation; the mounted-path
 * delete guard still re-reads all container mounts immediately before removal.
 * Staging dirs (.install-*) are never touched.
 */
export class ProviderCliVersionPruner {
  constructor(
    private readonly selections: ProviderCliSelectionSource,
    private readonly directory: ProviderCliVersionDirectory,
    private readonly isNewer: ProviderCliReleaseComparator,
    private readonly pins: ProviderCliPinnedVersionSource,
    private readonly root = PROVIDER_CLI_ROOT,
    private readonly ownership?: ProviderCliCacheOwnership,
  ) {}

  async prune(options: { dryRun?: boolean } = {}): Promise<ProviderCliPruneProviderResult[]> {
    if (!this.ownership) return await this.retainAll('cross-process-lease-unavailable');
    try {
      return await this.ownership.withCleanupLease(async owners => await this.pruneWithOwners(owners, options.dryRun === true));
    } catch (error) {
      if (!(error instanceof ProviderCliCacheOwnershipUnavailableError)) throw error;
      return await this.retainAll(error.reason);
    }
  }

  private async pruneWithOwners(owners: Extract<ProviderCliCacheOwnerSnapshot, { ready: true }>, dryRun: boolean): Promise<ProviderCliPruneProviderResult[]> {
    let selected: Record<string, unknown>;
    try { selected = await this.selections.read() }
    catch { throw new ProviderCliCacheOwnershipUnavailableError('provider-cli-selection-unavailable') }
    if (!selected || typeof selected !== 'object' || Array.isArray(selected)) {
      throw new ProviderCliCacheOwnershipUnavailableError('provider-cli-selection-invalid');
    }
    let pinned: ReadonlyMap<VersionedProviderCliId, ReadonlySet<string>>;
    try { pinned = await this.pins.pinnedVersions() }
    catch { throw new ProviderCliCacheOwnershipUnavailableError('provider-cli-pins-unavailable') }
    if (!pinned || typeof pinned.get !== 'function') throw new ProviderCliCacheOwnershipUnavailableError('provider-cli-pins-unavailable');
    for (const provider of VERSIONED_PROVIDER_CLI_IDS) {
      const versions = pinned.get(provider);
      if (!versions || typeof versions[Symbol.iterator] !== 'function' || [...versions].some(version => typeof version !== 'string' || !VERSION.test(version))) {
        throw new ProviderCliCacheOwnershipUnavailableError('provider-cli-pins-unavailable');
      }
    }

    const ownerPrefixes = new Set(owners.pinnedPrefixes);
    const results: ProviderCliPruneProviderResult[] = [];
    for (const provider of VERSIONED_PROVIDER_CLI_IDS) {
      const providerRoot = `${ this.root }/${ provider }`;
      const entries = await this.directory.list(providerRoot);
      if (!entries) { results.push({ provider, kept: [], outcomes: [], note: 'absent' }); continue }
      const versions = entries.filter(entry => entry.type === 'd' && VERSION.test(entry.name)).map(entry => entry.name);
      const newestFirst = [...versions].sort((a, b) => this.isNewer(a, b) ? 1 : this.isNewer(b, a) ? -1 : 0);
      const choice = selected[provider];
      if (choice !== undefined && choice !== null && (typeof choice !== 'string' || !VERSION.test(choice))) {
        throw new ProviderCliCacheOwnershipUnavailableError('provider-cli-selection-invalid');
      }
      const selection = typeof choice === 'string' && VERSION.test(choice) ? choice : undefined;
      const keep = new Set<string>(pinned.get(provider) ?? []);
      const ownerPinnedHere = versions.filter(version => ownerPrefixes.has(`${ providerRoot }/${ version }`));
      ownerPinnedHere.forEach(version => keep.add(version));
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
      const outcomes = candidates.length ? await this.directory.delete(providerRoot, candidates, dryRun) : [];
      const notes = [
        ...(selection ? [] : ['no-selection-kept-newest']),
        ...(pinnedHere.length ? [`task-pinned:${ pinnedHere.length }`] : []),
        ...(ownerPinnedHere.length ? [`other-owner-pinned:${ ownerPinnedHere.length }`] : []),
      ];
      results.push({ provider, kept: newestFirst.filter(version => keep.has(version)), outcomes, ...(notes.length ? { note: notes.join(':') } : {}) });
    }
    return results;
  }

  /** No authoritative owner fence means a read-only inventory and no deletion. */
  private async retainAll(reason: string): Promise<ProviderCliPruneProviderResult[]> {
    const results: ProviderCliPruneProviderResult[] = [];
    for (const provider of VERSIONED_PROVIDER_CLI_IDS) {
      const entries = await this.directory.list(`${ this.root }/${ provider }`);
      const kept = entries?.filter(entry => entry.type === 'd' && VERSION.test(entry.name)).map(entry => entry.name) ?? [];
      results.push({ provider, kept, outcomes: [], note: `ownership-unavailable:${ reason }` });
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
