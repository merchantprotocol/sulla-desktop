// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { FunctionDefinitionModel } from '../../database/models/MarketplaceArtifactModel';
import type { FunctionDefinitionListRow } from '../../database/models/MarketplaceArtifactModel';
import type {
  ExtensionThemeContributionLease,
  ExtensionThemeContributionPayload,
} from '../HookRegistry';
import { ExtensionThemeRegistry, type ExtensionThemeAvailabilityChange, type ExtensionThemeScheme } from './ExtensionThemeRegistry';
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
    private readonly listEnabledFunctions: () => Promise<readonly FunctionDefinitionListRow[]> = () => FunctionDefinitionModel.list(),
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

interface StagedThemeBatch {
  owner: string;
  contributions: readonly unknown[];
  lease?: ExtensionThemeContributionLease;
}

/** Projects a registry diff into the narrow owner-only callback contract. */
export class ExtensionThemeAvailabilityDispatcher {
  static readonly MAX_IDS_PER_DIRECTION = 128;
  static readonly MAX_IDS_PER_BATCH_PER_DIRECTION = 64;
  static readonly MAX_RUNTIME_REQUEST_BYTES = 16_384;

  constructor(private readonly hooks: ThemeAvailabilityHookRegistry) {}

  async dispatch(change: unknown): Promise<boolean> {
    let projected: { owner: string; payload: ThemeAvailabilityActionPayload } | undefined;
    try {
      projected = this.project(change);
    } catch {
      return false;
    }
    if (!projected) return false;
    const batches = this.batchPayloads(projected.owner, projected.payload);
    if (!batches) return false;

    let allBatchesSucceeded = true;
    for (const payload of batches) {
      try {
        // Every batch re-enters the existing exact-owner dispatcher, so grant, enabled,
        // registration, and authorization-revision checks still run for each callback.
        await this.hooks.runActionForExtension('on_theme_availability_changed', projected.owner, payload);
      } catch {
        // A failed optional callback must not prevent later batches from being attempted.
        allBatchesSucceeded = false;
      }
    }
    return allBatchesSucceeded;
  }

  private batchPayloads(
    owner: string,
    payload: ThemeAvailabilityActionPayload,
  ): ThemeAvailabilityActionPayload[] | undefined {
    const batches: ThemeAvailabilityActionPayload[] = [];
    let addedIndex = 0;
    let removedIndex = 0;

    while (addedIndex < payload.addedIds.length || removedIndex < payload.removedIds.length) {
      const addedIds: string[] = [];
      const removedIds: string[] = [];
      let progressed = true;

      // Fill both sides in stable order, stopping at either the generic 64-item cap or
      // the exact serialized /invoke request size (name + version + inputs + payload).
      while (progressed) {
        progressed = false;
        if (addedIndex < payload.addedIds.length && addedIds.length < ExtensionThemeAvailabilityDispatcher.MAX_IDS_PER_BATCH_PER_DIRECTION) {
          const candidate = { addedIds: [...addedIds, payload.addedIds[addedIndex]], removedIds };
          if (this.fitsRuntimeEnvelope(owner, candidate)) {
            addedIds.push(payload.addedIds[addedIndex]);
            addedIndex += 1;
            progressed = true;
          }
        }
        if (removedIndex < payload.removedIds.length && removedIds.length < ExtensionThemeAvailabilityDispatcher.MAX_IDS_PER_BATCH_PER_DIRECTION) {
          const candidate = { addedIds, removedIds: [...removedIds, payload.removedIds[removedIndex]] };
          if (this.fitsRuntimeEnvelope(owner, candidate)) {
            removedIds.push(payload.removedIds[removedIndex]);
            removedIndex += 1;
            progressed = true;
          }
        }
      }

      if (addedIds.length === 0 && removedIds.length === 0) return undefined;
      batches.push(Object.freeze({
        addedIds: Object.freeze(addedIds),
        removedIds: Object.freeze(removedIds),
      }));
    }
    return batches;
  }

