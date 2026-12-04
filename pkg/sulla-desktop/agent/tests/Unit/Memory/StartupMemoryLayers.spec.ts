// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import {
  StartupMemoryFormatter,
  StartupMemoryTurnBuilder,
  type StartupMemoryDigestData,
  type StartupMemoryLogEvent,
  type StartupMemoryMapData,
  type StartupMemoryRule,
  type StartupMemoryScope,
  type StartupMemorySnapshot,
  type StartupMemorySnapshotKey,
  type StartupMemorySnapshotLayer,
  type StartupMemorySnapshotStore,
  type StartupMemorySource,
} from '../../../memory/StartupMemoryLayers';

const scope: StartupMemoryScope = { ownerId: 'owner-a', agentId: 'agent-a' };
const fixedClock = () => new Date('2026-12-03T15:42:15.123Z');

const mapData = (owner = 'owner-a'): StartupMemoryMapData => ({
  subjects: [{ slug: 'runtime', definition: `Runtime for ${ owner }`, pointer: 'Memory/runtime.md' }],
  summaries: [],
  rules: [],
});

const digestData = (): StartupMemoryDigestData => ({ updates: [], rules: [] });

const snapshot = (key: StartupMemorySnapshotKey, text: string, rules: readonly StartupMemoryRule[] = []): StartupMemorySnapshot => ({
  key: { ...key },
  text,
  rules: rules.map(rule => ({ ...rule })),
});

class InMemoryStartupSnapshotStore implements StartupMemorySnapshotStore {
  private readonly snapshots = new Map<string, StartupMemorySnapshot>();
  private readonly latest = new Map<string, StartupMemorySnapshot>();

  async read(key: StartupMemorySnapshotKey): Promise<StartupMemorySnapshot | null> {
    return this.clone(this.snapshots.get(this.key(key)) || null);
  }

  async readLastGood(scopeKey: StartupMemoryScope, layer: StartupMemorySnapshotLayer): Promise<StartupMemorySnapshot | null> {
    return this.clone(this.latest.get(JSON.stringify([layer, scopeKey.ownerId, scopeKey.agentId])) || null);
  }

  async insertOrReadCanonicalWinner(value: StartupMemorySnapshot): Promise<StartupMemorySnapshot> {
    const key = this.key(value.key);
    const winner = this.snapshots.get(key);
    if (winner) return this.clone(winner)!;

    const copy = this.clone(value)!;
    this.snapshots.set(key, copy);
    const latestKey = JSON.stringify([copy.key.layer, copy.key.ownerId, copy.key.agentId]);
    const latest = this.latest.get(latestKey);
    if (!latest || copy.key.period > latest.key.period) this.latest.set(latestKey, copy);
    return this.clone(copy)!;
  }

  async replaceObservedInvalid(
    observedInvalid: StartupMemorySnapshot,
    replacement: StartupMemorySnapshot,
  ): Promise<StartupMemorySnapshot | null> {
    const key = this.key(observedInvalid.key);
    if (key !== this.key(replacement.key)) throw new TypeError('Snapshot repair must keep the observed key');
    const incumbent = this.snapshots.get(key);
    if (!incumbent) return null;
    if (!this.sameSnapshot(incumbent, observedInvalid)) return this.clone(incumbent);

    const repaired = this.clone(replacement)!;
    this.snapshots.set(key, repaired);
    const latestKey = JSON.stringify([repaired.key.layer, repaired.key.ownerId, repaired.key.agentId]);
    const latest = this.latest.get(latestKey);
    if (!latest || repaired.key.period > latest.key.period
      || (repaired.key.period === latest.key.period && this.key(latest.key) === key)) {
      this.latest.set(latestKey, repaired);
    }
    return this.clone(repaired);
  }

  seed(value: StartupMemorySnapshot): void {
    const copy = this.clone(value)!;
    this.snapshots.set(this.key(copy.key), copy);
    this.latest.set(JSON.stringify([copy.key.layer, copy.key.ownerId, copy.key.agentId]), copy);
  }

  private key(key: StartupMemorySnapshotKey): string {
    return JSON.stringify([key.layer, key.ownerId, key.agentId, key.period]);
  }

  private sameSnapshot(left: StartupMemorySnapshot, right: StartupMemorySnapshot): boolean {
    return this.key(left.key) === this.key(right.key)
      && left.text === right.text
      && left.rules.length === right.rules.length
      && left.rules.every((rule, index) => {
        const expected = right.rules[index];
        return rule.id === expected.id && rule.revision === expected.revision && rule.text === expected.text;
      });
  }

