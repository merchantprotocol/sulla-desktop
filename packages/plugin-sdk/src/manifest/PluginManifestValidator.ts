// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import {
  PLUGIN_API_VERSION, PLUGIN_HOST_API_VERSION, PLUGIN_ID_PATTERN, PLUGIN_PERMISSIONS, PLUGIN_SLOTS, PLUGIN_VIEW_SLOTS,
  type PluginManifest, type PluginSlot,
} from '../protocol/v1.js';
import { PluginPackagePath } from './PluginPackagePath.js';
import { Semver } from './Semver.js';

export interface ManifestValidationResult {
  ok:       boolean;
  /** Every problem found, each one enough on its own for Desktop to refuse the package. */
  errors:   string[];
  /** Allowed by Desktop, but probably not what you meant. */
  warnings: string[];
  /** The manifest, present only when ok. */
  manifest?: PluginManifest;
}

type Json = Record<string, unknown>;

/**
 * Checks a `sulla-plugin.json` against contract v1 with the same rules Desktop applies
 * at install (main/plugins/PluginManifestValidator.ts), but reports every problem at
 * once instead of stopping at the first.
 */
export class PluginManifestValidator {
  private static readonly TOP_LEVEL_KEYS: ReadonlySet<string> = new Set([
    'apiVersion', 'id', 'name', 'version', 'author', 'description', 'icon', 'sullaApi', 'permissions', 'network', 'contributions',
  ]);

  private static readonly SLOT_KEYS: Readonly<Record<PluginSlot, readonly string[]>> = {
    chat_header_action: ['title', 'icon', 'opens'],
    chat_side_panel:    ['title', 'entry', 'defaultWidth'],
    settings_page:      ['title', 'entry'],
    sidebar_entry:      ['title', 'icon', 'entry'],
  };

  constructor(private readonly hostApiVersion: string = PLUGIN_HOST_API_VERSION, private readonly semver: Semver = new Semver()) {}

  /** @param files relative POSIX paths of every file that will be in the package. */
  validate(raw: unknown, files: ReadonlySet<string>): ManifestValidationResult {
    const run = new ManifestCheckRun(files);
    if (!run.object(raw, 'manifest')) return run.result(undefined);
    const manifest = raw as Json;

    for (const key of Object.keys(manifest)) {
      if (!PluginManifestValidator.TOP_LEVEL_KEYS.has(key)) run.error(`unknown manifest field "${ key }"`);
    }
    if (manifest.apiVersion !== PLUGIN_API_VERSION) run.error(`apiVersion must be "${ PLUGIN_API_VERSION }"`);
    const id = run.string(manifest.id, 'id');
    if (id !== null && !PLUGIN_ID_PATTERN.test(id)) run.error(`id "${ id }" must match ${ PLUGIN_ID_PATTERN } (lowercase letters, digits, "." and "-", 3-64 chars)`);
    const version = run.string(manifest.version, 'version');
    if (version !== null && !this.semver.isValidVersion(version)) run.error(`version "${ version }" is not a valid semver version`);
    const sullaApi = run.string(manifest.sullaApi, 'sullaApi');
    if (sullaApi !== null) {
      if (!this.semver.isValidRange(sullaApi)) run.error(`sullaApi "${ sullaApi }" is not a valid semver range`);
      else if (!this.semver.satisfies(this.hostApiVersion, sullaApi)) run.error(`sullaApi "${ sullaApi }" does not include the plugin API ${ this.hostApiVersion }`);
    }
    run.string(manifest.name, 'name', 80);
    this.author(run, manifest.author);
    if (manifest.description !== undefined) run.string(manifest.description, 'description', 2000);
    if (manifest.icon !== undefined) run.file(manifest.icon, 'icon');
    const permissions = this.permissions(run, manifest.permissions);
    this.network(run, manifest.network, permissions);
    this.contributions(run, manifest.contributions);

    return run.result(manifest as unknown as PluginManifest);
  }

  private permissions(run: ManifestCheckRun, raw: unknown): string[] {
    if (!Array.isArray(raw)) {
      run.error('permissions must be an array (use [] for none)');
      return [];
    }
    const known: readonly string[] = PLUGIN_PERMISSIONS;
    const seen = new Set<string>();
    for (const value of raw as unknown[]) {
      if (typeof value !== 'string' || !known.includes(value)) run.error(`unknown permission "${ String(value) }" (allowed: ${ known.join(', ') })`);
      else if (seen.has(value)) run.error(`permission "${ value }" is listed twice`);
      else seen.add(value);
    }
    return [...seen];
  }

