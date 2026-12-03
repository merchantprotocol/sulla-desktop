// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { Buffer } from 'node:buffer';

import type {
  StartupMemoryDigestData,
  StartupMemoryMapData,
  StartupMemoryRule,
  StartupMemorySnapshot,
  StartupMemorySubject,
  StartupMemorySummary,
} from './StartupMemoryLayers';

/** Canonical formatting makes the same source data produce exactly the same UTF-8 bytes. */
export class StartupMemoryFormatter {
  dailyMap(utcDay: string, data: StartupMemoryMapData): Omit<StartupMemorySnapshot, 'key'> {
    const subjects = this.uniqueRecords(
      data.subjects.map(subject => ({
        slug: this.requiredText(subject.slug),
        definition: this.requiredText(subject.definition),
        pointer: this.requiredText(subject.pointer),
      })),
      subject => subject.slug,
      subject => JSON.stringify([subject.definition, subject.pointer]),
    );
    const summaries = this.uniqueRecords(
      data.summaries.map(summary => ({
        id: this.requiredText(summary.id),
        label: this.requiredText(summary.label),
        summary: this.requiredText(summary.summary),
        pointer: this.requiredText(summary.pointer),
      })),
      summary => summary.id,
      summary => JSON.stringify([summary.label, summary.summary, summary.pointer]),
    );
    const rules = this.canonicalRules(data.rules);
    const pointers = this.canonicalPointers([
      ...subjects.map(subject => subject.pointer),
      ...summaries.map(summary => summary.pointer),
    ]);
    const pointerNumber = new Map<string, number>();
    pointers.forEach((pointer, index) => pointerNumber.set(pointer, index + 1));
    const lines = [`# Daily memory map — UTC ${ this.requiredText(utcDay) }`, '## Subjects'];

    for (const subject of subjects) lines.push(`- ${ subject.slug }: ${ subject.definition } [${ pointerNumber.get(subject.pointer) }]`);
    lines.push('## Summaries');
    for (const summary of summaries) lines.push(`- ${ summary.label }: ${ summary.summary } [${ pointerNumber.get(summary.pointer) }]`);
    if (rules.length) {
      lines.push('## Rules');
      for (const rule of rules) lines.push(`- [${ rule.id }@${ rule.revision }] ${ rule.text }`);
    }
    lines.push('## Read more');
    pointers.forEach((pointer, index) => lines.push(`[${ index + 1 }] ${ pointer }`));
    return { text: lines.join('\n'), rules };
  }

  hourlyDigest(utcHour: string, data: StartupMemoryDigestData): Omit<StartupMemorySnapshot, 'key'> {
    const updates = this.uniqueRecords(
      data.updates.map(update => ({
        id: this.requiredText(update.id),
        revision: this.requiredRevision(update.revision),
        summary: this.requiredText(update.summary),
        pointer: update.pointer ? this.requiredText(update.pointer) : '',
      })),
      update => update.id,
      update => JSON.stringify([update.revision, update.summary, update.pointer]),
      (left, right) => right.revision - left.revision,
    );
    const rules = this.canonicalRules(data.rules);
    const pointers = this.canonicalPointers(updates.map(update => update.pointer).filter(Boolean));
    const pointerNumber = new Map<string, number>();
    pointers.forEach((pointer, index) => pointerNumber.set(pointer, index + 1));
    const lines = [`# Hourly memory digest — UTC ${ this.requiredText(utcHour) }`, '## Updates'];

    for (const update of updates) {
      const pointer = update.pointer ? ` [${ pointerNumber.get(update.pointer) }]` : '';
      lines.push(`- [${ update.id }@${ update.revision }] ${ update.summary }${ pointer }`);
    }
    if (rules.length) {
      lines.push('## Rules');
      for (const rule of rules) lines.push(`- [${ rule.id }@${ rule.revision }] ${ rule.text }`);
    }
    if (pointers.length) {
      lines.push('## Read more');
      pointers.forEach((pointer, index) => lines.push(`[${ index + 1 }] ${ pointer }`));
    }
    return { text: lines.join('\n'), rules };
  }

