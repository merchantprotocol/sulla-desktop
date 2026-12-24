// SPDX-License-Identifier: GPL-2.0-or-later
// Token insights T1 (complete Codex numbers) and T3 (one meaning per column), against a real in-process Postgres.
import { PGlite } from '@electric-sql/pglite';
import { afterEach, describe, expect, it } from 'vitest';

import { ProviderUsageRecordRepository } from '../../../app/Repositories/ProviderUsageRecordRepository';
import type { ProviderUsageBackfillSourceRepository, TranscriptUsageEvent } from '../../../app/Repositories/ProviderUsageBackfillSourceRepository';
import { CodexCumulativeDelta } from '../../../app/Services/ProviderUsage/CodexCumulativeDelta';
import { PricingCatalog } from '../../../app/Services/ProviderUsage/PricingCatalog';
import { ProviderUsageLedgerBackfillService } from '../../../app/Services/ProviderUsage/ProviderUsageLedgerBackfillService';
import { ProviderUsageLedgerBackfill } from '../../../app/Services/ProviderUsage/ProviderUsageLedgerBackfill';
import { ProviderUsageRowFactory } from '../../../app/Services/ProviderUsage/ProviderUsageRowFactory';
import type { ProviderUsageRow } from '../../../app/Services/ProviderUsage/ProviderUsageTypes';
import { UsageRecordCodec } from '../../../app/Services/ProviderUsage/UsageRecordCodec';
import { UsageTokenSplit } from '../../../app/Services/ProviderUsage/UsageTokenSplit';
import { UsageTurnKey } from '../../../app/Services/ProviderUsage/UsageTurnKey';

const NOW = new Date('2026-12-24T06:00:00.000Z');
const databases: PGlite[] = [];
afterEach(async() => { await Promise.all(databases.splice(0).map(db => db.close())) });

