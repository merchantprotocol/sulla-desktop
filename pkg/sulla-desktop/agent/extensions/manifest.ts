// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import { EXTENSION_UI_SLOTS } from './ExtensionUIRegistry';
import { isRegisteredExtensionHookName } from './HookRegistry';
const SEMVER_RANGE = /^(?:\^|~|>=|<=|>|<)?\d+\.\d+\.\d+(?:\s+(?:\^|~|>=|<=|>|<)\d+\.\d+\.\d+)*$/;
export function validateExtensionContract(manifest: any, label = 'manifest', kind?: string): string[] {
  const issues: string[] = [];
  if (!manifest?.sullaApi) issues.push(`Note: ${ label}: legacy manifest has no "sullaApi"; new Extension Contract v1 manifests must declare it.`);
  else if (typeof manifest.sullaApi !== 'string' || !SEMVER_RANGE.test(manifest.sullaApi)) issues.push(`${ label}: "sullaApi" must be a semantic version or range (for example "^1.0.0")`);
  if (manifest?.hooks !== undefined) {
    if (!Array.isArray(manifest.hooks)) issues.push(`${ label}: "hooks" must be an array`);
    else manifest.hooks.forEach((hook: any, index: number) => {
      const name = typeof hook === 'string' ? hook : hook?.name;
      if (!isRegisteredExtensionHookName(name)) issues.push(`${ label}: hooks[${ index }] names unknown hook "${ String(name) }"`);
      if (kind && kind !== 'function' && (!hook || typeof hook !== 'object' || typeof hook.function !== 'string' || !hook.function.trim())) issues.push(`${ label}: hooks[${ index }] must reference a function`);
      if (hook && typeof hook === 'object' && hook.priority !== undefined && (!Number.isInteger(hook.priority) || hook.priority < 0)) issues.push(`${ label}: hooks[${ index }].priority must be a non-negative integer`);
    });
  }
  if (manifest?.ui !== undefined) {
    if (!Array.isArray(manifest.ui)) issues.push(`${ label}: "ui" must be an array`);
    else manifest.ui.forEach((item: any, index: number) => {
      if (!item || typeof item !== 'object') return void issues.push(`${ label}: ui[${ index }] must be an object`);
      if (!EXTENSION_UI_SLOTS.includes(item.slot)) issues.push(`${ label}: ui[${ index }] names unknown slot "${ String(item.slot) }"`);
      for (const key of ['id', 'label', 'component']) if (typeof item[key] !== 'string' || !item[key].trim()) issues.push(`${ label}: ui[${ index }].${ key } is required`);
      if (item.slot === 'integration_panel' && !isValidIntegrationPanelEntry(item)) issues.push(`${ label}: ui[${ index }] integration_panel needs "integration" (an integration id) and a relative "component" path to an .html file inside the function folder`);
    });
  }
  return issues;
}

/** An `integration_panel` UI entry names its integration and a relative `.html` file that stays inside the function folder. */
export function isValidIntegrationPanelEntry(item: { integration?: unknown; component?: unknown }): boolean {
  if (typeof item?.integration !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(item.integration.trim())) return false;
  const component = typeof item.component === 'string' ? item.component.trim() : '';
  if (!/\.html?$/i.test(component) || component.startsWith('/') || component.includes('\\') || /^[a-z]+:/i.test(component)) return false;
  return !component.split('/').some(part => part === '..' || part === '');
}
