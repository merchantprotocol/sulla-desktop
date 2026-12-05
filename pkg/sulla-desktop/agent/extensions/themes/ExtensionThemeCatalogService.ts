// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { FunctionDefinitionModel } from '../../database/models/MarketplaceArtifactModel';
import type { FunctionDefinition } from '../../database/models/MarketplaceArtifactModel';
import type {
  ExtensionThemeContributionLease,
  ExtensionThemeContributionPayload,
} from '../HookRegistry';
import { ExtensionThemeRegistry, type ExtensionThemeAvailabilityChange } from './ExtensionThemeRegistry';
import { ThemePaletteValidator } from './ThemePaletteValidator';

export interface EnabledThemeExtension {
  slug: string;
  manifest: unknown;
}

export interface ExtensionThemeContributorRepository {
  /** Returns enabled function artifacts only; each slug is the trusted registration identity. */
  listEnabled(): Promise<readonly EnabledThemeExtension[]>;
}

/** Keeps database access at the repository boundary and exposes only trusted identity plus manifest data. */
export class FunctionThemeContributorRepository implements ExtensionThemeContributorRepository {
  constructor(
    private readonly listEnabledFunctions: () => Promise<readonly FunctionDefinition[]> = () => FunctionDefinitionModel.list(),
  ) {}

  async listEnabled(): Promise<readonly EnabledThemeExtension[]> {
    const functions = await this.listEnabledFunctions();
    return functions.map(fn => ({ slug: fn.slug, manifest: fn.manifest }));
  }
}

export interface ThemeAvailabilityActionPayload {
  addedIds: readonly string[];
  removedIds: readonly string[];
}

export interface ThemeAvailabilityHookRegistry {
  runActionForExtension(
    hook: 'on_theme_availability_changed',
    extensionId: string,
    payload: Readonly<ThemeAvailabilityActionPayload>,
  ): Promise<void>;
}

/** The contribution filter is owner-routed and returns a lease that fences stale async results. */
export interface ThemeContributionFilter {
  filterThemeContributionsForExtension(
    extensionId: string,
    payload: Readonly<ExtensionThemeContributionPayload>,
  ): Promise<ExtensionThemeContributionLease | undefined>;
}

/** Projects a registry diff into the narrow owner-only callback contract. */
export class ExtensionThemeAvailabilityDispatcher {
  static readonly MAX_IDS_PER_DIRECTION = 128;

  constructor(private readonly hooks: ThemeAvailabilityHookRegistry) {}

  async dispatch(change: unknown): Promise<boolean> {
    let projected: { owner: string; payload: ThemeAvailabilityActionPayload } | undefined;
    try {
      projected = this.project(change);
    } catch {
      return false;
    }
    if (!projected) return false;
    await this.hooks.runActionForExtension('on_theme_availability_changed', projected.owner, projected.payload);
    return true;
  }

  private project(value: unknown): { owner: string; payload: ThemeAvailabilityActionPayload } | undefined {
    if (!this.isPlainRecord(value)) return undefined;
    const keys = Reflect.ownKeys(value);
    if (
      keys.length !== 3 ||
      !keys.includes('owner') ||
      !keys.includes('addedIds') ||
      !keys.includes('removedIds')
    ) {
      return undefined;
    }

    const owner = this.readOwnDataProperty(value, 'owner');
    if (
      typeof owner !== 'string' ||
      !owner.startsWith('function:') ||
      owner.length <= 'function:'.length ||
      owner.length > 256 ||
      owner !== owner.trim()
    ) {
      return undefined;
    }

    const addedIds = this.readIds(this.readOwnDataProperty(value, 'addedIds'), owner);
    const removedIds = this.readIds(this.readOwnDataProperty(value, 'removedIds'), owner);
    if (!addedIds || !removedIds || (addedIds.length === 0 && removedIds.length === 0)) return undefined;
    if (addedIds.some(id => removedIds.includes(id))) return undefined;

    return {
      owner,
      payload: Object.freeze({
        addedIds: Object.freeze(addedIds),
        removedIds: Object.freeze(removedIds),
      }),
    };
  }

  private readIds(value: unknown, owner: string): string[] | undefined {
    if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return undefined;
    const lengthDescriptor = Object.getOwnPropertyDescriptor(value, 'length');
    if (!lengthDescriptor || !('value' in lengthDescriptor)) return undefined;
    const length = lengthDescriptor.value;
    if (!Number.isInteger(length) || length < 0 || length > ExtensionThemeAvailabilityDispatcher.MAX_IDS_PER_DIRECTION) return undefined;

    const keys = Reflect.ownKeys(value);
    if (keys.length !== length + 1 || !keys.includes('length')) return undefined;

    const ids: string[] = [];
    const seen = new Set<string>();
    for (let index = 0; index < length; index += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
      if (!descriptor || !descriptor.enumerable || !('value' in descriptor) || typeof descriptor.value !== 'string') return undefined;
      const id = descriptor.value;
      if (
        !ExtensionThemeRegistry.isVariantIdForOwner(owner, id) ||
        seen.has(id)
      ) {
        return undefined;
      }
      seen.add(id);
      ids.push(id);
    }
    return ids;
  }

  private readOwnDataProperty(value: object, key: string): unknown {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) return undefined;
    return descriptor.value;
  }

  private isPlainRecord(value: unknown): value is Record<string, unknown> {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
  }

}

