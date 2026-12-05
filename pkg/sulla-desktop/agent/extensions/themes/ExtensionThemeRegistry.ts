// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import {
  ThemePaletteValidator,
  type ThemePalette,
  type ThemePaletteColors,
  type ThemePaletteVariant,
} from './ThemePaletteValidator';

/** A host-attributed set of theme palettes from one trusted extension owner. */
export interface ExtensionThemeContributionBatch {
  owner: string;
  /** Uses the same ascending, lower-first ordering as the extension dispatcher. */
  priority?: number;
  contributions: readonly unknown[];
}

export interface ExtensionThemeVariant {
  id: string;
  mode: ThemePaletteVariant['mode'];
  colors: Readonly<ThemePaletteColors>;
}

export interface ExtensionThemeScheme {
  id: string;
  owner: string;
  key: string;
  label: string;
  priority: number;
  variants: readonly ExtensionThemeVariant[];
}

/** Availability is scoped to one owner; IDs are selectable theme-variant IDs. */
export interface ExtensionThemeAvailabilityChange {
  owner: string;
  addedIds: readonly string[];
  removedIds: readonly string[];
}

interface HostBatchSnapshot {
  owner: string;
  priority: number;
  contributions: readonly unknown[];
}

interface Candidate {
  owner: string;
  priority: number;
  inputIndex: number;
  value: unknown;
}

/** Builds an immutable, extension-only catalog from a single generation of host-attributed batches. */
export class ExtensionThemeRegistry {
  static readonly MAX_BATCHES = 128;
  static readonly MAX_CONTRIBUTIONS_PER_BATCH = 64;
  static readonly MAX_TOTAL_CONTRIBUTIONS = 2048;
  static readonly MAX_OWNER_ID_LENGTH = 256;
  static readonly DEFAULT_PRIORITY = 10;

  // These identifiers are owned by the built-in catalog in useTheme.ts and stay reserved here.
  private static readonly RESERVED_BUILTIN_IDENTIFIERS = new Set([
    'light', 'dark',
    'default', 'ocean', 'nord', 'protocol', 'noir', 'studio',
    'default-light', 'default-dark', 'ocean-light', 'ocean-dark',
    'nord-light', 'nord-dark', 'protocol-light', 'protocol-dark',
    'noir-light', 'noir-dark', 'studio-light',
  ]);

  private currentGeneration = 0;
  private publishedGeneration?: number;
  private currentSnapshot: readonly ExtensionThemeScheme[] = Object.freeze([]);

  constructor(private readonly validator: ThemePaletteValidator) {}

  /** Starts a newer rebuild without clearing the last complete snapshot. */
  beginRebuild(): number {
    this.currentGeneration += 1;
    this.publishedGeneration = undefined;
    return this.currentGeneration;
  }

  /**
   * Publishes once for the newest generation. Stale, duplicate, or oversized rebuilds
   * cannot replace a previously published snapshot. A successful no-op returns [].
   */
  publish(
    generation: number,
    batches: readonly ExtensionThemeContributionBatch[],
  ): readonly ExtensionThemeAvailabilityChange[] | undefined {
    if (!Number.isSafeInteger(generation) || generation !== this.currentGeneration || this.publishedGeneration === generation) {
      return undefined;
    }

    const candidates = this.collectCandidates(batches);
    if (!candidates) return undefined;

    const nextSnapshot = this.buildSnapshot(candidates);
    const changes = this.diffAvailability(this.currentSnapshot, nextSnapshot);

    this.currentSnapshot = nextSnapshot;
    this.publishedGeneration = generation;
    return changes;
  }

  /** Returns the already frozen extension-only catalog snapshot. */
  getSnapshot(): readonly ExtensionThemeScheme[] {
    return this.currentSnapshot;
  }

