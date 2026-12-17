// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { MultiDomainObservationLevel } from '../MultiDomainObservationContracts';

export type V7ItemLabel = 'DO' | "DON'T" | 'LESSON' | 'DECIDED' | 'TRUE' | 'PREFER';

export interface V7ItemLabelRule {
  /** v7 kind ('policy' | 'conclusion'); null matches any kind. */
  readonly kind: string | null;
  /** v7 ptype; null matches a missing ptype only. */
  readonly ptype: string | null;
  readonly label: V7ItemLabel;
}

/**
 * How a v7 item's kind/ptype/origin become the migrated label, the "(noun)" written after the subject title,
 * and the fact/inference level.
 *
 * kind/ptype -> label (first match wins):
 *   any/do -> DO, any/dont -> DON'T, any/lesson -> LESSON, any/direction -> DECIDED, any/preference -> PREFER,
 *   conclusion/(none) -> TRUE, policy/(none) -> DO, anything else -> TRUE.
 * level: 'fact' when origin is user_stated (Jonathon said it) or seeded (authored instructions); 'inference'
 * for observed_outcome, model_inferred and anything else (v7 drew it from evidence).
 *
 * Content markers: labels whose meaning the "(noun)" cannot carry are also written in front of the text as
 * "<LABEL>: ", the way v7 displayed them ("**DON'T** text") and the way seed packs author them ("DON'T: text").
 * Only DON'T needs it: "(rule)" says DO, so without the marker a prohibition reads as its opposite. legacy() is
 * the map as @1/@2 first applied it (no markers); v7-subject-memory@3 corrects rows written that way.
 */
export class V7ItemLabelMap {
  static readonly RULES: readonly V7ItemLabelRule[] = Object.freeze([
    { kind: null, ptype: 'do', label: 'DO' },
    { kind: null, ptype: 'dont', label: "DON'T" },
    { kind: null, ptype: 'lesson', label: 'LESSON' },
    { kind: null, ptype: 'direction', label: 'DECIDED' },
    { kind: null, ptype: 'preference', label: 'PREFER' },
    { kind: 'conclusion', ptype: null, label: 'TRUE' },
    { kind: 'policy', ptype: null, label: 'DO' },
  ]);

  static readonly FALLBACK_LABEL: V7ItemLabel = 'TRUE';

  static readonly NOUNS: Readonly<Record<V7ItemLabel, string>> = Object.freeze({
    'DO':      'rule',
    "DON'T":   'rule',
    'LESSON':  'lesson',
    'DECIDED': 'decision',
    'TRUE':    'fact',
    'PREFER':  'preference',
  });

  static readonly FACT_ORIGINS: readonly string[] = Object.freeze(['user_stated', 'seeded']);

  static readonly CONTENT_MARKERS: readonly V7ItemLabel[] = Object.freeze(["DON'T"]);

  /** The map exactly as @1/@2 first applied it: no content markers (DON'T rendered as a bare "(rule)"). */
  static legacy(): V7ItemLabelMap {
    return new V7ItemLabelMap(V7ItemLabelMap.RULES, V7ItemLabelMap.FALLBACK_LABEL, V7ItemLabelMap.NOUNS, V7ItemLabelMap.FACT_ORIGINS, []);
  }

  constructor(
    readonly rules: readonly V7ItemLabelRule[] = V7ItemLabelMap.RULES,
    readonly fallbackLabel: V7ItemLabel = V7ItemLabelMap.FALLBACK_LABEL,
    readonly nouns: Readonly<Record<V7ItemLabel, string>> = V7ItemLabelMap.NOUNS,
    readonly factOrigins: readonly string[] = V7ItemLabelMap.FACT_ORIGINS,
    readonly contentMarkers: readonly V7ItemLabel[] = V7ItemLabelMap.CONTENT_MARKERS,
  ) {}

  labelOf(kind: string, ptype: string | null): V7ItemLabel {
    const rule = this.rules.find(candidate => (candidate.kind === null || candidate.kind === kind) && candidate.ptype === ptype);
    return rule?.label ?? this.fallbackLabel;
  }

  nounOf(label: V7ItemLabel): string {
    return this.nouns[label];
  }

  /** The text written in front of the item's own text ("DON'T: "), or '' when the noun already says it. */
  textMarkerOf(label: V7ItemLabel): string {
    return this.contentMarkers.includes(label) ? `${ label }: ` : '';
  }

  levelOf(origin: string): MultiDomainObservationLevel {
    return this.factOrigins.includes(origin) ? 'fact' : 'inference';
  }
}
