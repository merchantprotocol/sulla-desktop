// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ClassModel, EditableRoutingState, ModelClass, RoutingRow } from './modelRoutingTypes';

export interface LegacyProviderSettings {
  primary: string;
  primaryModel: string;
  secondary: string;
  secondaryModel: string;
  subconscious: string;
  subconsciousModel: string;
}

/**
 * Pure, read-time migration for pre-subconscious-role `modelRouting` configs and legacy
 * pre-`modelRouting` primary/secondary/subconscious settings.
 */
export class LegacyRoutingMigrator {
  /**
   * Seed `classes.subconscious` (and empty `classes.standard`) from legacy `subconsciousList` /
   * `agentsList` rows when `saved.classes?.subconscious` is absent (`undefined`).
   *
   * Never re-seeds once `saved.classes.subconscious` exists (even `[]`), so an intentionally
   * cleared Subconscious role stays empty and falls back at runtime.
   */
  migrate(saved: Partial<EditableRoutingState>, normalized: EditableRoutingState): EditableRoutingState {
    if (saved.classes?.subconscious !== undefined) return normalized;

    const classes: Record<ModelClass, ClassModel[]> = { ...normalized.classes };
    const followProviderOrder: Record<ModelClass, boolean> = { ...normalized.followProviderOrder };
    let changed = false;

    const seededSubconscious = this.seedFromList(saved.subconsciousList, saved.classes);
    if (seededSubconscious.length > 0) {
      classes.subconscious = seededSubconscious;
      followProviderOrder.subconscious = false;
      changed = true;
    }

    const hasStandard = Array.isArray(saved.classes?.standard) && saved.classes.standard.length > 0;
    if (!hasStandard) {
      const seededStandard = this.seedFromList(saved.agentsList, saved.classes);
      if (seededStandard.length > 0) {
        classes.standard = seededStandard;
        followProviderOrder.standard = false;
        changed = true;
      }
    }

    return changed ? { ...normalized, classes, followProviderOrder } : normalized;
  }

  /**
   * Build an initial routing state from legacy pre-`modelRouting` settings keys without
   * polluting `classes.standard` with the subconscious model.
   */
  migrateLegacySettings(
    legacy: LegacyProviderSettings,
    base: EditableRoutingState,
    localProviders: ReadonlySet<string>,
  ): EditableRoutingState {
    const state = structuredClone(base);
    const defaultAgentsList = state.agentsList;
    const defaultSubconsciousList = state.subconsciousList;
    state.agentsList = [];
    state.subconsciousList = [];

    const seedPrimary = (provider: string, model: string) => {
      if (!provider || provider === 'default') return;
      const cls: ModelClass = localProviders.has(provider) ? 'local' : 'standard';
      if (!state.agentsList.some(row => row.provider === provider)) {
        state.agentsList.push({ provider, class: cls, enabled: true });
      }
      if (model && model !== 'default' && model !== provider && !state.classes[cls].some(entry => entry.provider === provider)) {
        state.classes[cls].push({ provider, model });
      }
    };

    seedPrimary(legacy.primary, legacy.primaryModel);
    seedPrimary(legacy.secondary, legacy.secondaryModel);

    const subconsciousProvider = (legacy.subconscious && legacy.subconscious !== 'default') ? legacy.subconscious : legacy.primary;
    if (subconsciousProvider && subconsciousProvider !== 'default') {
      state.subconsciousList.push({ provider: subconsciousProvider, class: 'subconscious', enabled: true });
      if (
        legacy.subconsciousModel &&
        legacy.subconsciousModel !== 'default' &&
        legacy.subconsciousModel !== subconsciousProvider &&
        !state.classes.subconscious.some(entry => entry.provider === subconsciousProvider)
      ) {
        state.classes.subconscious.push({ provider: subconsciousProvider, model: legacy.subconsciousModel });
      }
    }

    if (!state.agentsList.length) state.agentsList = defaultAgentsList;
    if (!state.subconsciousList.length) state.subconsciousList = defaultSubconsciousList;
    state.followProviderOrder.standard = false;
    state.followProviderOrder.subconscious = false;
    return state;
  }

  private seedFromList(
    rows: readonly RoutingRow[] | undefined,
    savedClasses: Partial<Record<ModelClass, ClassModel[]>> | undefined,
  ): ClassModel[] {
    if (!Array.isArray(rows) || !savedClasses) return [];
    const list: readonly RoutingRow[] = rows;
    const seeded: ClassModel[] = [];
    const seenProviders = new Set<string>();
    for (const row of list) {
      if (!row?.enabled || !row.provider || !row.class) continue;
      if (seenProviders.has(row.provider)) continue;
      const sourceLane = savedClasses[row.class];
      if (!Array.isArray(sourceLane)) continue;
      const match = sourceLane.find(entry => entry?.provider === row.provider);
      if (!match) continue;
      seenProviders.add(row.provider);
      seeded.push(structuredClone(match));
    }
    return seeded;
  }
}
