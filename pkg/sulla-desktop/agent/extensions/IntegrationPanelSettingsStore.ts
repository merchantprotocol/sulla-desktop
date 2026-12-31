// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ExtensionUIContribution } from './ExtensionUIRegistry';

export interface IntegrationPanelSettingsRef { extensionId: string; integrationId: string; panelId: string }

export type IntegrationPanelSettingsResult =
  | { ok: true; values: Record<string, unknown> }
  | { ok: false; error: string };

export interface IntegrationPanelSettingsStoreOptions {
  /** Registered UI contributions; only a registered integration panel may read or write settings. */
  listUi:    () => readonly ExtensionUIContribution[];
  settings:  { get(key: string, fallback: unknown): Promise<unknown>; set(key: string, value: unknown, cast: 'json'): Promise<void> };
  maxBytes?: number;
}

/**
 * Settings storage for sandboxed plugin integration panels.
 *
 * The key is always built here from the panel's registered identity,
 * `extensions.<extensionId>.integrations.<integrationId>.<panelId>`; the plugin only ever sends
 * values. Values must be a plain JSON object (objects, arrays, strings, finite numbers,
 * booleans, null) no bigger than 64 KB. Nothing else in the settings store, and no vault item,
 * is reachable through this class.
 */
export class IntegrationPanelSettingsStore {
  static readonly MAX_BYTES = 64 * 1024;
  static readonly MAX_DEPTH = 32;
  private static readonly SEGMENT = /^[a-z0-9][a-z0-9._:-]*$/i;

  private readonly maxBytes: number;

  constructor(private readonly options: IntegrationPanelSettingsStoreOptions) {
    this.maxBytes = options.maxBytes ?? IntegrationPanelSettingsStore.MAX_BYTES;
  }

  /** The fixed settings key for a registered panel, or null when the panel isn't registered or an id is unsafe. */
  keyFor(ref: IntegrationPanelSettingsRef): string | null {
    const extensionId = String(ref?.extensionId ?? '');
    const integrationId = String(ref?.integrationId ?? '');
    const panelId = String(ref?.panelId ?? '');
    if (![extensionId, integrationId, panelId].every(part => IntegrationPanelSettingsStore.SEGMENT.test(part))) return null;
    const registered = this.options.listUi().some(item => item.slot === 'integration_panel' &&
      item.extensionId === extensionId && item.id === panelId && item.integration?.trim() === integrationId);
    return registered ? `extensions.${ extensionId }.integrations.${ integrationId }.${ panelId }` : null;
  }

  async get(ref: IntegrationPanelSettingsRef): Promise<IntegrationPanelSettingsResult> {
    const key = this.keyFor(ref);
    if (!key) return { ok: false, error: 'This panel is not installed.' };
    const stored = await this.options.settings.get(key, {});
    return { ok: true, values: this.isPlainObject(stored) && this.validate(stored) === null ? stored : {} };
  }

  async set(ref: IntegrationPanelSettingsRef, values: unknown): Promise<IntegrationPanelSettingsResult> {
    const key = this.keyFor(ref);
    if (!key) return { ok: false, error: 'This panel is not installed.' };
    const problem = this.validate(values);
    if (problem) return { ok: false, error: problem };
    const copy = JSON.parse(JSON.stringify(values)) as Record<string, unknown>;
    await this.options.settings.set(key, copy, 'json');
    return { ok: true, values: copy };
  }

  /** null when the values can be stored, otherwise the reason they can't. */
  validate(values: unknown): string | null {
    if (!this.isPlainObject(values)) return 'Panel settings must be an object.';
    if (!this.isJsonValue(values, 0)) return 'Panel settings may only hold objects, arrays, text, numbers, true/false and null.';
    if (Buffer.byteLength(JSON.stringify(values), 'utf8') > this.maxBytes) return `Panel settings are larger than ${ Math.round(this.maxBytes / 1024) } KB.`;
    return null;
  }

  private isJsonValue(value: unknown, depth: number): boolean {
    if (depth > IntegrationPanelSettingsStore.MAX_DEPTH) return false;
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
    if (typeof value === 'number') return Number.isFinite(value);
    if (Array.isArray(value)) return value.every(item => this.isJsonValue(item, depth + 1));
    if (this.isPlainObject(value)) {
      return Object.keys(value).every(name => name !== '__proto__' && this.isJsonValue(value[name], depth + 1));
    }
    return false;
  }

  private isPlainObject(value: unknown): value is Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  }
}
