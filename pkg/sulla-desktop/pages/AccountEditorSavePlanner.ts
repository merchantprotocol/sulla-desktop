// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface ExtraUrlRow {
  property?: string;
  value:     string;
}

export interface CustomPropertyRow {
  property?:    string;
  originalKey?: string;
  key:          string;
  value:        string;
}

export interface AccountEditorValueInput {
  integration_id: string;
  account_id:     string;
  property:       string;
  value:          string;
}

export interface AccountEditorSaveState {
  integrationId:            string;
  accountId?:               string;
  isEditing:                boolean;
  accountLabel:             string;
  originalAccountLabel:     string;
  visiblePropertyKeys:      readonly string[];
  formData:                 Record<string, string>;
  originalFormData:         Record<string, string>;
  touchedProperties:        ReadonlySet<string>;
  extraUrls:                readonly ExtraUrlRow[];
  originalExtraUrls:        Record<string, string>;
  customProperties:         readonly CustomPropertyRow[];
  originalCustomProperties: Record<string, string>;
}

export interface AccountEditorSavePlan {
  targetAccountId:          string;
  inputs:                   AccountEditorValueInput[];
  propertiesToDelete:       string[];
  labelToSave:              string | null;
  nextOriginalAccountLabel: string;
  nextOriginalFormData:     Record<string, string>;
  nextExtraUrls:            ExtraUrlRow[];
  nextOriginalExtraUrls:    Record<string, string>;
  nextCustomProperties:     CustomPropertyRow[];
  nextOriginalCustomProps:  Record<string, string>;
}

/**
 * Pure planner for legacy AccountEditor form validation masks, minimal diff upserts,
 * collision-safe custom-property / URL deletes, and post-save baseline refresh.
 */
export class AccountEditorSavePlanner {
  private static readonly LEGACY_DISPLAY_MASK = /^[•●∙*]{4,}$/u;

  isLegacyDisplayMask(value: string): boolean {
    return AccountEditorSavePlanner.LEGACY_DISPLAY_MASK.test(value);
  }

  isUntouchedDisplayMask(propertyKey: string, value: string, touchedProperties: ReadonlySet<string>): boolean {
    return !touchedProperties.has(propertyKey) && this.isLegacyDisplayMask(value);
  }

  normalizeCustomPropertyKey(rawKey: string): string {
    return `custom_${ rawKey.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_') }`;
  }