  private network(run: ManifestCheckRun, raw: unknown, permissions: readonly string[]): void {
    if (raw === undefined) {
      if (permissions.includes('network')) run.warning('"network" permission is declared but network.origins is empty, so it allows nothing');
      return;
    }
    if (!run.object(raw, 'network')) return;
    const network = raw as Json;
    for (const key of Object.keys(network)) if (key !== 'origins') run.error(`unknown network field "${ key }"`);
    if (network.origins === undefined) return;
    if (!Array.isArray(network.origins)) {
      run.error('network.origins must be an array');
      return;
    }
    const origins = (network.origins as unknown[]).map(value => this.origin(run, value)).filter((value): value is string => value !== null);
    if (new Set(origins).size !== origins.length) run.error('network.origins has duplicates');
    if (network.origins.length && !permissions.includes('network')) run.error('network.origins requires the "network" permission');
    if (!network.origins.length && permissions.includes('network')) run.warning('"network" permission is declared but network.origins is empty, so it allows nothing');
  }

  private origin(run: ManifestCheckRun, value: unknown): string | null {
    const text = run.string(value, 'network origin');
    if (text === null) return null;
    let parsed: URL;
    try {
      parsed = new URL(text);
    } catch {
      run.error(`network origin "${ text }" is not a URL`);
      return null;
    }
    if (parsed.protocol !== 'https:') run.error(`network origin "${ text }" must use https`);
    else if (parsed.origin !== text) run.error(`network origin "${ text }" must be a bare origin like https://api.example.com`);
    return text;
  }

  private author(run: ManifestCheckRun, raw: unknown): void {
    if (!run.object(raw, 'author')) return;
    const author = raw as Json;
    for (const key of Object.keys(author)) if (key !== 'name' && key !== 'url') run.error(`unknown author field "${ key }"`);
    run.string(author.name, 'author.name', 120);
    if (author.url === undefined) return;
    const url = run.string(author.url, 'author.url');
    if (url !== null && (!url.startsWith('https://') || !URL.canParse(url))) run.error('author.url must be an https URL');
  }

  private contributions(run: ManifestCheckRun, raw: unknown): void {
    if (!run.object(raw, 'contributions')) return;
    const contributions = raw as Json;
    const slots = Object.keys(contributions);
    if (!slots.length) run.error('contributions must declare at least one slot');
    const known: readonly string[] = PLUGIN_SLOTS;
    for (const slot of slots) {
      if (!known.includes(slot)) run.error(`unknown contribution slot "${ slot }" (allowed: ${ known.join(', ') })`);
      else this.slot(run, slot as PluginSlot, contributions[slot]);
    }
    if (contributions.chat_header_action !== undefined && contributions.chat_side_panel === undefined) {
      run.error('chat_header_action opens chat_side_panel, which is not declared');
    }
  }

  private slot(run: ManifestCheckRun, slot: PluginSlot, raw: unknown): void {
    if (!run.object(raw, slot)) return;
    const value = raw as Json;
    const allowed = PluginManifestValidator.SLOT_KEYS[slot];
    for (const key of Object.keys(value)) if (!allowed.includes(key)) run.error(`unknown field "${ key }" in ${ slot }`);
    run.string(value.title, `${ slot }.title`, 80);
    if ((PLUGIN_VIEW_SLOTS as readonly string[]).includes(slot)) {
      const entry = run.file(value.entry, `${ slot }.entry`);
      if (entry !== null && !/\.html?$/.test(entry)) run.error(`${ slot }.entry must be an .html file`);
    }
    if (value.icon !== undefined) run.file(value.icon, `${ slot }.icon`);
    if (slot === 'chat_header_action' && value.opens !== 'chat_side_panel') run.error('chat_header_action.opens must be "chat_side_panel"');
    if (slot === 'chat_side_panel' && value.defaultWidth !== undefined) {
      const width = value.defaultWidth;
      if (typeof width !== 'number' || !Number.isInteger(width) || width < 240 || width > 960) run.error('chat_side_panel.defaultWidth must be an integer from 240 to 960');
    }
  }
}

/** Collects the findings of one validate() call. */
class ManifestCheckRun {
  private readonly errors: string[] = [];
  private readonly warnings: string[] = [];

  constructor(private readonly files: ReadonlySet<string>) {}

  error(message: string): void { this.errors.push(message) }

  warning(message: string): void { this.warnings.push(message) }

  object(value: unknown, label: string): boolean {
    if (value && typeof value === 'object' && !Array.isArray(value)) return true;
    this.error(`${ label } must be an object`);
    return false;
  }

  string(value: unknown, label: string, max = 512): string | null {
    if (typeof value !== 'string' || !value.trim()) {
      this.error(`${ label } must be a non-empty string`);
      return null;
    }
    if (value.length > max) this.error(`${ label } is longer than ${ max } characters`);
    return value;
  }

  file(value: unknown, label: string): string | null {
    const filePath = this.string(value, label);
    if (filePath === null) return null;
    if (!PluginPackagePath.isSafe(filePath)) {
      this.error(`${ label } "${ filePath }" must be a relative path inside the package`);
      return null;
    }
    if (!this.files.has(filePath)) this.error(`${ label } "${ filePath }" is missing from the package`);
    return filePath;
  }

  result(manifest: PluginManifest | undefined): ManifestValidationResult {
    const ok = this.errors.length === 0;
    return ok && manifest
      ? { ok, errors: [], warnings: [...this.warnings], manifest }
      : { ok: false, errors: [...this.errors], warnings: [...this.warnings] };
  }
}
