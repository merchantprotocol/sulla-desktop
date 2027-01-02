// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

const LEGACY_STATUS_COLORS:Readonly<Record<string, string>> = {
  blue:'#3b82f6',
  purple:'#8b5cf6',
  violet:'#8b5cf6',
  green:'#22c55e',
  emerald:'#10b981',
  red:'#ef4444',
  rose:'#f43f5e',
  orange:'#f59e0b',
  amber:'#f59e0b',
  yellow:'#eab308',
  teal:'#14b8a6',
  cyan:'#06b6d4',
  pink:'#ec4899',
  gray:'#64748b',
  grey:'#64748b',
  slate:'#64748b',
};

/** Normalizes legacy CSS color keywords on status options to accessible light/dark theme tokens. */
export class SheetDatabaseStatusColorResolver {
  resolve(rawColor:string | undefined, fallback = 'var(--accent-primary)'):string {
    const trimmed = rawColor?.trim() ?? '';
    if (!trimmed) return fallback;
    const normalized = LEGACY_STATUS_COLORS[trimmed.toLocaleLowerCase('en-US')];
    return normalized ?? trimmed;
  }
}
