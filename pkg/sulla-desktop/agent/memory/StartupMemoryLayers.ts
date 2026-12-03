// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { Buffer } from 'node:buffer';

export type StartupMemorySnapshotLayer = 'daily-map' | 'hourly-digest';

/** Resolved only from a trusted runtime identity source, never from a user request. */
export interface StartupMemoryScope {
  ownerId: string;
  agentId: string;
}

export interface StartupMemorySnapshotKey extends StartupMemoryScope {
  layer: StartupMemorySnapshotLayer;
  /** UTC day for daily-map; UTC hour for hourly-digest. */
  period: string;
}

export interface StartupMemoryRule {
  id: string;
  revision: number;
  text: string;
}

export interface StartupMemorySnapshot {
  key: StartupMemorySnapshotKey;
  text: string;
  rules: readonly StartupMemoryRule[];
}

export interface StartupMemorySnapshotStore {
  read(key: StartupMemorySnapshotKey): Promise<StartupMemorySnapshot | null>;
  /** Returns the most recent successful snapshot, possibly from an earlier period. */
  readLastGood(scope: StartupMemoryScope, layer: StartupMemorySnapshotLayer): Promise<StartupMemorySnapshot | null>;
  write(snapshot: StartupMemorySnapshot): Promise<void>;
}

export interface StartupMemorySubject {
  slug: string;
  definition: string;
  pointer: string;
}

export interface StartupMemorySummary {
  id: string;
  label: string;
  summary: string;
  pointer: string;
}

export interface StartupMemoryMapData {
  subjects: readonly StartupMemorySubject[];
  summaries: readonly StartupMemorySummary[];
  rules: readonly StartupMemoryRule[];
}

export interface StartupMemoryDigestEntry {
  id: string;
  revision: number;
  summary: string;
  pointer?: string;
}

export interface StartupMemoryDigestData {
  updates: readonly StartupMemoryDigestEntry[];
  rules: readonly StartupMemoryRule[];
}

/** Provider-neutral boundary; adapters can be added later without changing the layers. */
export interface StartupMemorySource {
  generateDailyMap(scope: StartupMemoryScope, utcDay: string): Promise<StartupMemoryMapData>;
  generateHourlyDigest(scope: StartupMemoryScope, utcHour: string): Promise<StartupMemoryDigestData>;
  recallForDirective(scope: StartupMemoryScope, request: string): Promise<readonly StartupMemoryRule[]>;
}

export interface TrustedStartupMemoryScopeProvider {
  resolve(): Promise<StartupMemoryScope | null>;
}

export type StartupMemoryLogOutcome =
  | 'scope_unavailable'
  | 'clock_unavailable'
  | 'snapshot_hit'
  | 'snapshot_generated'
  | 'snapshot_generation_failed'
  | 'snapshot_too_large'
  | 'snapshot_read_failed'
  | 'snapshot_write_failed'
  | 'snapshot_rejected'
  | 'last_good_used'
  | 'last_good_unavailable'
  | 'directive_recall_failed'
  | 'directive_recall_rejected'
  | 'directive_recall_too_large';

export interface StartupMemoryLogEvent {
  layer: StartupMemorySnapshotLayer | 'directive-recall' | 'turn';
  outcome: StartupMemoryLogOutcome;
}

export interface StartupMemoryLogger {
  /** Events intentionally have no content, scope, request, or error-message fields. */
  write(event: StartupMemoryLogEvent): void;
}

/** Safe, best-effort logging: only fixed event labels are emitted. */
export class StartupMemoryRunLog implements StartupMemoryLogger {
  constructor(private readonly sink: (line: string) => void = line => console.warn(line)) {}

  write(event: StartupMemoryLogEvent): void {
    try {
      this.sink(`[StartupMemory] ${ JSON.stringify({ layer: event.layer, outcome: event.outcome }) }`);
    } catch { /* logging never breaks startup memory */ }
  }
}

export interface StartupMemoryFormatterOptions {
  maxSnapshotBytes?: number;
  maxRecallBytes?: number;
}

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