  /** Returns whether a variant ID is syntactically owned by the supplied host registration ID. */
  static isVariantIdForOwner(owner: string, id: string): boolean {
    if (typeof owner !== 'string' || owner.length < 1 || owner.length > this.MAX_OWNER_ID_LENGTH || typeof id !== 'string') return false;
    const prefix = `extension:${ this.encodeOwner(owner) }:`;
    if (!id.startsWith(prefix)) return false;
    const keyAndMode = id.slice(prefix.length);
    const separator = keyAndMode.lastIndexOf(':');
    const key = separator === -1 ? '' : keyAndMode.slice(0, separator);
    const mode = separator === -1 ? '' : keyAndMode.slice(separator + 1);
    return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(key) && key.length <= 64 && (mode === 'light' || mode === 'dark');
  }

  /** Fixed-width UTF-16 code units make owner encoding stable and injective, including lone surrogates. */
  static encodeOwner(owner: string): string {
    let encoded = '';
    for (let index = 0; index < owner.length; index += 1) encoded += owner.charCodeAt(index).toString(16).padStart(4, '0');
    return encoded;
  }

  private collectCandidates(value: unknown): Candidate[] | undefined {
    try {
      const batches = this.readDataArray(value, ExtensionThemeRegistry.MAX_BATCHES);
      if (!batches) return undefined;

      const candidates: Candidate[] = [];
      let inputIndex = 0;
      for (const rawBatch of batches) {
        const batch = this.readHostBatch(rawBatch);
        if (!batch) return undefined;

        const contributions = this.readDataArray(batch.contributions, ExtensionThemeRegistry.MAX_CONTRIBUTIONS_PER_BATCH);
        if (!contributions || candidates.length + contributions.length > ExtensionThemeRegistry.MAX_TOTAL_CONTRIBUTIONS) {
          return undefined;
        }
        for (const contribution of contributions) {
          candidates.push({ owner: batch.owner, priority: batch.priority, inputIndex, value: contribution });
          inputIndex += 1;
        }
      }
      return candidates.sort((left, right) =>
        left.priority - right.priority || this.compareOwners(left.owner, right.owner) || left.inputIndex - right.inputIndex,
      );
    } catch {
      // Host wrapper objects and contribution containers are treated as data-only input.
      return undefined;
    }
  }

  private readHostBatch(value: unknown): HostBatchSnapshot | undefined {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return undefined;

    const keys = Reflect.ownKeys(value);
    if (
      keys.length < 2 || keys.length > 3 ||
      !keys.includes('owner') || !keys.includes('contributions') ||
      keys.some(key => key !== 'owner' && key !== 'priority' && key !== 'contributions')
    ) {
      return undefined;
    }

    const owner = this.readOwnDataProperty(value, 'owner');
    const contributions = this.readOwnDataProperty(value, 'contributions');
    const priorityDescriptor = Object.getOwnPropertyDescriptor(value, 'priority');
    if (priorityDescriptor && (!priorityDescriptor.enumerable || !('value' in priorityDescriptor))) return undefined;
    const rawPriority = priorityDescriptor?.value;
    const priority = rawPriority === undefined ? ExtensionThemeRegistry.DEFAULT_PRIORITY : rawPriority;
    if (
      typeof owner !== 'string' || owner.length < 1 || owner.length > ExtensionThemeRegistry.MAX_OWNER_ID_LENGTH ||
      typeof priority !== 'number' || !Number.isSafeInteger(priority) || priority < 0 ||
      !Array.isArray(contributions)
    ) {
      return undefined;
    }

    return { owner, priority, contributions };
  }