  private fitsRuntimeEnvelope(owner: string, payload: ThemeAvailabilityActionPayload): boolean {
    // ExtensionLoader passes no explicit version to runFunctionStructured; function_run
    // therefore sends the default 1.0.0 in this exact FunctionRuntimeHttpClient body.
    const encoded = JSON.stringify({
      name: owner.slice('function:'.length),
      version: '1.0.0',
      inputs: { hook: 'on_theme_availability_changed', payload },
    });
    return typeof encoded === 'string'
      && Buffer.byteLength(encoded, 'utf8') <= ExtensionThemeAvailabilityDispatcher.MAX_RUNTIME_REQUEST_BYTES;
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
      // Keep only the last validated owner palettes whose live registration and grant
      // still pass the same lease fence as a normal rebuild.
      const fallback = await this.buildAuthorizedFallbackBatches(this.registry.getSnapshot());
      return await this.publishStaged(generation, fallback);
    }

    const staged = await this.buildBatches(extensions);
    if (!staged) return undefined;
    return await this.publishStaged(generation, staged);
  }

  private async publishStaged(
    generation: number,
    staged: readonly StagedThemeBatch[],
  ): Promise<readonly ExtensionThemeAvailabilityChange[] | undefined> {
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

  private async buildAuthorizedFallbackBatches(
    snapshot: readonly ExtensionThemeScheme[],
  ): Promise<StagedThemeBatch[]> {
    const previousByOwner = new Map<string, unknown[]>();
    for (const theme of snapshot) {
      const palette = {
        key: theme.key,
        label: theme.label,
        variants: theme.variants.map(variant => ({ mode: variant.mode, colors: variant.colors })),
      };
      const previous = previousByOwner.get(theme.owner) ?? [];
      previous.push(palette);
      previousByOwner.set(theme.owner, previous);
    }

    const batches: StagedThemeBatch[] = [];
    for (const [owner, contributions] of previousByOwner) {
      let lease: ExtensionThemeContributionLease | undefined;
      try {
        // The empty input requests only a live authorization/registration lease. The
        // callback's output is deliberately ignored in fallback mode.
        lease = await this.contributionFilter.filterThemeContributionsForExtension(owner, { themes: [] });
      } catch {
        // A failed check must make this owner's fallback empty.
      }
      if (!lease || lease.providerId !== owner || !lease.isCurrent()) {
        batches.push({ owner, contributions: [] });
        continue;
      }
      batches.push({ owner, contributions: this.validateThemes(contributions), lease });
    }
    return batches;
  }

  private async buildBatches(value: unknown): Promise<StagedThemeBatch[] | undefined> {
    const extensions = this.readDataArray(value, ExtensionThemeRegistry.MAX_BATCHES);
    if (!extensions) return undefined;

    const batches: StagedThemeBatch[] = [];
    const seenOwners = new Set<string>();
    for (const extension of extensions) {
      let record: { owner: string; contributions: readonly unknown[]; manifestValid: boolean } | undefined;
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

      if (!record.manifestValid) {
        // Invalid current source data cannot inherit the old snapshot, even when the
        // callback itself returned a well-formed additive value.
        batches.push({ owner: record.owner, contributions: [], lease });
        continue;
      }

      const manifestThemes = this.validateThemes(record.contributions);
      const returnedThemes = this.validateThemes(lease.value.themes);
      // The registry caps each owner batch at 64. A valid callback augments the
      // manifest, but its extra entries must not invalidate the whole generation.
      batches.push({
        owner: record.owner,
        contributions: [...manifestThemes, ...returnedThemes].slice(0, ExtensionThemeRegistry.MAX_CONTRIBUTIONS_PER_BATCH),
        lease,
      });
    }
    return batches;
  }

  private readExtension(value: unknown): { owner: string; contributions: readonly unknown[]; manifestValid: boolean } | undefined {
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
    return { owner, contributions: contributions ?? [], manifestValid: contributions !== undefined };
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