export interface StartupMemoryTurnBuilderOptions extends StartupMemoryFormatterOptions {
  /** Applies to each persisted daily map / hourly digest independently. */
  maxSnapshotBytes?: number;
  /** Caps directive recall too, so a provider response cannot balloon the request. */
  maxRecallBytes?: number;
}

export interface StartupMemoryTurnBuilderDependencies {
  scopeProvider: TrustedStartupMemoryScopeProvider;
  source: StartupMemorySource;
  store: StartupMemorySnapshotStore;
  logger: StartupMemoryLogger;
  clock: () => Date;
  options?: StartupMemoryTurnBuilderOptions;
}

export interface DailyMemoryMapLayer {
  kind: 'daily-map';
  period: string;
  text: string;
  rules: readonly StartupMemoryRule[];
}

export interface HourlyMemoryDigestLayer {
  kind: 'hourly-digest';
  period: string;
  text: string;
  rules: readonly StartupMemoryRule[];
}

export interface DirectiveMemoryRecallLayer {
  kind: 'directive-recall';
  request: string;
  text: string;
  rules: readonly StartupMemoryRule[];
}

export interface StartupMemoryTurnContext {
  /** One immutable timestamp sampled once at the start of the turn. */
  clockSnapshot: string;
  /** Stable provider-facing order: daily map, hourly digest, then directive recall. */
  layers: readonly [DailyMemoryMapLayer, HourlyMemoryDigestLayer, DirectiveMemoryRecallLayer];
}

/**
 * Inert DI foundation for Stage 2. This class is deliberately not registered in
 * production orchestration; a later integration must opt into it explicitly.
 */
export class StartupMemoryTurnBuilder {
  private readonly formatter = new StartupMemoryFormatter();
  private readonly snapshots: StartupMemorySnapshotService;
  private readonly maxRecallBytes: number;

  constructor(private readonly dependencies: StartupMemoryTurnBuilderDependencies) {
    const options = dependencies.options || {};
    this.snapshots = new StartupMemorySnapshotService(
      dependencies.store,
      dependencies.logger,
      this.formatter,
      options.maxSnapshotBytes ?? 32_768,
    );
    this.maxRecallBytes = options.maxRecallBytes ?? 16_384;
    if (!Number.isSafeInteger(this.maxRecallBytes) || this.maxRecallBytes < 1) throw new RangeError('maxRecallBytes must be a positive integer');
  }

  async buildTurn(request: string): Promise<StartupMemoryTurnContext> {
    let instant: Date;
    try {
      const sampled = this.dependencies.clock();
      instant = new Date(sampled.getTime());
      if (Number.isNaN(instant.getTime())) throw new TypeError('Invalid clock snapshot');
    } catch {
      this.writeLog({ layer: 'turn', outcome: 'clock_unavailable' });
      return this.emptyContext(request, '');
    }

    const clockSnapshot = instant.toISOString();
    const utcDay = clockSnapshot.slice(0, 10);
    const utcHour = clockSnapshot.slice(0, 13);
    let scope: StartupMemoryScope | null;
    try {
      const resolved = await this.dependencies.scopeProvider.resolve();
      if (!resolved || typeof resolved.ownerId !== 'string' || typeof resolved.agentId !== 'string' || !resolved.ownerId.trim() || !resolved.agentId.trim()) {
        this.writeLog({ layer: 'turn', outcome: 'scope_unavailable' });
        return this.emptyContext(request, clockSnapshot, utcDay, utcHour);
      }
      scope = { ownerId: resolved.ownerId.trim(), agentId: resolved.agentId.trim() };
    } catch {
      this.writeLog({ layer: 'turn', outcome: 'scope_unavailable' });
      return this.emptyContext(request, clockSnapshot, utcDay, utcHour);
    }

    const dailySnapshot = await this.snapshots.getOrCreate(
      { ...scope, layer: 'daily-map', period: utcDay },
      async () => this.formatter.dailyMap(utcDay, await this.dependencies.source.generateDailyMap(scope, utcDay)),
    );
    const digestSnapshot = await this.snapshots.getOrCreate(
      { ...scope, layer: 'hourly-digest', period: utcHour },
      async () => this.formatter.hourlyDigest(utcHour, await this.dependencies.source.generateHourlyDigest(scope, utcHour)),
    );

    let recall = { text: '', rules: [] as StartupMemoryRule[] };
    try {
      const recalledRules = await this.dependencies.source.recallForDirective(scope, request);
      recall = this.formatter.directiveRecall([...dailySnapshot.rules, ...digestSnapshot.rules], recalledRules);
      if (this.formatter.utf8Bytes(recall.text) + this.formatter.utf8Bytes(JSON.stringify(recall.rules)) > this.maxRecallBytes) {
        this.writeLog({ layer: 'directive-recall', outcome: 'directive_recall_too_large' });
        recall = { text: '', rules: [] };
      }
    } catch {
      this.writeLog({ layer: 'directive-recall', outcome: 'directive_recall_failed' });
      recall = { text: '', rules: [] };
    }

    return {
      clockSnapshot,
      layers: [
        { kind: 'daily-map', period: dailySnapshot.key.period, text: dailySnapshot.text, rules: dailySnapshot.rules },
        { kind: 'hourly-digest', period: digestSnapshot.key.period, text: digestSnapshot.text, rules: digestSnapshot.rules },
        { kind: 'directive-recall', request, text: recall.text, rules: recall.rules },
      ],
    };
  }

