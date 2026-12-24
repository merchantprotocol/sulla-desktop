// SPDX-License-Identifier: GPL-2.0-or-later
// Token insights T7: the "Where tokens went" view data (today vs yesterday, top agents, wake reasons, empty share, quotas) in plain words.
import { describe, expect, it } from 'vitest';

import { QuotaInsightProjector } from '../../../app/Services/ProviderUsage/QuotaInsightProjector';
import { RunawayIncidentMapper } from '../../../app/Services/ProviderUsage/RunawayIncidentMapper';
import { TokenInsightsNarrator } from '../../../app/Services/ProviderUsage/TokenInsightsNarrator';
import { TokenInsightsService } from '../../../app/Services/ProviderUsage/TokenInsightsService';
import { ZonedDayWindows } from '../../../app/Services/ProviderUsage/ZonedDayWindows';

describe('day windows in Los Angeles time', () => {
  const days = new ZonedDayWindows('America/Los_Angeles');

  // Story: "today" and "yesterday" are Jonathon's own calendar days (Los Angeles), including daylight-saving days
  // Asked: 2026-12-23 · Source: token-insights ACCEPTANCE T7 + break-it charter (timezone/day boundary)
  // Catches: UTC midnight used as the day start, or a 23/25-hour DST day shifting the boundary
  it('starts a winter day at 08:00Z and handles the spring-forward and fall-back days', () => {
    expect(days.startOfDay(new Date('2026-12-23T03:00:00Z')).toISOString()).toBe('2026-12-22T08:00:00.000Z'); // still Dec 22 in LA
    const now = new Date('2026-12-23T20:00:00Z');
    expect(days.today(now)).toEqual({ from: new Date('2026-12-23T08:00:00Z'), to: now });
    expect(days.yesterday(now)).toEqual({ from: new Date('2026-12-22T08:00:00Z'), to: new Date('2026-12-23T08:00:00Z') });
    // 2026-03-08 spring forward: that LA day is 23 hours; 2026-11-01 fall back: 25 hours.
    const spring = days.yesterday(new Date('2026-03-09T20:00:00Z'));
    expect(spring.to.getTime() - spring.from.getTime()).toBe(23 * 3_600_000);
    const fall = days.yesterday(new Date('2026-11-02T20:00:00Z'));
    expect(fall.to.getTime() - fall.from.getTime()).toBe(25 * 3_600_000);
  });
});

describe('plain-words headlines', () => {
  const narrator = new TokenInsightsNarrator();
  const period = (over: any = {}) => ({
    id: 'today', label: 'Today', from: '', to: '', providers: [], topAgents: [], wakeReasons: [], turns: 0, emptyTurns: 0, emptyTurnShare: 0,
    totals: { uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, totalTokens: 0, estimatedCostUsd: 0 }, ...over,
  });

  // Story: the view tells Jonathon in plain words how today compares to yesterday, how many turns were empty, and who used the most
  // Asked: 2026-12-23 · Source: token-insights ACCEPTANCE T7
  // Catches: wrong direction/size of change, a wrong empty share, or the top spender missing from the headline
  it('says more/less than yesterday, the empty share and the top agent', () => {
    const today = period({
      totals: { uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, totalTokens: 3_000_000, estimatedCostUsd: 0 },
      turns: 200, emptyTurns: 150, emptyTurnShare: 0.75,
      topAgents: [{ label: 'Codex worker', totalTokens: 2_000_000, turns: 120, topWakeReason: 'orchestrator_message' }],
    });
    const yesterday = period({ totals: { ...today.totals, totalTokens: 6_000_000 } });
    const lines = narrator.headlines(today as never, yesterday as never, [], [], 'last 7 days').join('\n');
    expect(lines).toContain('50% less than all of yesterday');
    expect(lines).toContain("75% of today's 200 turns were empty");
    expect(lines).toContain('Codex worker used the most today: 2M tokens over 120 turns, mostly woken by orchestrator message');
    expect(lines).toContain('No runaway alarms in the last 7 days.');
  });

  // Story: a quota that is not live is never presented as current
  // Asked: 2026-12-23 · Source: token-insights ACCEPTANCE T2/T7
  // Catches: stale quota silently shown as live in the view
  it('calls out stale quotas', () => {
    const line = narrator.headlines(period() as never, period() as never,
      [{ providerLabel: 'Codex', windowLabel: '5 hour', state: 'stale', capturedAt: '2026-12-20T10:00:00Z' }] as never, [], 'last 7 days').join('\n');
    expect(line).toContain('Codex 5 hour quota is stale');
  });
});