async function ledger() {
  const db = new PGlite();
  databases.push(db);
  // Same columns and unique dedupe key as migration 0211.
  await db.exec(`CREATE TABLE provider_usage_records (
    id BIGSERIAL PRIMARY KEY, ts TIMESTAMPTZ NOT NULL, provider_id TEXT NOT NULL, model TEXT,
    uncached_input_tokens BIGINT NOT NULL DEFAULT 0, cache_read_tokens BIGINT NOT NULL DEFAULT 0,
    cache_write_tokens BIGINT NOT NULL DEFAULT 0, output_tokens BIGINT NOT NULL DEFAULT 0, cost_usd NUMERIC,
    agent_id TEXT, job_id TEXT, task_index INTEGER, thread_id TEXT, cli_session_id TEXT, transcript_message_id TEXT,
    source TEXT NOT NULL, dedupe_key TEXT NOT NULL UNIQUE)`);
  const connection = { select: async(sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows };
  return new ProviderUsageRecordRepository(connection as never);
}

function row(overrides: Partial<ProviderUsageRow>): ProviderUsageRow {
  return {
    ts: new Date('2026-12-22T18:00:00.000Z'), providerId: 'codex', model: 'gpt-5', uncachedInputTokens: 10, cacheReadTokens: 0,
    cacheWriteTokens: 0, outputTokens: 1, costUsd: null, agentId: null, jobId: null, taskIndex: null, threadId: null,
    cliSessionId: null, transcriptMessageId: null, source: 'live', dedupeKey: 'k', ...overrides,
  };
}

function factory() {
  const codec = new UsageRecordCodec(() => NOW);
  const turnKeys = new UsageTurnKey();
  return { codec, turnKeys, rows: new ProviderUsageRowFactory(new UsageTokenSplit(codec), new PricingCatalog(codec), codec, turnKeys, () => NOW) };
}

describe('provider usage ledger', () => {
  // Story: Jonathon sees every Codex turn on the dashboard, with no record cap, so 72h is never smaller than 24h
  // Asked: 2026-12-23 · Source: token-insights ACCEPTANCE T1 (Product Owner brief)
  // Catches: the old 10,000-record cap coming back and silently dropping the oldest turns
  it('keeps more than 10,000 records and the 72h total is at least the 24h total', async() => {
    const repo = await ledger();
    const rows: ProviderUsageRow[] = [];
    for (let i = 0; i < 10_300; i++) {
      // 1 per minute backwards from Dec 24 02:00Z: spans ~7 days
      rows.push(row({ ts: new Date(Date.parse('2026-12-24T02:00:00.000Z') - i * 60_000 * 1), dedupeKey: `codex:s:${ i }:1` }));
    }
    expect(await repo.insertMany(rows)).toBe(10_300);
    const all = await repo.aggregateByProvider(new Date('2026-12-01T00:00:00Z'), NOW);
    expect(all[0].uncachedInputTokens).toBe(103_000);
    const day = await repo.aggregateByProvider(new Date(NOW.getTime() - 24 * 3_600_000), NOW);
    const threeDays = await repo.aggregateByProvider(new Date(NOW.getTime() - 72 * 3_600_000), NOW);
    expect(threeDays[0].uncachedInputTokens).toBeGreaterThanOrEqual(day[0].uncachedInputTokens);
  });

  // Story: Jonathon sees Codex on Dec 22 in his own (Los Angeles) calendar day
  // Asked: 2026-12-23 · Source: token-insights ACCEPTANCE T1 / break-it charter (day boundary)
  // Catches: Dec 22 evening usage landing on Dec 23 (UTC bucketing) or Dec 22 being missing
  it('buckets by Los Angeles day, so late Dec 22 evening stays on Dec 22', async() => {
    const repo = await ledger();
    await repo.insertMany([
      row({ ts: new Date('2026-12-22T20:00:00.000Z'), dedupeKey: 'a' }), // 12:00 LA Dec 22
      row({ ts: new Date('2026-12-23T07:30:00.000Z'), dedupeKey: 'b' }), // 23:30 LA Dec 22
      row({ ts: new Date('2026-12-23T08:30:00.000Z'), dedupeKey: 'c' }), // 00:30 LA Dec 23
    ]);
    const days = await repo.aggregateByDay(new Date('2026-12-21T00:00:00Z'), new Date('2026-12-24T00:00:00Z'));
    expect(days.map(d => [d.date, d.uncachedInputTokens])).toEqual([['2026-12-22', 20], ['2026-12-23', 10]]);
  });

  // Story: Jonathon's Codex numbers are not double counted when the same turn arrives twice (live event + backfill)
  // Asked: 2026-12-23 · Source: token-insights ACCEPTANCE T1/T6 break-it charter (duplicate usage events)
  // Catches: the same turn key inserted twice producing two ledger rows
  it('stores a turn once even when it is inserted again', async() => {
    const repo = await ledger();
    expect(await repo.insert(row({ dedupeKey: 'codex:s1:1000:50' }))).toBe(true);
    expect(await repo.insert(row({ dedupeKey: 'codex:s1:1000:50', source: 'backfill' }))).toBe(false);
    expect((await repo.aggregateByProvider(new Date('2026-12-01T00:00:00Z'), NOW))[0].uncachedInputTokens).toBe(10);
  });

  // Story: Codex tokens are per-turn deltas of cumulative usage, and live and backfill agree on the same turn
  // Asked: 2026-12-23 · Source: token-insights ACCEPTANCE T1
  // Catches: backfill recording cumulative totals instead of deltas, or a key that differs from the live one so a turn counts twice
  it('backfills Codex deltas from cumulative transcripts and a later live row for the same turn is a duplicate', async() => {
    const repo = await ledger();
    const { codec, turnKeys, rows } = factory();
    const event = (id: string, at: string, input: number, cached: number, output: number): TranscriptUsageEvent => ({
      id, threadId: 't1', ts: new Date(at), provider: 'codex', model: 'gpt-5', eventModel: 'gpt-5', modelUsageKey: null,
      cliSessionId: 'sess1', jobId: 'job-1', taskIndex: 0, agentId: 'agent-x', type: 'turn.completed', resultUuid: null,
      usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output },
    });
    const events = [
      event('1', '2026-12-22T10:00:00Z', 1000, 800, 100),
      event('2', '2026-12-22T11:00:00Z', 1500, 1200, 160),
      event('3', '2026-12-22T11:00:01Z', 1500, 1200, 160), // replay of the same snapshot
      event('4', '2026-12-22T12:00:00Z', 300, 100, 40), // counter reset after a restart
    ];
    const source = {
      earliestUsageEvent: async() => new Date('2026-12-22T10:00:00Z'), usageThreadIds: async() => ['t1'],
      usageEvents: async() => events, legacyBlob: async() => null,
    } as unknown as ProviderUsageBackfillSourceRepository;
    const backfill = new ProviderUsageLedgerBackfill(source, repo, rows, codec, turnKeys, new CodexCumulativeDelta(), [],
      [{ providerId: 'codex', eventType: 'turn.completed' }], () => NOW);
    await backfill.importThreadBatch(['t1'], new Date('2026-12-01T00:00:00Z'));
    const [total] = await repo.aggregateByProvider(new Date('2026-12-22T00:00:00Z'), NOW);
    // First retained sample only seeds the baseline. delta 2: in 500 (cached 400), out 60; replay: 0; reset: in 300 (cached 100), out 40
    expect(total).toMatchObject({ uncachedInputTokens: 100 + 200, cacheReadTokens: 400 + 100, outputTokens: 100 });
    // The live path builds the same key for turn 2 (cumulative 1500/160) and is rejected as a duplicate.
    const live = rows.create('codex', { ts: '2026-12-22T11:00:00Z', input_tokens: 500, cached_input_tokens: 400, output_tokens: 60,
      turn_key: turnKeys.codex('sess1', 1500, 160)! } as never, { source: 'live' });
    expect(await repo.insert(live)).toBe(false);
  });

  // Story: a Codex session whose retained history starts mid-session does not dump its whole cumulative counter into one day
  // Asked: 2026-12-24 · Source: Coding Manager brief for token-insights review fixes (backfill first-turn baseline)
  // Catches: the first retained turn.completed (cumulative 5,000,000) being booked as a single 5M-token turn
  it('inserts 0 tokens for a first retained turn whose cumulative counter is already 5,000,000', async() => {
    const repo = await ledger();
    const { codec, turnKeys, rows } = factory();
    const events: TranscriptUsageEvent[] = [{
      id: '1', threadId: 't1', ts: new Date('2026-12-22T10:00:00Z'), provider: 'codex', model: 'gpt-5', eventModel: 'gpt-5', modelUsageKey: null,
      cliSessionId: 'sess-old', jobId: 'job-1', taskIndex: 0, agentId: 'agent-x', type: 'turn.completed', resultUuid: null,
      usage: { input_tokens: 5_000_000, cached_input_tokens: 4_000_000, output_tokens: 50_000 },
    }];
    const source = {
      earliestUsageEvent: async() => new Date('2026-12-22T10:00:00Z'), usageThreadIds: async() => ['t1'],
      usageEvents: async() => events, legacyBlob: async() => null,
    } as unknown as ProviderUsageBackfillSourceRepository;
    await new ProviderUsageLedgerBackfill(source, repo, rows, codec, turnKeys, new CodexCumulativeDelta(), [],
      [{ providerId: 'codex', eventType: 'turn.completed' }], () => NOW).importThreadBatch(['t1'], new Date('2026-12-01T00:00:00Z'));
    const totals = await repo.aggregateByProvider(new Date('2026-12-22T00:00:00Z'), NOW);
    const sum = totals.reduce((n, t) => n + t.uncachedInputTokens + t.cacheReadTokens + t.outputTokens, 0);
    expect(sum).toBe(0);
  });

  // Story: Jonathon's Codex history imports completely even if the app quits mid-import (no gaps, no double counting)
  // Asked: 2026-12-24 · Source: Coding Manager brief for token-insights review fixes (0211 DDL-only, background backfill)
  // Catches: a resumed import restarting from scratch, skipping a thread batch, or re-importing the legacy blobs
  it('resumes the background import from its saved cursor and finishes once', async() => {
    const saved = { horizon: new Date('2026-12-01T00:00:00Z'), legacyDone: false, threadCursor: null as string | null, threadBatches: 0, rowsInserted: 0, completed: false };
    const state = {
      ensure: async() => ({ ...saved }),
      markLegacyDone: async() => { saved.legacyDone = true },
      advance: async(cursor: string, n: number) => { saved.threadCursor = cursor; saved.threadBatches += 1; saved.rowsInserted += n },
      markCompleted: async() => { saved.completed = true },
    };
    const threads = ['t1', 't2', 't3'];
    const imported: string[] = [];
    let legacyRuns = 0;
    const backfill = {
      importLegacy: async() => { legacyRuns += 1; return { inserted: 0 } },
      nextThreadBatch: async(_h: Date, after: string | null, limit: number) => threads.filter(t => after === null || t > after).slice(0, limit),
      importThreadBatch: async(ids: string[]) => { imported.push(...ids); return { inserted: ids.length } },
    };
    const make = (maxBatches: number) => new ProviderUsageLedgerBackfillService(backfill as never, state as never, { warn() {} },
      { pause: async() => {}, schedule: () => () => {} }, () => NOW, { threadBatchSize: 1, pauseMs: 0, maxBatches });
    expect(await make(2).run()).toMatchObject({ batches: 2, completed: false });
    expect(await make(10).run()).toMatchObject({ batches: 1, completed: true });
    expect(imported).toEqual(['t1', 't2', 't3']);
    expect(legacyRuns).toBe(1);
    expect(saved.completed).toBe(true);
  });
});

