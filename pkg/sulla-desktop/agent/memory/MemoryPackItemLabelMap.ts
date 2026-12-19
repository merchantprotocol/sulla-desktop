// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { MultiDomainObservationLevel } from './MultiDomainObservationContracts';

export type MemoryPackItemLabel = 'DO' | "DON'T" | 'LESSON' | 'DECIDED' | 'TRUE' | 'PREFER';

export interface MemoryPackItemLabelRule {
  /** Memory-pack item kind ('policy' | 'conclusion'); null matches any kind. */
  readonly kind:  string | null;
  /** Memory-pack item ptype; null matches a missing ptype only. */
  readonly ptype: string | null;
  readonly label: MemoryPackItemLabel;
}

/**
 * Maps a memory-pack item's kind/ptype/origin to its canonical label, the "(noun)" written after
 * the subject title, and the fact/inference observation level.
 *
 * kind/ptype -> label (first match wins):
 *   any/do -> DO, any/dont -> DON'T, any/lesson -> LESSON, any/direction -> DECIDED, any/preference -> PREFER,
 *   conclusion/(none) -> TRUE, policy/(none) -> DO, anything else -> TRUE.
 * level: 'fact' when origin is user_stated or seeded (authored instructions); 'inference' otherwise.
 */
export class MemoryPackItemLabelMap {
  static readonly RULES: readonly MemoryPackItemLabelRule[] = Object.freeze([
    { kind: null, ptype: 'do', label: 'DO' },
    { kind: null, ptype: 'dont', label: "DON'T" },
    { kind: null, ptype: 'lesson', label: 'LESSON' },
    { kind: null, ptype: 'direction', label: 'DECIDED' },
    { kind: null, ptype: 'preference', label: 'PREFER' },
    { kind: 'conclusion', ptype: null, label: 'TRUE' },
    { kind: 'policy', ptype: null, label: 'DO' },
  ]);

  static readonly FALLBACK_LABEL: MemoryPackItemLabel = 'TRUE';

  static readonly NOUNS: Readonly<Record<MemoryPackItemLabel, string>> = Object.freeze({
    'DO':      'rule',
    "DON'T":   'rule',
    'LESSON':  'lesson',
    'DECIDED': 'decision',
    'TRUE':    'fact',
    'PREFER':  'preference',
  });

  static readonly FACT_ORIGINS: readonly string[] = Object.freeze(['user_stated', 'seeded']);

  constructor(
    readonly rules: readonly MemoryPackItemLabelRule[] = MemoryPackItemLabelMap.RULES,
    readonly fallbackLabel: MemoryPackItemLabel = MemoryPackItemLabelMap.FALLBACK_LABEL,
    readonly nouns: Readonly<Record<MemoryPackItemLabel, string>> = MemoryPackItemLabelMap.NOUNS,
    readonly factOrigins: readonly string[] = MemoryPackItemLabelMap.FACT_ORIGINS,
  ) {}

  labelOf(kind: string, ptype: string | null): MemoryPackItemLabel {
    const rule = this.rules.find(candidate => (candidate.kind === null || candidate.kind === kind) && candidate.ptype === ptype);
    return rule?.label ?? this.fallbackLabel;
  }

  nounOf(label: MemoryPackItemLabel): string {
    return this.nouns[label];
  }

  levelOf(origin: string): MultiDomainObservationLevel {
    return this.factOrigins.includes(origin) ? 'fact' : 'inference';
  }
}
