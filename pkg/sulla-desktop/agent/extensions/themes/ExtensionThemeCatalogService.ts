// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { FunctionDefinitionModel } from '../../database/models/MarketplaceArtifactModel';
import type { FunctionDefinition } from '../../database/models/MarketplaceArtifactModel';
import { ExtensionThemeRegistry, type ExtensionThemeAvailabilityChange } from './ExtensionThemeRegistry';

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

    const batches = this.buildBatches(extensions);
    if (!batches) return undefined;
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

  private buildBatches(value: unknown): { owner: string; contributions: readonly unknown[] }[] | undefined {
    const extensions = this.readDataArray(value, ExtensionThemeRegistry.MAX_BATCHES);
    if (!extensions) return undefined;

    const batches: { owner: string; contributions: readonly unknown[] }[] = [];
    for (const extension of extensions) {
      let record: { owner: string; contributions: readonly unknown[] } | undefined;
      try {
        record = this.readExtension(extension);
      } catch {
        // Without a trusted row identity, do not risk turning the prior owner's themes into removals.
        return undefined;
      }
      if (!record) return undefined;
      batches.push({ owner: record.owner, contributions: record.contributions });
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
    const contributions = this.readManifestThemes(manifest);
    return { owner, contributions: contributions ?? this.previousContributions(owner) };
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

  private previousContributions(owner: string): readonly unknown[] {
    return this.registry.getSnapshot()
      .filter(theme => theme.owner === owner)
      .map(theme => ({
        key: theme.key,
        label: theme.label,
        variants: theme.variants.map(variant => ({ mode: variant.mode, colors: { ...variant.colors } })),
      }));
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
