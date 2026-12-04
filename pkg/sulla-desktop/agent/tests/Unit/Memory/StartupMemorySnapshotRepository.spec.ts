// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

import {
  StartupMemoryTurnBuilder,
  type StartupMemoryDigestData,
  type StartupMemoryLogEvent,
  type StartupMemoryMapData,
  type StartupMemoryScope,
  type StartupMemorySnapshot,
  type StartupMemorySnapshotKey,
  type StartupMemorySnapshotLayer,
  type StartupMemorySnapshotStore,
  type StartupMemorySource,
} from '../../../memory/StartupMemoryLayers';

const scope: StartupMemoryScope = { ownerId: 'owner-a', agentId: 'agent-a' };
const fixedClock = () => new Date('2026-12-03T15:42:15.123Z');
const mapData = (value: string): StartupMemoryMapData => ({
  subjects: [{ slug: 'runtime', definition: `Runtime for ${ value }`, pointer: 'Memory/runtime.md' }],
  summaries: [],
  rules: [],
});
const digestData = (): StartupMemoryDigestData => ({ updates: [], rules: [] });
const snapshot = (layer: StartupMemorySnapshotLayer, period: string, text: string): StartupMemorySnapshot => ({
  key: { ...scope, layer, period },
  text,
  rules: [],
});

class AtomicInMemoryStartupMemoryRepository implements StartupMemorySnapshotStore {
  private readonly snapshots = new Map<string, StartupMemorySnapshot>();
  private readonly latest = new Map<string, StartupMemorySnapshot>();

  async read(key: StartupMemorySnapshotKey): Promise<StartupMemorySnapshot | null> {
    return this.copy(this.snapshots.get(this.key(key)) || null);
  }

  async readLastGood(
    scopeKey: StartupMemoryScope,
    layer: StartupMemorySnapshotLayer,
  ): Promise<StartupMemorySnapshot | null> {
    return this.copy(this.latest.get(JSON.stringify([layer, scopeKey.ownerId, scopeKey.agentId])) || null);
  }

  async insertOrReadCanonicalWinner(value: StartupMemorySnapshot): Promise<StartupMemorySnapshot> {
    const id = this.key(value.key);
    const winner = this.snapshots.get(id);
    if (winner) return this.copy(winner)!;

    const saved = this.copy(value)!;
    this.snapshots.set(id, saved);
    const scopeId = JSON.stringify([saved.key.layer, saved.key.ownerId, saved.key.agentId]);
    const latest = this.latest.get(scopeId);
    if (!latest || saved.key.period > latest.key.period) this.latest.set(scopeId, saved);
    return this.copy(saved)!;
  }

  seedLastGood(value: StartupMemorySnapshot): void {
    this.latest.set(JSON.stringify([value.key.layer, value.key.ownerId, value.key.agentId]), this.copy(value)!);
  }

  private key(key: StartupMemorySnapshotKey): string {
    return JSON.stringify([key.layer, key.ownerId, key.agentId, key.period]);
  }

  private copy(value: StartupMemorySnapshot | null): StartupMemorySnapshot | null {
    return value ? { ...value, key: { ...value.key }, rules: value.rules.map(rule => ({ ...rule })) } : null;
  }
}

class TestStartupMemorySource implements StartupMemorySource {
  constructor(
    private readonly daily: () => Promise<StartupMemoryMapData> = async () => mapData('default'),
    private readonly digest: () => Promise<StartupMemoryDigestData> = async () => digestData(),
  ) {}

  generateDailyMap(): Promise<StartupMemoryMapData> { return this.daily(); }
  generateHourlyDigest(): Promise<StartupMemoryDigestData> { return this.digest(); }
  async recallForDirective(): Promise<[]> { return []; }
}

class CapturingLogger {
  readonly events: StartupMemoryLogEvent[] = [];
  write(event: StartupMemoryLogEvent): void { this.events.push({ ...event }); }
}

class StartupMemoryTestBuilder {
  constructor(
    private readonly source: StartupMemorySource,
    private readonly store: StartupMemorySnapshotStore,
    private readonly logger = new CapturingLogger(),
  ) {}

  build() {
    return new StartupMemoryTurnBuilder({
      scopeProvider: { resolve: async () => scope },
      source: this.source,
      store: this.store,
      logger: this.logger,
      clock: fixedClock,
    });
  }
}

