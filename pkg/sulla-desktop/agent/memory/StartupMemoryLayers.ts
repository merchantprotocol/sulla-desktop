// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { StartupMemoryFormatter } from './StartupMemoryFormatter';
import { StartupMemorySnapshotService } from './StartupMemorySnapshotService';

export { StartupMemoryFormatter, StartupMemorySnapshotService };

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
  /**
   * Atomically insert when this key is absent and return that persisted winner
   * to every concurrent caller for the key. In the same transaction, advance
   * the scoped last-good pointer only when the canonical UTC period is newer
   * than its current value; fixed-width ISO UTC periods are lexically sortable.
   */
  insertOrReadCanonicalWinner(snapshot: StartupMemorySnapshot): Promise<StartupMemorySnapshot>;
  /**
   * Atomically replace the previously observed invalid row only if its exact-key
   * contents are unchanged. On a concurrent write, return the current winner
   * untouched; return null if the row disappeared. The replacement must have
   * the same key and advance the scoped last-good pointer only monotonically.
   */
  replaceObservedInvalid(
    observedInvalid: StartupMemorySnapshot,
    replacement: StartupMemorySnapshot,
  ): Promise<StartupMemorySnapshot | null>;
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

export interface StartupMemoryTurnBuilderOptions {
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