describe('one meaning per token column', () => {
  const { rows } = factory();

  // Story: Every provider shows uncached input, cache read, cache write and output separately; cached tokens are never counted twice
  // Asked: 2026-12-23 · Source: token-insights ACCEPTANCE T3
  // Catches: Codex input (which includes cached) being added on top of cache read, inflating totals and cost
  it('splits Codex input that includes cache, and Claude input that excludes it, into the same columns', () => {
    const codex = rows.create('codex', { ts: '2026-12-22T10:00:00Z', input_tokens: 1000, cached_input_tokens: 800, output_tokens: 50 } as never, { source: 'live', dedupeKey: 'c' });
    const claude = rows.create('claude-code', { ts: '2026-12-22T10:00:00Z', input_tokens: 200, cache_read_input_tokens: 800, cache_creation_input_tokens: 30, output_tokens: 50 } as never, { source: 'live', dedupeKey: 'd' });
    expect(codex).toMatchObject({ uncachedInputTokens: 200, cacheReadTokens: 800, cacheWriteTokens: 0, outputTokens: 50 });
    expect(claude).toMatchObject({ uncachedInputTokens: 200, cacheReadTokens: 800, cacheWriteTokens: 30, outputTokens: 50 });
    const codexTotal = codex.uncachedInputTokens + codex.cacheReadTokens + codex.cacheWriteTokens + codex.outputTokens;
    expect(codexTotal).toBe(1050); // not 1850
  });

  // Story: a Codex record that reports more cached than input does not produce negative or inflated numbers
  // Asked: 2026-12-23 · Source: token-insights ACCEPTANCE T3
  // Catches: negative uncached input or cache read above input
  it('clamps cached input to the input it belongs to', () => {
    const codex = rows.create('codex', { ts: '2026-12-22T10:00:00Z', input_tokens: 100, cached_input_tokens: 900, output_tokens: 5 } as never, { source: 'live', dedupeKey: 'e' });
    expect(codex.uncachedInputTokens).toBe(0);
    expect(codex.cacheReadTokens).toBe(100);
  });

  // Story: a provider with zero usage shows zeros, not an error
  // Asked: 2026-12-23 · Source: token-insights break-it charter (provider with zero usage)
  // Catches: empty ledger crashing or returning null totals
  it('returns no rows for an empty ledger', async() => {
    const repo = await ledger();
    expect(await repo.aggregateByProvider(new Date('2026-12-01T00:00:00Z'), NOW)).toEqual([]);
  });
});