describe('startup memory snapshot repository guarantees', () => {
  it('returns one canonical winner across two builders when the earlier generation completes last', async () => {
    // risk: cross-instance races can let a late stale generation overwrite the snapshot used for the period
    const store = new AtomicInMemoryStartupMemoryRepository();
    let releaseSlow: ((data: StartupMemoryMapData) => void) | undefined;
    let signalSlow: (() => void) | undefined;
    const slowStarted = new Promise<void>(resolve => { signalSlow = resolve; });
    const slowSource = new TestStartupMemorySource(() => {
      signalSlow?.();
      return new Promise(resolve => { releaseSlow = resolve; });
    });
    const slowBuilder = new StartupMemoryTestBuilder(slowSource, store).build();
    const slowResult = slowBuilder.buildTurn('slow builder');
    await slowStarted;

    const fastSource = new TestStartupMemorySource(async () => mapData('fast winner'));
    const fastBuilder = new StartupMemoryTestBuilder(fastSource, store).build();
    const fastResult = await fastBuilder.buildTurn('fast builder');
    if (!releaseSlow) throw new Error('Slow generation did not expose its release gate');
    releaseSlow(mapData('late generation'));
    const slowResultValue = await slowResult;
    const stored = await store.read({ ...scope, layer: 'daily-map', period: '2026-12-03' });

    expect(fastResult.layers[0].text).toContain('Runtime for fast winner');
    expect(slowResultValue.layers[0].text).toBe(fastResult.layers[0].text);
    expect(stored?.text).toBe(fastResult.layers[0].text);
  });

  it('keeps last-good monotonic when an older period commits after a newer one', async () => {
    // risk: out-of-order rebuilds can move fallback state backward and serve stale startup context
    const store = new AtomicInMemoryStartupMemoryRepository();
    await store.insertOrReadCanonicalWinner(snapshot('daily-map', '2026-12-03', 'newer map'));
    await store.insertOrReadCanonicalWinner(snapshot('daily-map', '2026-12-02', 'older map'));

    const latest = await store.readLastGood(scope, 'daily-map');
    expect(latest?.key.period).toBe('2026-12-03');
    expect(latest?.text).toBe('newer map');
    expect((await store.read({ ...scope, layer: 'daily-map', period: '2026-12-02' }))?.text).toBe('older map');
  });

  it.each([
    { layer: 'daily-map' as const, period: '2026-02-30', index: 0 },
    { layer: 'daily-map' as const, period: '2026-12-04', index: 0 },
    { layer: 'hourly-digest' as const, period: '2026-12-03T25', index: 1 },
    { layer: 'hourly-digest' as const, period: '2026-12-03T16', index: 1 },
  ])('rejects malformed or future $layer last-good period $period', async ({ layer, period, index }) => {
    // risk: corrupted or future fallback periods can inject invalid freshness into a current startup
    const store = new AtomicInMemoryStartupMemoryRepository();
    store.seedLastGood(snapshot(layer, period, 'invalid last-good sentinel'));
    const source = new TestStartupMemorySource(
      async () => { throw new Error('daily source unavailable'); },
      async () => { throw new Error('digest source unavailable'); },
    );
    const context = await new StartupMemoryTestBuilder(source, store).build().buildTurn('request');

    expect(context.layers[index].text).toBe('');
    expect(context.layers[index].text).not.toContain('invalid last-good sentinel');
  });

  it('continues accepting canonical older daily and hourly fallback periods', async () => {
    // risk: over-strict freshness checks can discard the only valid startup snapshot during an outage
    const store = new AtomicInMemoryStartupMemoryRepository();
    store.seedLastGood(snapshot('daily-map', '2026-12-02', 'older daily map'));
    store.seedLastGood(snapshot('hourly-digest', '2026-12-03T14', 'older hourly digest'));
    const source = new TestStartupMemorySource(
      async () => { throw new Error('daily source unavailable'); },
      async () => { throw new Error('digest source unavailable'); },
    );
    const context = await new StartupMemoryTestBuilder(source, store).build().buildTurn('request');

    expect(context.layers[0].text).toBe('older daily map');
    expect(context.layers[1].text).toBe('older hourly digest');
  });
});