  private emptyContext(request: string, clockSnapshot: string, utcDay = '', utcHour = ''): StartupMemoryTurnContext {
    return {
      clockSnapshot,
      layers: [
        { kind: 'daily-map', period: utcDay, text: '', rules: [] },
        { kind: 'hourly-digest', period: utcHour, text: '', rules: [] },
        { kind: 'directive-recall', request, text: '', rules: [] },
      ],
    };
  }

  private writeLog(event: StartupMemoryLogEvent): void {
    try { this.dependencies.logger.write(event) } catch { /* startup must not depend on telemetry */ }
  }
}

/** Scoped persistent snapshots plus an instance-local single-flight map. */
export class StartupMemorySnapshotService {
  private readonly inFlight = new Map<string, Promise<StartupMemorySnapshot>>();

  constructor(
    private readonly store: StartupMemorySnapshotStore,
    private readonly logger: StartupMemoryLogger,
    private readonly formatter: StartupMemoryFormatter,
    private readonly maxBytes: number,
  ) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new RangeError('maxSnapshotBytes must be a positive integer');
  }

  async getOrCreate(key: StartupMemorySnapshotKey, generate: () => Promise<Omit<StartupMemorySnapshot, 'key'>>): Promise<StartupMemorySnapshot> {
    if (!key.ownerId.trim() || !key.agentId.trim() || !key.period.trim()) {
      this.writeLog({ layer: key.layer, outcome: 'snapshot_rejected' });
      return this.empty(key);
    }
    const cacheKey = this.keyId(key);
    const pending = this.inFlight.get(cacheKey);
    if (pending) return this.copy(await pending);

    const request = this.loadOrGenerate(key, generate);
    this.inFlight.set(cacheKey, request);
    try {
      return this.copy(await request);
    } finally {
      if (this.inFlight.get(cacheKey) === request) this.inFlight.delete(cacheKey);
    }
  }

  private async loadOrGenerate(key: StartupMemorySnapshotKey, generate: () => Promise<Omit<StartupMemorySnapshot, 'key'>>): Promise<StartupMemorySnapshot> {
    try {
      const stored = await this.store.read(key);
      if (stored) {
        if (this.isValid(stored, key)) {
          this.writeLog({ layer: key.layer, outcome: 'snapshot_hit' });
          return this.copy(stored);
        }
        this.writeLog({ layer: key.layer, outcome: 'snapshot_rejected' });
      }
    } catch {
      this.writeLog({ layer: key.layer, outcome: 'snapshot_read_failed' });
    }

    let candidate: StartupMemorySnapshot;
    try {
      const generated = await generate();
      if (typeof generated.text !== 'string' || !Array.isArray(generated.rules)) throw new TypeError('Invalid generated snapshot');
      const rules = this.formatter.canonicalRules(generated.rules);
      if (this.formatter.utf8Bytes(generated.text) + this.formatter.utf8Bytes(JSON.stringify(rules)) > this.maxBytes) {
        this.writeLog({ layer: key.layer, outcome: 'snapshot_too_large' });
        return await this.lastGoodOrEmpty(key);
      }
      candidate = { key: { ...key }, text: generated.text, rules };
    } catch {
      this.writeLog({ layer: key.layer, outcome: 'snapshot_generation_failed' });
      return await this.lastGoodOrEmpty(key);
    }

    try {
      await this.store.write(this.copy(candidate));
      this.writeLog({ layer: key.layer, outcome: 'snapshot_generated' });
      return candidate;
    } catch {
      this.writeLog({ layer: key.layer, outcome: 'snapshot_write_failed' });
      const lastGood = await this.lastGoodOrEmpty(key);
      return lastGood.text ? lastGood : candidate;
    }
  }

  private async lastGoodOrEmpty(key: StartupMemorySnapshotKey): Promise<StartupMemorySnapshot> {
    try {
      const snapshot = await this.store.readLastGood({ ownerId: key.ownerId, agentId: key.agentId }, key.layer);
      if (snapshot && this.isValidLastGood(snapshot, key)) {
        this.writeLog({ layer: key.layer, outcome: 'last_good_used' });
        return this.copy(snapshot);
      }
    } catch {
      this.writeLog({ layer: key.layer, outcome: 'snapshot_read_failed' });
    }
    this.writeLog({ layer: key.layer, outcome: 'last_good_unavailable' });
    return this.empty(key);
  }

  private isValid(snapshot: StartupMemorySnapshot, expected: StartupMemorySnapshotKey): boolean {
    return this.sameKey(snapshot.key, expected) && this.hasBoundedContent(snapshot);
  }

  private isValidLastGood(snapshot: StartupMemorySnapshot, expected: StartupMemorySnapshotKey): boolean {
    return snapshot.key.layer === expected.layer
      && snapshot.key.ownerId === expected.ownerId
      && snapshot.key.agentId === expected.agentId
      && Boolean(snapshot.key.period.trim())
      && this.hasBoundedContent(snapshot);
  }

  private hasBoundedContent(snapshot: StartupMemorySnapshot): boolean {
    if (typeof snapshot.text !== 'string' || !Array.isArray(snapshot.rules)) return false;
    const canonical = this.formatter.canonicalRules(snapshot.rules);
    return this.formatter.utf8Bytes(snapshot.text) + this.formatter.utf8Bytes(JSON.stringify(canonical)) <= this.maxBytes
      && canonical.length === snapshot.rules.length && canonical.every((rule, index) => {
      const stored = snapshot.rules[index];
      return rule.id === stored.id && rule.revision === stored.revision && rule.text === stored.text;
    });
  }

  private sameKey(left: StartupMemorySnapshotKey, right: StartupMemorySnapshotKey): boolean {
    return left.layer === right.layer
      && left.ownerId === right.ownerId
      && left.agentId === right.agentId
      && left.period === right.period;
  }

  private keyId(key: StartupMemorySnapshotKey): string {
    return JSON.stringify([key.layer, key.ownerId, key.agentId, key.period]);
  }

  private empty(key: StartupMemorySnapshotKey): StartupMemorySnapshot {
    return { key: { ...key }, text: '', rules: [] };
  }

  private copy(snapshot: StartupMemorySnapshot): StartupMemorySnapshot {
    return {
      key: { ...snapshot.key },
      text: snapshot.text,
      rules: snapshot.rules.map(rule => ({ ...rule })),
    };
  }

  private writeLog(event: StartupMemoryLogEvent): void {
    try { this.logger.write(event) } catch { /* logging never changes fail-open behavior */ }
  }
}