  private readDataArray(value: unknown, maxLength: number): readonly unknown[] | undefined {
    if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return undefined;
    const lengthDescriptor = Object.getOwnPropertyDescriptor(value, 'length');
    if (!lengthDescriptor || !('value' in lengthDescriptor)) return undefined;
    const length = lengthDescriptor.value;
    if (!Number.isInteger(length) || length < 0 || length > maxLength) return undefined;

    const keys = Reflect.ownKeys(value);
    if (keys.length !== length + 1 || !keys.includes('length')) return undefined;

    const items: unknown[] = [];
    for (let index = 0; index < length; index += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
      if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) return undefined;
      items.push(descriptor.value);
    }
    return items;
  }

  private readOwnDataProperty(value: object, key: string): unknown {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) return undefined;
    return descriptor.value;
  }


  private buildSnapshot(candidates: readonly Candidate[]): readonly ExtensionThemeScheme[] {
    const seenKeysByOwner = new Map<string, Set<string>>();
    const schemes: ExtensionThemeScheme[] = [];

    for (const candidate of candidates) {
      let palette: ThemePalette | undefined;
      try {
        palette = this.validator.validate(candidate.value);
      } catch {
        // A validator failure must not make an untrusted extension contribution publishable.
        continue;
      }
      if (!palette || ExtensionThemeRegistry.RESERVED_BUILTIN_IDENTIFIERS.has(palette.key)) continue;

      let seenKeys = seenKeysByOwner.get(candidate.owner);
      if (!seenKeys) {
        seenKeys = new Set<string>();
        seenKeysByOwner.set(candidate.owner, seenKeys);
      }
      if (seenKeys.has(palette.key)) continue;

      const schemeId = this.schemeId(candidate.owner, palette.key);
      const variants = this.buildVariants(schemeId, palette.variants);
      seenKeys.add(palette.key);
      schemes.push(Object.freeze({
        id: schemeId,
        owner: candidate.owner,
        key: palette.key,
        label: palette.label,
        priority: candidate.priority,
        variants,
      }));
    }

    return Object.freeze(schemes);
  }

  private buildVariants(schemeId: string, variants: readonly ThemePaletteVariant[]): readonly ExtensionThemeVariant[] {
    const orderedVariants = [...variants].sort((left, right) =>
      Number(left.mode === 'dark') - Number(right.mode === 'dark'),
    );
    return Object.freeze(orderedVariants.map(variant => Object.freeze({
      id: `${ schemeId }:${ variant.mode }`,
      mode: variant.mode,
      colors: Object.freeze({ ...variant.colors }),
    })));
  }

  private diffAvailability(
    previous: readonly ExtensionThemeScheme[],
    next: readonly ExtensionThemeScheme[],
  ): readonly ExtensionThemeAvailabilityChange[] {
    const previousByOwner = this.variantIdsByOwner(previous);
    const nextByOwner = this.variantIdsByOwner(next);
    const owners = [...new Set([...previousByOwner.keys(), ...nextByOwner.keys()])].sort(this.compareOwners);
    const changes: ExtensionThemeAvailabilityChange[] = [];

    for (const owner of owners) {
      const before = previousByOwner.get(owner) ?? new Set<string>();
      const after = nextByOwner.get(owner) ?? new Set<string>();
      const addedIds = [...after].filter(id => !before.has(id)).sort();
      const removedIds = [...before].filter(id => !after.has(id)).sort();
      if (addedIds.length === 0 && removedIds.length === 0) continue;
      changes.push(Object.freeze({
        owner,
        addedIds: Object.freeze(addedIds),
        removedIds: Object.freeze(removedIds),
      }));
    }

    return Object.freeze(changes);
  }

  private variantIdsByOwner(schemes: readonly ExtensionThemeScheme[]): Map<string, Set<string>> {
    const result = new Map<string, Set<string>>();
    for (const scheme of schemes) {
      let ids = result.get(scheme.owner);
      if (!ids) {
        ids = new Set<string>();
        result.set(scheme.owner, ids);
      }
      for (const variant of scheme.variants) ids.add(variant.id);
    }
    return result;
  }

  private schemeId(owner: string, key: string): string {
    return `extension:${ ExtensionThemeRegistry.encodeOwner(owner) }:${ key }`;
  }

  private compareOwners(left: string, right: string): number {
    return left < right ? -1 : left > right ? 1 : 0;
  }
}
