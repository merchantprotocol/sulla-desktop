// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import semver from 'semver';

import { PluginError } from './PluginErrors';
import { PluginPackagePath } from './PluginPackagePath';

import { PLUGIN_HOST_API_VERSION } from '@pkg/shared/plugins/PluginBridgeProtocol';
import {
  PLUGIN_API_VERSION, PLUGIN_ID_PATTERN, PLUGIN_SLOTS,
  type PluginContributions, type PluginManifest, type PluginSlot,
} from '@pkg/shared/plugins/PluginManifest';
import { PluginPermissionCatalog, type PluginPermission } from '@pkg/shared/plugins/PluginPermissions';

type Json = Record<string, unknown>;

/**
 * Validates a `sulla-plugin.json` against contract v1 and the package's file list.
 * Strict: unknown keys, slots or permissions are rejected with a clear message.
 */
export class PluginManifestValidator {
  private static readonly TOP_LEVEL_KEYS = new Set([
    'apiVersion', 'id', 'name', 'version', 'author', 'description', 'icon', 'sullaApi', 'permissions', 'network', 'contributions',
  ]);

  private static readonly SLOT_KEYS: Readonly<Record<PluginSlot, readonly string[]>> = {
    chat_header_action: ['title', 'icon', 'opens'],
    chat_side_panel:    ['title', 'entry', 'defaultWidth'],
    settings_page:      ['title', 'entry'],
    sidebar_entry:      ['title', 'icon', 'entry'],
  };

  private static readonly SLOT_ENTRY_REQUIRED: ReadonlySet<PluginSlot> = new Set<PluginSlot>(['chat_side_panel', 'settings_page', 'sidebar_entry']);

  constructor(private readonly hostApiVersion: string = PLUGIN_HOST_API_VERSION) {}

  /** @param files relative POSIX paths of every regular file in the package. */
  validate(raw: unknown, files: ReadonlySet<string>): PluginManifest {
    const manifest = this.object(raw, 'manifest');
    for (const key of Object.keys(manifest)) {
      if (!PluginManifestValidator.TOP_LEVEL_KEYS.has(key)) this.fail(`unknown manifest field "${ key }"`);
    }
    if (manifest.apiVersion !== PLUGIN_API_VERSION) this.fail(`apiVersion must be "${ PLUGIN_API_VERSION }"`);
    const id = this.string(manifest.id, 'id');
    if (!PLUGIN_ID_PATTERN.test(id)) this.fail(`id "${ id }" must match ${ PLUGIN_ID_PATTERN }`);
    const version = this.string(manifest.version, 'version');
    if (semver.valid(version) !== version) this.fail(`version "${ version }" is not a valid semver version`);
    const sullaApi = this.string(manifest.sullaApi, 'sullaApi');
    if (!semver.validRange(sullaApi)) this.fail(`sullaApi "${ sullaApi }" is not a valid semver range`);
    if (!semver.satisfies(this.hostApiVersion, sullaApi)) this.fail(`sullaApi "${ sullaApi }" does not include this app's plugin API ${ this.hostApiVersion }`);

    const permissions = this.permissions(manifest.permissions);
    const result: PluginManifest = {
      apiVersion:    PLUGIN_API_VERSION,
      id,
      name:          this.string(manifest.name, 'name', 80),
      version,
      author:        this.author(manifest.author),
      sullaApi,
      permissions,
      network:       { origins: this.origins(manifest.network, permissions) },
      contributions: this.contributions(manifest.contributions, files),
    };
    if (manifest.description !== undefined) result.description = this.string(manifest.description, 'description', 2000);
    if (manifest.icon !== undefined) result.icon = this.file(manifest.icon, 'icon', files);
    return result;
  }

  private permissions(raw: unknown): PluginPermission[] {
    if (!Array.isArray(raw)) this.fail('permissions must be an array');
    const seen = new Set<string>();
    for (const value of raw as unknown[]) {
      if (!PluginPermissionCatalog.isPermission(value)) this.fail(`unknown permission "${ String(value) }"`);
      if (seen.has(value as string)) this.fail(`permission "${ String(value) }" is listed twice`);
      seen.add(value as string);
    }
    return [...raw as PluginPermission[]];
  }

