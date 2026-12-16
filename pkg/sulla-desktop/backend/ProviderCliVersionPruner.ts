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

/** Rechecked asynchronously immediately before every single-version delete. */
export interface ProviderCliPruneMutationGuard {
  /** Only an explicit true permits a delete; false, missing values, or throws retain it. */
  assertMutationAllowed(context: { provider: VersionedProviderCliId; root: string; versions: readonly string[] }): Promise<boolean>;
}

/** Dependencies accepted by the options-object constructor. */
export interface ProviderCliVersionPrunerOptions {
  selections: ProviderCliSelectionSource;
  directory: ProviderCliVersionDirectory;
  isNewer: ProviderCliReleaseComparator;
  pins: ProviderCliPinnedVersionSource;
  root?: string;
  ownership?: ProviderCliCacheOwnership;
  mutationGuard?: ProviderCliPruneMutationGuard;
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
 * resolver/installer/launcher through this entire operation; the async mutation
 * guard is checked immediately before each single-version delete and
 * GuestDirectoryJanitor still re-reads every container mount immediately before
 * its guarded removal.
 * Staging dirs (.install-*) are never touched.
 */
export class ProviderCliVersionPruner {
  private readonly selections: ProviderCliSelectionSource;
  private readonly directory: ProviderCliVersionDirectory;
  private readonly isNewer: ProviderCliReleaseComparator;
  private readonly pins: ProviderCliPinnedVersionSource;
  private readonly root: string;
  private readonly ownership?: ProviderCliCacheOwnership;
  private readonly mutationGuard?: ProviderCliPruneMutationGuard;

  constructor(options: ProviderCliVersionPrunerOptions);
  /** Legacy positional form retained for existing runtime and test callers. */
  constructor(
    selections: ProviderCliSelectionSource,
    directory: ProviderCliVersionDirectory,
    isNewer: ProviderCliReleaseComparator,
    pins: ProviderCliPinnedVersionSource,
    root?: string,
    ownership?: ProviderCliCacheOwnership,
    mutationGuard?: ProviderCliPruneMutationGuard,
  );
  constructor(
    optionsOrSelections: ProviderCliVersionPrunerOptions | ProviderCliSelectionSource,
    directory?: ProviderCliVersionDirectory,
    isNewer?: ProviderCliReleaseComparator,
    pins?: ProviderCliPinnedVersionSource,
    root = PROVIDER_CLI_ROOT,
    ownership?: ProviderCliCacheOwnership,
    mutationGuard?: ProviderCliPruneMutationGuard,
  ) {
    if ('selections' in optionsOrSelections) {
      this.selections = optionsOrSelections.selections;
      this.directory = optionsOrSelections.directory;
      this.isNewer = optionsOrSelections.isNewer;
      this.pins = optionsOrSelections.pins;
      this.root = optionsOrSelections.root ?? PROVIDER_CLI_ROOT;
      this.ownership = optionsOrSelections.ownership;
      this.mutationGuard = optionsOrSelections.mutationGuard;
      return;
    }
    if (!directory || !isNewer || !pins) throw new Error('ProviderCliVersionPruner requires selection, directory, comparator, and pins dependencies.');
    this.selections = optionsOrSelections;
    this.directory = directory;
    this.isNewer = isNewer;
    this.pins = pins;
    this.root = root;
    this.ownership = ownership;
    this.mutationGuard = mutationGuard;
  }

  /**
   * `mutationGuard` (optional) is checked together with the constructor's
   * guard before every delete, e.g. the scheduled pass's own guard.
   */
  async prune(options: { dryRun?: boolean; mutationGuard?: ProviderCliPruneMutationGuard } = {}): Promise<ProviderCliPruneProviderResult[]> {
    if (!this.ownership) return await this.retainAll('cross-process-lease-unavailable');
    const baseGuard = this.mutationGuard;
    if (!baseGuard) return await this.retainAll('mutation-guard-unavailable');
    const runGuard = options.mutationGuard;
    const mutationGuard: ProviderCliPruneMutationGuard = runGuard
      ? { assertMutationAllowed: async context => await baseGuard.assertMutationAllowed(context) === true && await runGuard.assertMutationAllowed(context) === true }
      : baseGuard;
    try {
      return await this.ownership.withCleanupLease(async owners => await this.pruneWithOwners(owners, options.dryRun === true, mutationGuard));
    } catch (error) {
      if (!(error instanceof ProviderCliCacheOwnershipUnavailableError)) throw error;
      return await this.retainAll(error.reason);
    }
  }

  private async pruneWithOwners(
    owners: Extract<ProviderCliCacheOwnerSnapshot, { ready: true }>,
    dryRun: boolean,
    mutationGuard: ProviderCliPruneMutationGuard,
  ): Promise<ProviderCliPruneProviderResult[]> {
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

    // Validate the complete settings snapshot before any provider can be mutated.
    for (const provider of VERSIONED_PROVIDER_CLI_IDS) {
      const choice = selected[provider];
      if (choice !== undefined && choice !== null && (typeof choice !== 'string' || !VERSION.test(choice))) {
        throw new ProviderCliCacheOwnershipUnavailableError('provider-cli-selection-invalid');
      }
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
      const ownerPinnedHere = owners.pinnedVersions
        .filter(pin => pin.provider === provider && versions.includes(pin.version))
        .map(pin => pin.version);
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
      const outcomes: GuestDeletionOutcome[] = [];
      let mutationGuardBlocked = 0;
      for (const version of candidates) {
        if (!dryRun) {
          try {
            const allowed = await mutationGuard.assertMutationAllowed({ provider, root: providerRoot, versions: [version] });
            if (allowed !== true) {
              keep.add(version);
              mutationGuardBlocked += 1;
              continue;
            }
          } catch {
            // A failed final policy check is not permission to mutate.
            keep.add(version);
            mutationGuardBlocked += 1;
            continue;
          }
        }
        outcomes.push(...await this.directory.delete(providerRoot, [version], dryRun));
      }
      const notes = [
        ...(selection ? [] : ['no-selection-kept-newest']),
        ...(pinnedHere.length ? [`task-pinned:${ pinnedHere.length }`] : []),
        ...(ownerPinnedHere.length ? [`other-owner-pinned:${ ownerPinnedHere.length }`] : []),
        ...(mutationGuardBlocked ? [`mutation-guard-blocked:${ mutationGuardBlocked }`] : []),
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