describe('quota rows and incidents', () => {
  // Story: each provider's quota used is shown, Codex says "not reported" when it has no snapshot, and the state is the limits service's own
  // Asked: 2026-12-23 · Source: token-insights ACCEPTANCE T2/T7
  // Catches: the view disagreeing with the limit cards, or a missing Codex snapshot shown as 0%
  it('keeps not_reported explicit and clamps percentages', () => {
    const rows = new QuotaInsightProjector().project({
      codex: { providerId: 'codex', state: 'not_reported', staleReason: null, capturedAt: null, windows: [] },
      'claude-code': { providerId: 'claude-code', state: 'live', staleReason: null, capturedAt: 'x', windows: [
        { id: 'five_hour', label: '5 hour', usedPercent: 140, resetsAt: 'r', capturedAt: 'x', state: 'live', staleReason: null },
      ] },
      antigravity: null,
    } as never, [{ id: 'codex', label: 'Codex' }, { id: 'claude-code', label: 'Claude Code' }] as never);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ providerLabel: 'Codex', state: 'not_reported', usedPercent: null });
    expect(rows[1]).toMatchObject({ providerLabel: 'Claude Code', state: 'live', usedPercent: 100 });
  });

  // Story: runaway incidents appear newest first with a readable name and whether the agent was paused
  // Asked: 2026-12-23 · Source: token-insights ACCEPTANCE T5/T7
  // Catches: incidents unordered, or an unnamed incident shown as blank
  it('maps incidents newest first and falls back through label, job, agent', () => {
    const base = { rule: 'agent_empty_turns', agentKey: 'k', taskIndex: 0, threadId: null, turns: 30, emptyTurns: 25, threshold: 20, tokensLastHour: 1000,
      windowStart: new Date(), windowEnd: new Date(), lastOverAt: new Date(), stopOutcome: 'stopped', managerNotified: true, cardDeliveredAt: null, topAgents: [] };
    const mapped = new RunawayIncidentMapper().map([
      { ...base, id: 'old', agentId: 'a', agentLabel: null, jobId: 'job-1', dominantWakeReason: 'heartbeat', firedAt: new Date('2026-12-22T10:00:00Z'), parked: true },
      { ...base, id: 'new', agentId: 'a', agentLabel: 'Codex worker', jobId: 'job-2', dominantWakeReason: 'bogus', firedAt: new Date('2026-12-23T10:00:00Z'), parked: false },
    ] as never);
    expect(mapped.map(m => m.id)).toEqual(['new', 'old']);
    expect(mapped[0]).toMatchObject({ label: 'Codex worker', wakeReason: null, parked: false });
    expect(mapped[1]).toMatchObject({ label: 'job-1', wakeReason: 'heartbeat', parked: true });
  });
});