  private origins(raw: unknown, permissions: readonly PluginPermission[]): string[] {
    if (raw === undefined) return [];
    const network = this.object(raw, 'network');
    for (const key of Object.keys(network)) if (key !== 'origins') this.fail(`unknown network field "${ key }"`);
    if (network.origins === undefined) return [];
    if (!Array.isArray(network.origins)) this.fail('network.origins must be an array');
    const origins = (network.origins as unknown[]).map(value => this.origin(value));
    if (new Set(origins).size !== origins.length) this.fail('network.origins has duplicates');
    if (origins.length && !permissions.includes('network')) this.fail('network.origins requires the "network" permission');
    return origins;
  }

  private origin(value: unknown): string {
    const text = this.string(value, 'network origin');
    let parsed: URL;
    try { parsed = new URL(text) } catch { this.fail(`network origin "${ text }" is not a URL`) }
    if (parsed!.protocol !== 'https:') this.fail(`network origin "${ text }" must use https`);
    if (parsed!.origin !== text) this.fail(`network origin "${ text }" must be a bare origin like https://api.example.com`);
    return text;
  }

  private author(raw: unknown): PluginManifest['author'] {
    const author = this.object(raw, 'author');
    for (const key of Object.keys(author)) if (key !== 'name' && key !== 'url') this.fail(`unknown author field "${ key }"`);
    const result: PluginManifest['author'] = { name: this.string(author.name, 'author.name', 120) };
    if (author.url !== undefined) {
      const url = this.string(author.url, 'author.url');
      if (!url.startsWith('https://') || !URL.canParse(url)) this.fail('author.url must be an https URL');
      result.url = url;
    }
    return result;
  }

  private contributions(raw: unknown, files: ReadonlySet<string>): PluginContributions {
    const contributions = this.object(raw, 'contributions');
    const slots = Object.keys(contributions);
    if (!slots.length) this.fail('contributions must declare at least one slot');
    const result: Json = {};
    for (const slot of slots) {
      if (!(PLUGIN_SLOTS as readonly string[]).includes(slot)) this.fail(`unknown contribution slot "${ slot }"`);
      result[slot] = this.slot(slot as PluginSlot, contributions[slot], files);
    }
    const header = result.chat_header_action as Json | undefined;
    if (header && !result.chat_side_panel) this.fail('chat_header_action opens chat_side_panel, which is not declared');
    return result as PluginContributions;
  }

  private slot(slot: PluginSlot, raw: unknown, files: ReadonlySet<string>): Json {
    const value = this.object(raw, slot);
    const allowed = PluginManifestValidator.SLOT_KEYS[slot];
    for (const key of Object.keys(value)) if (!allowed.includes(key)) this.fail(`unknown field "${ key }" in ${ slot }`);
    const result: Json = { title: this.string(value.title, `${ slot }.title`, 80) };
    if (PluginManifestValidator.SLOT_ENTRY_REQUIRED.has(slot)) {
      const entry = this.file(value.entry, `${ slot }.entry`, files);
      if (!/\.html?$/.test(entry)) this.fail(`${ slot }.entry must be an .html file`);
      result.entry = entry;
    }
    if (value.icon !== undefined) result.icon = this.file(value.icon, `${ slot }.icon`, files);
    if (slot === 'chat_header_action') {
      if (value.opens !== 'chat_side_panel') this.fail('chat_header_action.opens must be "chat_side_panel"');
      result.opens = value.opens;
    }
    if (slot === 'chat_side_panel' && value.defaultWidth !== undefined) {
      const width = value.defaultWidth;
      if (typeof width !== 'number' || !Number.isInteger(width) || width < 240 || width > 960) this.fail('chat_side_panel.defaultWidth must be an integer from 240 to 960');
      result.defaultWidth = width;
    }
    return result;
  }

  private file(value: unknown, label: string, files: ReadonlySet<string>): string {
    const filePath = this.string(value, label);
    if (!PluginPackagePath.isSafe(filePath)) this.fail(`${ label } "${ filePath }" must be a relative path inside the package`);
    if (!files.has(filePath)) this.fail(`${ label } "${ filePath }" is missing from the package`);
    return filePath;
  }

  private object(value: unknown, label: string): Json {
    if (!value || typeof value !== 'object' || Array.isArray(value)) this.fail(`${ label } must be an object`);
    return value as Json;
  }

  private string(value: unknown, label: string, max = 512): string {
    if (typeof value !== 'string' || !value.trim()) this.fail(`${ label } must be a non-empty string`);
    if ((value as string).length > max) this.fail(`${ label } is longer than ${ max } characters`);
    return value as string;
  }

  private fail(message: string): never {
    throw new PluginError('invalid_manifest', `Plugin manifest rejected: ${ message }`);
  }
}
