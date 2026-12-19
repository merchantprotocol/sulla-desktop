// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Marketplace kind contract shared by renderer, main, and agent tools. */
export const MARKETPLACE_KINDS = [
  { kind: 'package', aliases: [], label: 'Abilities', singular: 'Ability', icon: '📦', color: '#5096b3', desktopOnly: false, cloudInstallable: true },
  { kind: 'routine', aliases: ['workflow'], label: 'Workflows', singular: 'Workflow', icon: '⛓', color: '#5096b3', desktopOnly: false, cloudInstallable: true },
  { kind: 'agent', aliases: [], label: 'Agents', singular: 'Agent', icon: '🤖', color: '#8b7cf6', desktopOnly: true, cloudInstallable: true },
  { kind: 'skill', aliases: [], label: 'Skills', singular: 'Skill', icon: '✦', color: '#e0a84a', desktopOnly: false, cloudInstallable: true },
  { kind: 'function', aliases: [], label: 'Functions', singular: 'Function', icon: 'ƒ', color: '#4fb39a', desktopOnly: true, cloudInstallable: false },
  { kind: 'integration', aliases: [], label: 'Integrations', singular: 'Integration', icon: '🔌', color: '#d0708a', desktopOnly: true, cloudInstallable: false },
  { kind: 'recipe', aliases: [], label: 'Recipes', singular: 'Recipe', icon: '📦', color: '#8a94a6', desktopOnly: true, cloudInstallable: false },
  { kind: 'files', aliases: ['file', 'files-app'], label: 'Files', singular: 'Files', icon: '📁', color: '#3ea89f', desktopOnly: true, cloudInstallable: false },
] as const;

export type MarketplaceKind = typeof MARKETPLACE_KINDS[number]['kind'];
export type MarketplaceKindInput = MarketplaceKind | typeof MARKETPLACE_KINDS[number]['aliases'][number];

export const MARKETPLACE_KIND_OPTIONS = [
  { value: 'all', label: 'All', icon: '', color: '' },
  ...MARKETPLACE_KINDS.map(({ kind, label, icon, color }) => ({ value: kind, label, icon, color })),
] as const;

export function normalizeMarketplaceKind(value: unknown): MarketplaceKind | null {
  if (typeof value !== 'string') return null;
  const raw = value.trim().toLowerCase();
  if (!raw) return null;

  const exactMatch = MARKETPLACE_KINDS.find(
    entry => entry.kind === raw || (entry.aliases as readonly string[]).includes(raw),
  );
  if (exactMatch) return exactMatch.kind;

  if (raw.endsWith('s')) {
    const singular = raw.slice(0, -1);
    const pluralMatch = MARKETPLACE_KINDS.find(
      entry => entry.kind === singular || (entry.aliases as readonly string[]).includes(singular),
    );
    if (pluralMatch) return pluralMatch.kind;
  }

  return null;
}

export function marketplaceKindInfo(value: unknown) {
  const kind = normalizeMarketplaceKind(value);

  return MARKETPLACE_KINDS.find(entry => entry.kind === kind) ?? null;
}

export function marketplaceKindLabel(value: unknown, plural = false): string {
  const info = marketplaceKindInfo(value);

  return info ? (plural ? info.label : info.singular) : String(value ?? '');
}