describe('TokenInsightsService', () => {
  const NOW = new Date('2026-12-23T20:00:00Z');
  const totals = (total: number) => ({ uncachedInputTokens: total, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, totalTokens: total, estimatedCostUsd: 0, records: 1 });

  function service(overrides: Record<string, unknown> = {}) {
    return new TokenInsightsService({
      // The ledger splits one job into per-thread rows and per provider; turn facts group the job with no thread.
      ledger: {
        aggregateByProvider: async() => [{ providerId: 'codex', ...totals(900) }],
        aggregateByAgent: async() => [
          { agentId: 'w', jobId: 'job-1', threadId: 'th-1', providerId: 'codex', ...totals(500) },
          { agentId: 'w', jobId: 'job-1', threadId: 'th-2', providerId: 'codex', ...totals(300) },
          { agentId: 'sulla', jobId: null, threadId: 'chat-1', providerId: 'codex', ...totals(100) },
        ],
      },
      turns: {
        turnsByAgent: async() => [
          { agentId: 'w', jobId: 'job-1', threadId: null, turns: 40, emptyTurns: 30, topWakeReason: 'orchestrator_message' },
          { agentId: 'sulla', jobId: null, threadId: 'chat-1', turns: 4, emptyTurns: 0, topWakeReason: 'human_message' },
        ],
        turnsByWakeReason: async() => [
          { wakeReason: 'orchestrator_message', turns: 40, emptyTurns: 30 }, { wakeReason: 'human_message', turns: 4, emptyTurns: 0 },
        ],
      },
      turnTokens: {
        emptyTurnTokensByProvider: async() => [{ providerId: 'codex', records: 10, linkedRecords: 10, emptyTurnTokens: 600, linkedTokens: 900, emptyTurnUncachedInputTokens: 600, linkedUncachedInputTokens: 900 }],
        tokensByWakeReason: async() => [{ wakeReason: 'orchestrator_message', tokens: 800, uncachedInputTokens: 800 }, { wakeReason: 'human_message', tokens: 100, uncachedInputTokens: 100 }],
        horizon: async() => ({ ledgerSince: '2026-12-01T00:00:00Z', turnFactsSince: '2026-12-01T00:00:00Z' }),
      },
      incidents: { listIncidents: async() => [] },
      threadTitles: { titlesForThreadIds: async() => ({ 'chat-1': 'Planning chat' }) },
      jobLabels: { labelsForJobs: async() => ({ 'job-1|th-1': 'Codex worker' }) },
      limits: { summary: async() => ({ limits: {}, providers: [] }) },
      providers: { codex: { label: 'Codex' } },
      days: new ZonedDayWindows(), quotas: new QuotaInsightProjector(), incidentMapper: new RunawayIncidentMapper(), narrator: new TokenInsightsNarrator(),
      now: () => NOW, ...overrides,
    } as never);
  }

  // Story: the top agents ranking merges a job's per-thread token rows with its turn counts, keyed by job id, so a job is one row with its true turns and empty share
  // Asked: 2026-12-23 · Source: token-insights ACCEPTANCE T4/T7
  // Catches: a job split in two rows, or its turns/empty share lost because token and turn rows keyed differently
  it('shows one row per job with merged tokens, turns, empty share and wake reason, sorted by tokens', async() => {
    const insights = await service().build();
    const [job, chat] = insights.today.topAgents;
    expect(job).toMatchObject({ kind: 'job', label: 'Codex worker', jobId: 'job-1', totalTokens: 800, turns: 40, emptyTurns: 30, topWakeReason: 'orchestrator_message' });
    expect(job.emptyTurnShare).toBeCloseTo(0.75);
    expect(chat).toMatchObject({ kind: 'chat', label: 'Planning chat · sulla', totalTokens: 100, turns: 4 });
    expect(insights.today.turns).toBe(44);
    expect(insights.today.emptyTurnShare).toBeCloseTo(30 / 44);
    expect(insights.today.wakeReasons.find(w => w.wakeReason === 'orchestrator_message')).toMatchObject({ turns: 40, emptyTurns: 30, tokens: 800 });
  });

  // Story: token share spent on empty turns is shown only when usage records really link to turns, never guessed
  // Asked: 2026-12-23 · Source: token-insights ACCEPTANCE T4 ("never estimated")
  // Catches: a made-up empty-turn token share when most usage records have no stored turn
  it('reports the empty-turn token share as unknown when under 90% of records link to turns', async() => {
    const linked = await service().build();
    expect(linked.today.providers[0].emptyTurnTokenShare).toBeCloseTo(600 / 900);
    const unlinked = await service({ turnTokens: {
      emptyTurnTokensByProvider: async() => [{ providerId: 'codex', records: 10, linkedRecords: 5, emptyTurnTokens: 300, linkedTokens: 450, emptyTurnUncachedInputTokens: 300, linkedUncachedInputTokens: 450 }],
      tokensByWakeReason: async() => [], horizon: async() => ({ ledgerSince: null, turnFactsSince: null }),
    } }).build();
    expect(unlinked.today.providers[0].emptyTurnTokenShare).toBeNull();
    expect(unlinked.horizon.windowIncomplete).toBe(true);
  });

  // Story: opening the view with no usage at all (fresh install, provider with zero usage) shows a calm empty state, not an error
  // Asked: 2026-12-23 · Source: token-insights break-it charter (provider with zero usage)
  // Catches: division by zero / NaN in shares and totals
  it('builds with no data and no NaN', async() => {
    const empty = await service({
      ledger: { aggregateByProvider: async() => [], aggregateByAgent: async() => [] },
      turns: { turnsByAgent: async() => [], turnsByWakeReason: async() => [] },
      turnTokens: { emptyTurnTokensByProvider: async() => [], tokensByWakeReason: async() => [], horizon: async() => ({ ledgerSince: null, turnFactsSince: null }) },
    }).build();
    expect(empty.today.totals.totalTokens).toBe(0);
    expect(empty.today.emptyTurnShare).toBe(0);
    expect(empty.headlines[0]).toBe('No tokens or agent turns recorded today yet.');
    expect(JSON.stringify(empty)).not.toContain('null,NaN');
  });
});