  private clone(value: StartupMemorySnapshot | null): StartupMemorySnapshot | null {
    return value ? { ...value, key: { ...value.key }, rules: value.rules.map(rule => ({ ...rule })) } : null;
  }
}

class StubStartupMemorySource implements StartupMemorySource {
  daily = async (_scope: StartupMemoryScope, _day: string): Promise<StartupMemoryMapData> => mapData();
  digest = async (_scope: StartupMemoryScope, _hour: string): Promise<StartupMemoryDigestData> => digestData();
  recall = async (_scope: StartupMemoryScope, _request: string): Promise<readonly StartupMemoryRule[]> => [];

  generateDailyMap = vi.fn((trustedScope: StartupMemoryScope, day: string) => this.daily(trustedScope, day));
  generateHourlyDigest = vi.fn((trustedScope: StartupMemoryScope, hour: string) => this.digest(trustedScope, hour));
  recallForDirective = vi.fn((trustedScope: StartupMemoryScope, request: string) => this.recall(trustedScope, request));
}

class CapturingStartupMemoryLog {
  readonly events: StartupMemoryLogEvent[] = [];

  write(event: StartupMemoryLogEvent): void {
    this.events.push({ ...event });
  }
}

const createBuilder = (options: {
  source?: StubStartupMemorySource;
  store?: StartupMemorySnapshotStore;
  logger?: CapturingStartupMemoryLog;
  trustedScope?: StartupMemoryScope | null;
  clock?: () => Date;
  maxSnapshotBytes?: number;
  maxRecallBytes?: number;
} = {}) => {
  const source = options.source || new StubStartupMemorySource();
  const logger = options.logger || new CapturingStartupMemoryLog();
  const store = options.store || new InMemoryStartupSnapshotStore();
  const trustedScope = options.trustedScope === undefined ? scope : options.trustedScope;
  return {
    source,
    logger,
    store,
    builder: new StartupMemoryTurnBuilder({
      scopeProvider: { resolve: vi.fn(async () => trustedScope) },
      source,
      store,
      logger,
      clock: options.clock || fixedClock,
      options: { maxSnapshotBytes: options.maxSnapshotBytes, maxRecallBytes: options.maxRecallBytes },
    }),
  };
};