  planSave(state: AccountEditorSaveState): AccountEditorSavePlan {
    const targetAccountId = state.isEditing
      ? state.accountId!
      : state.accountLabel.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_');

    const inputs: AccountEditorValueInput[] = [];
    const propertiesToDelete = new Set<string>();
    const visiblePropertyKeys = new Set(state.visiblePropertyKeys);
    const nextOriginalFormData: Record<string, string> = { ...state.originalFormData };

    for (const [key, value] of Object.entries(state.formData)) {
      // Some legacy form readers return a display mask instead of a secret.
      // Never write an untouched mask back to storage.
      if (this.isUntouchedDisplayMask(key, value, state.touchedProperties)) continue;
      if (state.isEditing) {
        if (!visiblePropertyKeys.has(key) || value === state.originalFormData[key]) continue;
      }
      inputs.push({
        integration_id: state.integrationId,
        account_id:     targetAccountId,
        property:       key,
        value,
      });
      nextOriginalFormData[key] = value;
    }

    const nextCustomProperties: CustomPropertyRow[] = [];
    const nextOriginalCustomProps: Record<string, string> = {};

    if (state.isEditing) {
      const currentCustomProperties = new Set(
        state.customProperties
          .map(property => property.property)
          .filter((property): property is string => !!property),
      );
      for (const customProperty of state.customProperties) {
        const key = customProperty.key.trim();
        const property = customProperty.property && key === customProperty.originalKey
          ? customProperty.property
          : key ? this.normalizeCustomPropertyKey(key) : '';
        const originalValue = customProperty.property
          ? state.originalCustomProperties[customProperty.property]
          : undefined;

        if (!key) {
          if (customProperty.property && originalValue !== undefined) {
            propertiesToDelete.add(customProperty.property);
          }
          nextCustomProperties.push({ key: customProperty.key, value: customProperty.value });
          continue;
        }
        if (!customProperty.value.trim()) {
          if (
            customProperty.property
            && originalValue !== undefined
            && (property !== customProperty.property || customProperty.value !== originalValue)
          ) {
            propertiesToDelete.add(customProperty.property);
            nextCustomProperties.push({ key: customProperty.key, value: customProperty.value });
          } else if (customProperty.property && originalValue !== undefined) {
            nextCustomProperties.push({ ...customProperty });
            nextOriginalCustomProps[customProperty.property] = originalValue;
          } else {
            nextCustomProperties.push({ key: customProperty.key, value: customProperty.value });
          }
          continue;
        }

        if (!customProperty.property || property !== customProperty.property) {
          inputs.push({
            integration_id: state.integrationId,
            account_id:     targetAccountId,
            property,
            value:          customProperty.value,
          });
          if (customProperty.property) propertiesToDelete.add(customProperty.property);
        } else if (customProperty.value !== originalValue) {
          inputs.push({
            integration_id: state.integrationId,
            account_id:     targetAccountId,
            property,
            value:          customProperty.value,
          });
        }
        nextCustomProperties.push({
          property,
          originalKey: key,
          key:         customProperty.key,
          value:       customProperty.value,
        });
        nextOriginalCustomProps[property] = customProperty.value;
      }
      for (const property of Object.keys(state.originalCustomProperties)) {
        if (!currentCustomProperties.has(property)) propertiesToDelete.add(property);
      }
    } else {
      for (const customProperty of state.customProperties) {
        const key = customProperty.key.trim();
        if (!key || !customProperty.value.trim()) {
          nextCustomProperties.push({ key: customProperty.key, value: customProperty.value });
          continue;
        }
        const property = this.normalizeCustomPropertyKey(key);
        inputs.push({
          integration_id: state.integrationId,
          account_id:     targetAccountId,
          property,
          value:          customProperty.value,
        });
        nextCustomProperties.push({
          property,
          originalKey: key,
          key:         customProperty.key,
          value:       customProperty.value,
        });
        nextOriginalCustomProps[property] = customProperty.value;
      }
    }

    let nextUrlIndex = 2;
    const usedUrlProperties = new Set([
      ...Object.keys(state.originalExtraUrls),
      ...state.extraUrls
        .map(url => url.property)
        .filter((property): property is string => !!property),
    ]);
    const allocateUrlProperty = (): string => {
      while (usedUrlProperties.has(`website_url_${ nextUrlIndex }`)) nextUrlIndex++;
      const property = `website_url_${ nextUrlIndex++ }`;
      usedUrlProperties.add(property);
      return property;
    };

    const nextExtraUrls: ExtraUrlRow[] = [];
    const nextOriginalExtraUrls: Record<string, string> = {};

    if (state.isEditing) {
      const currentUrlProperties = new Set(
        state.extraUrls
          .map(url => url.property)
          .filter((property): property is string => !!property),
      );
      for (const url of state.extraUrls) {
        if (!url.value.trim()) {
          if (
            url.property
            && state.originalExtraUrls[url.property] !== undefined
            && state.originalExtraUrls[url.property] !== url.value
          ) {
            propertiesToDelete.add(url.property);
            nextExtraUrls.push({ value: url.value });
          } else if (url.property && state.originalExtraUrls[url.property] !== undefined) {
            nextExtraUrls.push({ ...url });
            nextOriginalExtraUrls[url.property] = state.originalExtraUrls[url.property];
          } else {
            nextExtraUrls.push({ value: url.value });
          }
          continue;
        }
        if (!url.property) {
          const property = allocateUrlProperty();
          inputs.push({
            integration_id: state.integrationId,
            account_id:     targetAccountId,
            property,
            value:          url.value,
          });
          nextExtraUrls.push({ property, value: url.value });
          nextOriginalExtraUrls[property] = url.value;
        } else {
          if (url.value !== state.originalExtraUrls[url.property]) {
            inputs.push({
              integration_id: state.integrationId,
              account_id:     targetAccountId,
              property:       url.property,
              value:          url.value,
            });
          }
          nextExtraUrls.push({ property: url.property, value: url.value });
          nextOriginalExtraUrls[url.property] = url.value;
        }
      }
      for (const property of Object.keys(state.originalExtraUrls)) {
        if (!currentUrlProperties.has(property)) propertiesToDelete.add(property);
      }
    } else {
      for (const url of state.extraUrls) {
        if (!url.value.trim()) {
          nextExtraUrls.push({ value: url.value });
          continue;
        }
        const property = `website_url_${ nextUrlIndex++ }`;
        inputs.push({
          integration_id: state.integrationId,
          account_id:     targetAccountId,
          property,
          value:          url.value,
        });
        nextExtraUrls.push({ property, value: url.value });
        nextOriginalExtraUrls[property] = url.value;
      }
    }

    // Never delete any property that is being written in the same save
    // (e.g. renaming custom_a -> custom_b while deleting the old custom_b row).
    const writtenProperties = new Set(inputs.map(input => input.property));
    for (const property of writtenProperties) {
      propertiesToDelete.delete(property);
    }

    const trimmedLabel = state.accountLabel.trim();
    const labelToSave = trimmedLabel && (!state.isEditing || trimmedLabel !== state.originalAccountLabel)
      ? trimmedLabel
      : null;

    return {
      targetAccountId,
      inputs,
      propertiesToDelete:       [...propertiesToDelete],
      labelToSave,
      nextOriginalAccountLabel: labelToSave ?? state.originalAccountLabel,
      nextOriginalFormData,
      nextExtraUrls,
      nextOriginalExtraUrls,
      nextCustomProperties,
      nextOriginalCustomProps,
    };
  }
}
