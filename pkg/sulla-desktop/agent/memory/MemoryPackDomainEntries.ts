// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { SeededDomainEntry } from '../database/repositories/SeededDomainObservationRepository';
import { MemoryPackDomainMap } from './MemoryPackDomainMap';
import { MemoryPackItemLabelMap } from './MemoryPackItemLabelMap';
import type { MultiDomainObservationDomain } from './MultiDomainObservationContracts';

/** A parsed Facts/Rules bullet of a memory-pack subject. `id` is the historical v7 item id (stable identity). */
export interface MemoryPackItem {
  readonly id:      string;
  readonly subject: string;
  readonly kind:    'policy' | 'conclusion';
  readonly ptype:   string | null;
  readonly text:    string;
  readonly why:     string | null;
}

export interface MemoryPackDocument { front: Record<string, any>; body: string; file: string }

export interface MemoryPackSubject extends MemoryPackDocument {
  readonly slug:     string;
  readonly overview: string;
  readonly items:    readonly MemoryPackItem[];
}

export interface ParsedMemoryPack {
  readonly version:  number;
  readonly subjects: readonly MemoryPackSubject[];
  readonly skills:   readonly MemoryPackDocument[];
  readonly hash:     string;
}

/** Where the entries come from: the key namespace and a human description used in basis/evidence. */
export interface MemoryPackOrigin {
  /** 'seed:' or 'pack:<slug>:' (the item ids already carry it). */
  readonly namespace: string;
  /** e.g. 'core memory seed v14' or 'memory pack acme v3'. */
  readonly label:     string;
}

/**
 * Chooses the memory domain of a pack subject: the explicit subject-to-domain map (MemoryPackDomainMap) first,
 * then the nearest mapped parent, then the subject kind (tool/system -> environment, person -> human,
 * client/business -> business, anything else -> projects).
 */
export class MemoryPackSubjectDomainResolver {
  static readonly KIND_DOMAINS: Readonly<Record<string, MultiDomainObservationDomain>> = Object.freeze({
    tool:     'environment',
    system:   'environment',
    person:   'human',
    client:   'business',
    business: 'business',
  });

  constructor(
    private readonly map: MemoryPackDomainMap = new MemoryPackDomainMap(),
    private readonly kindDomains: Readonly<Record<string, MultiDomainObservationDomain>> = MemoryPackSubjectDomainResolver.KIND_DOMAINS,
    private readonly fallback: MultiDomainObservationDomain = 'projects',
  ) {}

  domainOf(slug: string, subjects: ReadonlyMap<string, MemoryPackSubject>): MultiDomainObservationDomain {
    const seen = new Set<string>();
    let current: string | undefined = slug;
    while (current && current !== 'global' && !seen.has(current)) {
      seen.add(current);
      const mapped = this.map.domainOf(current);
      if (mapped) return mapped;
      current = subjects.get(current)?.front.parent ? String(subjects.get(current)?.front.parent) : undefined;
    }

    return this.kindDomains[String(subjects.get(slug)?.front.kind ?? '')] ?? this.fallback;
  }
}

/**
 * Turns a parsed memory pack (or the core seed) into eight-domain entries:
 *  - each Facts/Rules bullet -> one sentence in its subject's domain, "<Subject name> (<noun>): <LABEL>: <text> Why: <why>";
 *  - each subject Overview -> "<Subject name> (overview): <overview>" in the same domain;
 *  - each skill -> one 'skills' sentence: slug, label, trigger, scope and the procedure body.
 * Labels, nouns and the fact level come from MemoryPackItemLabelMap (authored text is recorded as a fact via the 'seeded' origin).
 * Bullets also carry the bare rendering as `legacyContent`, so a previously migrated copy of an unchanged item is adopted as-is.
 */
export class MemoryPackDomainEntryBuilder {
  /** Recall skips sentences over 8,000 characters (MultiDomainObservationRecallSource); stay under it. */
  static readonly MAX_CONTENT = 7_900;
  static readonly SEEDED_ORIGIN = 'seeded';

  constructor(
    private readonly domains: MemoryPackSubjectDomainResolver = new MemoryPackSubjectDomainResolver(),
    private readonly labels: MemoryPackItemLabelMap = new MemoryPackItemLabelMap(),
  ) {}

  build(pack: ParsedMemoryPack, origin: MemoryPackOrigin): SeededDomainEntry[] {
    const subjects = new Map(pack.subjects.map(subject => [subject.slug, subject]));
    const level = this.labels.levelOf(MemoryPackDomainEntryBuilder.SEEDED_ORIGIN);
    const entries: SeededDomainEntry[] = [];
    for (const subject of pack.subjects) {
      const domain = this.domains.domainOf(subject.slug, subjects);
      const title = String(subject.front.name || '').trim() || subject.slug;
      if (subject.overview) {
        entries.push({
          key:      `${ origin.namespace }overview/${ subject.slug }`,
          domain,
          content:  this.cap(`${ title } (overview): ${ subject.overview }`),
          level,
          basis:    `${ origin.label }: subject overview`,
          evidence: `Overview of subject ${ subject.slug } in the ${ origin.label } (${ subject.file }).`,
        });
      }
      for (const item of subject.items) {
        const label = this.labels.labelOf(item.kind, item.ptype);
        const noun = this.labels.nounOf(label);
        const marker = label === MemoryPackItemLabelMap.FALLBACK_LABEL ? '' : `${ label }: `;
        entries.push({
          key:           item.id,
          domain,
          content:       this.cap(`${ title } (${ noun }): ${ marker }${ item.text }${ item.why ? ` Why: ${ item.why }` : '' }`),
          legacyContent: `${ title } (${ noun }): ${ item.text }`,
          level,
          basis:         `${ origin.label }: ${ item.kind }/${ item.ptype ?? 'none' }`,
          evidence:      `Authored ${ noun } for subject ${ subject.slug } in the ${ origin.label } (${ subject.file }).`,
        });
      }
    }
    for (const skill of pack.skills) {
      const front = skill.front;
      const slug = String(front.slug).trim();
      const lines = [`Skill ${ slug }: ${ String(front.label) }`, `When: ${ String(front.trigger_when) }`];
      if (this.list(front.trigger_actions)) lines.push(`Actions: ${ this.list(front.trigger_actions) }`);
      if (this.list(front.trigger_phrases)) lines.push(`Phrases: ${ this.list(front.trigger_phrases) }`);
      lines.push(`Scope: ${ this.list(front.scope) || 'global' }`, '', skill.body);
      entries.push({
        key:      `${ origin.namespace }skills/${ slug }`,
        domain:   'skills',
        content:  this.cap(lines.join('\n')),
        level,
        basis:    `${ origin.label }: skill`,
        evidence: `Skill ${ slug } in the ${ origin.label } (${ skill.file }).`,
      });
    }

    return entries;
  }

  private list(value: unknown): string {
    return Array.isArray(value) ? value.map(String).join(', ') : '';
  }

  private cap(content: string): string {
    const max = MemoryPackDomainEntryBuilder.MAX_CONTENT;
    const marker = '\n… (truncated)';

    return content.length <= max ? content : `${ content.slice(0, max - marker.length) }${ marker }`;
  }
}