describe('Stage 2 startup memory layers', () => {
  it('formats deterministic UTF-8 daily maps and lists duplicate pointers once', () => {
    // risk: nondeterministic source ordering invalidates an otherwise reusable provider cache prefix
    const formatter = new StartupMemoryFormatter();
    const subjects = [
      { slug: 'zeta', definition: 'Zeta subject', pointer: 'Memory/shared.md' },
      { slug: 'alpha', definition: 'Alpha subject', pointer: 'Memory/shared.md' },
    ];
    const summaries = [
      { id: 'b', label: 'Environment', summary: 'Stable runtime summary', pointer: 'Memory/env.md' },
      { id: 'a', label: 'Shared details', summary: 'Additional shared summary', pointer: 'Memory/shared.md' },
    ];

    const first = formatter.dailyMap('2026-12-03', { subjects, summaries, rules: [] });
    const reordered = formatter.dailyMap('2026-12-03', {
      subjects: [...subjects].reverse(),
      summaries: [...summaries].reverse(),
      rules: [],
    });

    expect(first.text).toBe(reordered.text);
    expect((first.text.match(/Memory\/shared\.md/g) || []).length).toBe(1);
    expect(first.text.indexOf('alpha')).toBeLessThan(first.text.indexOf('zeta'));
  });

  it('single-flights same-key snapshots while keeping request recall typed and isolated per turn', async () => {
    // risk: concurrent same-agent starts regenerate cacheable blocks or reuse another turn's directive recall
    const source = new StubStartupMemorySource();
    source.daily = async () => {
      await Promise.resolve();
      return mapData();
    };
    source.digest = async () => {
      await Promise.resolve();
      return digestData();
    };
    source.recall = async (_scope, request) => [{ id: request, revision: 1, text: `Only for ${ request }` }];
    const { builder } = createBuilder({ source });

    const [first, second] = await Promise.all([builder.buildTurn('request one'), builder.buildTurn('request two')]);

    expect(source.generateDailyMap).toHaveBeenCalledTimes(1);
    expect(source.generateHourlyDigest).toHaveBeenCalledTimes(1);
    expect(source.recallForDirective).toHaveBeenNthCalledWith(1, scope, 'request one');
    expect(source.recallForDirective).toHaveBeenNthCalledWith(2, scope, 'request two');
    expect(first.layers.map(layer => layer.kind)).toEqual(['daily-map', 'hourly-digest', 'directive-recall']);
    expect(first.layers[0].text).toBe(second.layers[0].text);
    expect(first.layers[1].text).toBe(second.layers[1].text);
    expect(first.layers[2]).toMatchObject({ kind: 'directive-recall', request: 'request one' });
    expect(first.layers[2].text).toContain('Only for request one');
    expect(first.layers[2].text).not.toContain('request two');
    expect(second.layers[2].text).toContain('Only for request two');
    expect(second.layers[2].text).not.toContain('request one');
  });

  it('uses one injected UTC clock snapshot even when generation crosses midnight and the hour', async () => {
    // risk: reading time per layer can combine two dates/hours into a context that never existed
    let changingClock = new Date('2026-12-31T23:59:59.900Z');
    const clock = vi.fn(() => {
      const sampled = changingClock;
      changingClock = new Date('2027-01-01T00:00:00.100Z');
      return sampled;
    });
    const source = new StubStartupMemorySource();
    source.daily = async () => {
      changingClock = new Date('2027-01-01T00:10:00.000Z');
      return mapData();
    };
    source.digest = async () => digestData();
    const { builder } = createBuilder({ source, clock });

    const context = await builder.buildTurn('rollover request');

    expect(clock).toHaveBeenCalledTimes(1);
    expect(context.clockSnapshot).toBe('2026-12-31T23:59:59.900Z');
    expect(context.layers[0].period).toBe('2026-12-31');
    expect(context.layers[1].period).toBe('2026-12-31T23');
  });

  it('fails open to a same-owner last-good map and never logs memory or error content', async () => {
    // risk: a memory outage blocks startup or leaks private memory through error telemetry
    const store = new InMemoryStartupSnapshotStore();
    store.seed(snapshot({ ...scope, layer: 'daily-map', period: '2026-12-02' }, 'last-good-map-private-sentinel'));
    const source = new StubStartupMemorySource();
    source.daily = async () => { throw new Error('private-error-content-sentinel'); };
    const logger = new CapturingStartupMemoryLog();
    const { builder } = createBuilder({ source, store, logger });

    const context = await builder.buildTurn('startup request');

    expect(context.layers[0].text).toBe('last-good-map-private-sentinel');
    expect(logger.events).toContainEqual({ layer: 'daily-map', outcome: 'last_good_used' });
    expect(JSON.stringify(logger.events)).not.toContain('private-error-content-sentinel');
    expect(JSON.stringify(logger.events)).not.toContain('last-good-map-private-sentinel');
  });

  it('rejects oversized UTF-8 map generation and falls back to the bounded last-good snapshot', async () => {
    // risk: unbounded generated memory can blow provider request limits and fail every session
    const store = new InMemoryStartupSnapshotStore();
    store.seed(snapshot({ ...scope, layer: 'daily-map', period: '2026-12-02' }, 'bounded-last-good-map'));
    const source = new StubStartupMemorySource();
    source.daily = async () => ({
      subjects: [{ slug: 'huge', definition: '🌐'.repeat(100), pointer: 'Memory/huge.md' }],
      summaries: [],
      rules: [],
    });
    const logger = new CapturingStartupMemoryLog();
    const { builder } = createBuilder({ source, store, logger, maxSnapshotBytes: 96 });

    const context = await builder.buildTurn('bounded request');

    expect(context.layers[0].text).toBe('bounded-last-good-map');
    expect(logger.events).toContainEqual({ layer: 'daily-map', outcome: 'snapshot_too_large' });
    expect(JSON.stringify(logger.events)).not.toContain('🌐');
  });

  it('omits cached revisions but retains a newer revision returned by directive recall', async () => {
    // risk: a repeated stale rule wastes tokens or a new correction is lost behind an older cached version
    const source = new StubStartupMemorySource();
    source.daily = async () => ({
      subjects: [],
      summaries: [],
      rules: [{ id: 'policy', revision: 1, text: 'old cached rule' }],
    });
    source.digest = async () => ({
      updates: [],
      rules: [{ id: 'policy', revision: 2, text: 'newer cached rule' }],
    });
    source.recall = async () => [
      { id: 'policy', revision: 1, text: 'stale recalled rule' },
      { id: 'policy', revision: 2, text: 'newer cached rule' },
      { id: 'policy', revision: 3, text: 'latest directive rule' },
      { id: 'policy', revision: 3, text: 'latest directive rule' },
      { id: 'other-policy', revision: 1, text: 'other directive rule' },
    ];
    const { builder } = createBuilder({ source });

    const context = await builder.buildTurn('new policy request');
    const recall = context.layers[2];

    expect(recall.rules).toEqual([
      { id: 'other-policy', revision: 1, text: 'other directive rule' },
      { id: 'policy', revision: 3, text: 'latest directive rule' },
    ]);
    expect(recall.text).toContain('newer than cached revision 2');
    expect(recall.text).toContain('latest directive rule');
    expect(recall.text).not.toContain('stale recalled rule');
    expect(recall.text).not.toContain('newer cached rule');
  });

  it('partitions snapshots by trusted owner/agent and by injected store instance', async () => {
    // risk: process-global cache state can reveal another owner's map or another store's contents
    const sharedStore = new InMemoryStartupSnapshotStore();
    const firstSource = new StubStartupMemorySource();
    firstSource.daily = async trustedScope => mapData(`${ trustedScope.ownerId }/${ trustedScope.agentId }`);
    const first = createBuilder({ source: firstSource, store: sharedStore, trustedScope: scope });
    const firstContext = await first.builder.buildTurn('first request');

    const otherScope = { ownerId: 'owner-b', agentId: 'agent-b' };
    const secondSource = new StubStartupMemorySource();
    secondSource.daily = async trustedScope => mapData(`${ trustedScope.ownerId }/${ trustedScope.agentId }`);
    const second = createBuilder({ source: secondSource, store: sharedStore, trustedScope: otherScope });
    const secondContext = await second.builder.buildTurn('second request');

    const separateStoreSource = new StubStartupMemorySource();
    separateStoreSource.daily = async () => mapData('isolated-store');
    const separateStore = createBuilder({ source: separateStoreSource, store: new InMemoryStartupSnapshotStore(), trustedScope: scope });
    const separateStoreContext = await separateStore.builder.buildTurn('third request');

    expect(firstContext.layers[0].text).toContain('owner-a/agent-a');
    expect(secondContext.layers[0].text).toContain('owner-b/agent-b');
    expect(secondContext.layers[0].text).not.toContain('owner-a/agent-a');
    expect(separateStoreContext.layers[0].text).toContain('isolated-store');
    expect(separateStoreContext.layers[0].text).not.toContain('owner-a/agent-a');
  });

  it('fails closed when a store returns a last-good snapshot owned by a different scope', async () => {
    // risk: a repository keying bug must not let another trusted owner's memory enter the turn
    const foreign = snapshot({ ownerId: 'owner-foreign', agentId: 'agent-foreign', layer: 'daily-map', period: '2026-12-02' }, 'foreign-private-map');
    const foreignStore: StartupMemorySnapshotStore = {
      read: async () => foreign,
      readLastGood: async () => foreign,
      insertOrReadCanonicalWinner: async value => value,
      replaceObservedInvalid: async () => null,
    };
    const source = new StubStartupMemorySource();
    source.daily = async () => { throw new Error('generation failed'); };
    const { builder } = createBuilder({ source, store: foreignStore });

    const context = await builder.buildTurn('isolated request');

    expect(context.layers[0].text).toBe('');
    expect(context.layers[0].text).not.toContain('foreign-private-map');
  });

  it('does no provider or store work when trusted scope resolution fails', async () => {
    // risk: an absent trusted principal must never fall back to a shared or default memory scope
    const source = new StubStartupMemorySource();
    const store = new InMemoryStartupSnapshotStore();
    const { builder } = createBuilder({ source, store, trustedScope: null });

    const context = await builder.buildTurn('no-scope request');

    expect(context.layers.map(layer => layer.text)).toEqual(['', '', '']);
    expect(source.generateDailyMap).not.toHaveBeenCalled();
    expect(source.generateHourlyDigest).not.toHaveBeenCalled();
    expect(source.recallForDirective).not.toHaveBeenCalled();
    expect(await store.read({ ...scope, layer: 'daily-map', period: '2026-12-03' })).toBeNull();
  });

  it('bounds directive recall and suppresses the oversize layer without logging its content', async () => {
    // risk: a single oversized directive hit can exceed request limits or leak into telemetry
    const source = new StubStartupMemorySource();
    source.recall = async () => [{ id: 'large-rule', revision: 1, text: 'private-rule-sentinel'.repeat(20) }];
    const logger = new CapturingStartupMemoryLog();
    const { builder } = createBuilder({ source, logger, maxRecallBytes: 32 });

    const context = await builder.buildTurn('bounded recall request');

    expect(context.layers[2].rules).toEqual([]);
    expect(context.layers[2].text).toBe('');
    expect(logger.events).toContainEqual({ layer: 'directive-recall', outcome: 'directive_recall_too_large' });
    expect(JSON.stringify(logger.events)).not.toContain('private-rule-sentinel');
  });
});