  directiveRecall(
    cachedRules: readonly StartupMemoryRule[],
    recalledRules: readonly StartupMemoryRule[],
  ): { text: string; rules: StartupMemoryRule[] } {
    const cached = this.canonicalRules(cachedRules);
    const cachedById = new Map<string, StartupMemoryRule>();
    cached.forEach(rule => cachedById.set(rule.id, rule));
    const rules = this.canonicalRules(recalledRules)
      .filter(rule => rule.revision > (cachedById.get(rule.id)?.revision ?? -1));
    const lines = rules.map(rule => {
      const earlier = cachedById.get(rule.id);
      const update = earlier ? ` (newer than cached revision ${ earlier.revision })` : '';
      return `- [${ rule.id }@${ rule.revision }]${ update } ${ rule.text }`;
    });
    return { text: lines.join('\n'), rules };
  }

  canonicalRules(values: readonly StartupMemoryRule[]): StartupMemoryRule[] {
    if (!Array.isArray(values)) throw new TypeError('Invalid startup memory rules');
    const normalized = values.map(rule => ({
      id: this.requiredText(rule.id),
      revision: this.requiredRevision(rule.revision),
      text: this.requiredText(rule.text),
    }));
    const sorted = [...normalized].sort((left, right) => this.compare(left.id, right.id) || right.revision - left.revision || this.compare(left.text, right.text));
    const latest = new Map<string, StartupMemoryRule>();
    for (const rule of sorted) {
      const current = latest.get(rule.id);
      if (!current || rule.revision > current.revision) {
        latest.set(rule.id, rule);
      } else if (rule.revision === current.revision && rule.text !== current.text) {
        throw new TypeError('Conflicting startup memory rule revision');
      }
    }
    return [...latest.values()].sort((left, right) => this.compare(left.id, right.id));
  }

  utf8Bytes(text: string): number {
    return Buffer.byteLength(text, 'utf8');
  }

  private uniqueRecords<T>(
    values: readonly T[],
    keyOf: (value: T) => string,
    signatureOf: (value: T) => string,
    preferredOrder: (left: T, right: T) => number = () => 0,
  ): T[] {
    if (!Array.isArray(values)) throw new TypeError('Invalid startup memory records');
    const sorted = [...values].sort((left, right) => this.compare(keyOf(left), keyOf(right)) || preferredOrder(left, right) || this.compare(signatureOf(left), signatureOf(right)));
    const unique: T[] = [];
    let previousKey: string | null = null;
    let previousSignature: string | null = null;
    for (const value of sorted) {
      const key = keyOf(value);
      const signature = signatureOf(value);
      if (key !== previousKey) {
        unique.push(value);
        previousKey = key;
        previousSignature = signature;
      } else if (preferredOrder(unique[unique.length - 1], value) !== 0) {
        // For revisioned digest records the preferred (newest) version sorts first.
      } else if (signature !== previousSignature) {
        throw new TypeError('Conflicting startup memory record');
      }
    }
    return unique;
  }

  private canonicalPointers(values: readonly string[]): string[] {
    return [...new Set(values)].sort((left, right) => this.compare(left, right));
  }

  private requiredText(value: string): string {
    if (typeof value !== 'string') throw new TypeError('Invalid startup memory text');
    const normalized = value.trim().replace(/\r\n?/g, '\n');
    if (!normalized) throw new TypeError('Missing startup memory text');
    return normalized;
  }

  private requiredRevision(value: number): number {
    if (!Number.isSafeInteger(value) || value < 0) throw new TypeError('Invalid startup memory revision');
    return value;
  }

  private compare(left: string, right: string): number {
    return left < right ? -1 : left > right ? 1 : 0;
  }
}