/** Loads enabled manifest palettes into the extension-only registry and emits only successful diffs. */
export class ExtensionThemeCatalogService {
  constructor(
    private readonly registry: ExtensionThemeRegistry,
    private readonly repository: ExtensionThemeContributorRepository,
    private readonly availability: ExtensionThemeAvailabilityDispatcher,
    private readonly contributionFilter: ThemeContributionFilter,
    private readonly paletteValidator: ThemePaletteValidator,
  ) {}

  async rebuild(): Promise<readonly ExtensionThemeAvailabilityChange[] | undefined> {
    const generation = this.registry.beginRebuild();
    let extensions: readonly EnabledThemeExtension[];
    try {
      extensions = await this.repository.listEnabled();
    } catch {
      // A transient catalog-read failure must not turn every theme into a removal.
      return undefined;
    }

    const staged = await this.buildBatches(extensions);
    if (!staged) return undefined;
    // Recheck enabled/grant state for every provider after all filters have settled. The
    // synchronous revision check below closes the ABA window before the atomic publish.
    const currentLeases = await Promise.all(staged.map(async({ lease }) => {
      if (!lease) return false;
      try { return await lease.validateCurrent() } catch { return false }
    }));
    const batches = staged.map(({ owner, contributions, lease }, index) => ({
      owner,
      contributions: lease?.providerId === owner && currentLeases[index] && lease.isCurrent() ? contributions : [],
    }));
    const changes = this.registry.publish(generation, batches);
    if (!changes) return undefined;

    for (const change of changes) {
      try {
        await this.availability.dispatch(change);
      } catch {
        // Callback failures do not roll back a valid catalog or starve another contributor.
      }
    }
    return changes;
  }

  private async buildBatches(value: unknown): Promise<Array<{
    owner: string;
    contributions: readonly unknown[];
    lease?: ExtensionThemeContributionLease;
  }> | undefined> {
    const extensions = this.readDataArray(value, ExtensionThemeRegistry.MAX_BATCHES);
    if (!extensions) return undefined;

    const batches: Array<{ owner: string; contributions: readonly unknown[]; lease?: ExtensionThemeContributionLease }> = [];
    const seenOwners = new Set<string>();
    for (const extension of extensions) {
      let record: { owner: string; contributions: readonly unknown[] } | undefined;
      try {
        record = this.readExtension(extension);
      } catch {
        // A malformed row cannot block other registered providers. Omitting it from this
        // complete snapshot removes any old catalog entry whose identity cannot be trusted.
        continue;
      }
      if (!record || seenOwners.has(record.owner)) continue;
      seenOwners.add(record.owner);

      let lease: ExtensionThemeContributionLease | undefined;
      try {
        lease = await this.contributionFilter.filterThemeContributionsForExtension(record.owner, { themes: [] });
      } catch {
        // One provider's failed filter is an empty contribution, not a reason to retain its old data.
      }
      if (!lease || lease.providerId !== record.owner || !lease.isCurrent()) {
        batches.push({ owner: record.owner, contributions: [] });
        continue;
      }

      const manifestThemes = this.validateThemes(record.contributions);
      const returnedThemes = this.validateThemes(lease.value.themes);
      batches.push({ owner: record.owner, contributions: [...manifestThemes, ...returnedThemes], lease });
    }
    return batches;
  }

  private readExtension(value: unknown): { owner: string; contributions: readonly unknown[] } | undefined {
    if (!this.isPlainRecord(value)) return undefined;
    const keys = Reflect.ownKeys(value);
    if (keys.length !== 2 || !keys.includes('slug') || !keys.includes('manifest')) return undefined;
    const slug = this.readOwnDataProperty(value, 'slug');
    const manifest = this.readOwnDataProperty(value, 'manifest');
    if (typeof slug !== 'string' || slug.length < 1 || slug.length > 247 || slug !== slug.trim()) return undefined;

    const owner = `function:${ slug }`;
    // Malformed current manifest data contributes nothing. Do not substitute the old
    // snapshot: it may outlive a revoked grant or a disabled/removed registration.
    const contributions = this.readManifestThemes(manifest);
    return { owner, contributions: contributions ?? [] };
  }

  private readManifestThemes(value: unknown): readonly unknown[] | undefined {
    try {
      if (!this.isPlainRecord(value)) return undefined;
      const themesDescriptor = Object.getOwnPropertyDescriptor(value, 'themes');
      if (!themesDescriptor) return [];
      if (!themesDescriptor.enumerable || !('value' in themesDescriptor)) return undefined;
      return this.readDataArray(themesDescriptor.value, ExtensionThemeRegistry.MAX_CONTRIBUTIONS_PER_BATCH);
    } catch {
      return undefined;
    }
  }

  private validateThemes(value: readonly unknown[]): readonly unknown[] {
    const themes: unknown[] = [];
    for (const contribution of value) {
      try {
        const palette = this.paletteValidator.validate(contribution);
        if (palette) themes.push(palette);
      } catch {
        // A malformed contribution is isolated to its own array item.
      }
    }
    return themes;
  }

  private readDataArray(value: unknown, maxLength: number): readonly unknown[] | undefined {
    try {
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
    } catch {
      return undefined;
    }
  }

  private readOwnDataProperty(value: object, key: string): unknown {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) return undefined;
    return descriptor.value;
  }

  private isPlainRecord(value: unknown): value is Record<string, unknown> {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
  }
}
