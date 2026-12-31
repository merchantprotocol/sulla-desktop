// SPDX-License-Identifier: GPL-2.0-or-later
// Token insights T5 (runaway alarm) and T6 (the alarm cannot loop), with a real in-process Postgres for incident dedupe.
import { PGlite } from '@electric-sql/pglite';
import { afterEach, describe, expect, it } from 'vitest';

import { AlarmIncidentRepository } from '../../../app/Repositories/AlarmIncidentRepository';
import { RunawayAlarmCardPresenter } from '../../../app/Services/RunawayAlarm/RunawayAlarmCardPresenter';
import { RunawayAlarmCardSender } from '../../../app/Services/RunawayAlarm/RunawayAlarmCardSender';
import { RunawayAlarmExemptionPolicy } from '../../../app/Services/RunawayAlarm/RunawayAlarmExemptionPolicy';
import { RunawayAlarmService } from '../../../app/Services/RunawayAlarm/RunawayAlarmService';
import type { RunawayAgentWindowCounts } from '../../../app/Services/RunawayAlarm/RunawayAlarmTypes';
import { RunawayDetector } from '../../../app/Services/RunawayAlarm/RunawayDetector';
import { CreateRunawayAlarmIncidentsMigration } from '../../../database/migrations/0222_create_runaway_alarm_incidents';
import { RunawayAlarmThresholds } from '../../../app/ValueObjects/RunawayAlarmThresholds';

const JOB = 'agent-job-1797898453359-27';
const databases: PGlite[] = [];
afterEach(async() => { await Promise.all(databases.splice(0).map(db => db.close())) });

/** Turn timestamps for one agent; counts are computed per window like TurnInsightsRepository does. */
class FakeTurns {
  empties: number[] = [];
  others: number[] = [];
  extraFleet = 0;
  /** Who the turns belong to; the codex-worker job task unless a test says otherwise. */
  identity: Pick<RunawayAgentWindowCounts, 'agentId' | 'jobId' | 'taskIndex' | 'threadId'> = { agentId: 'codex-worker', jobId: JOB, taskIndex: 0, threadId: 'thread-w' };
  extraRows: RunawayAgentWindowCounts[] = [];
  windowCounts(from: Date, to: Date): number {
    return this.empties.filter(t => t >= from.getTime() && t < to.getTime()).length;
  }
  async emptyTurnsPerAgentInWindow(from: Date, to: Date): Promise<RunawayAgentWindowCounts[]> {
    const empty = this.windowCounts(from, to);
    const other = this.others.filter(t => t >= from.getTime() && t < to.getTime()).length;
    const own = empty + other === 0 ? [] : [{ ...this.identity, turns: empty + other, emptyTurns: empty, dominantWakeReason: 'orchestrator_message' }];
    return [...own, ...this.extraRows];
  }
  async fleetTurns(from: Date, to: Date): Promise<number> {
    return this.windowCounts(from, to) + this.others.filter(t => t >= from.getTime() && t < to.getTime()).length + this.extraFleet;
  }
}

async function harness(options: { now: Date; settings?: Record<string, unknown>; agentThread?: boolean; stopThrows?: boolean; noJob?: boolean; decisionPort?: (decisions: any[]) => any } ) {
  const db = new PGlite();
  databases.push(db);
  await db.exec(CreateRunawayAlarmIncidentsMigration.up);
  const connection = {
    select: async(sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows,
    run: async(sql: string, params: unknown[] = []) => { await db.query(sql, params) },
  };
  const incidents = new AlarmIncidentRepository(connection as never);
  const turns = new FakeTurns();
  const clock = { now: options.now };
  const stops: Array<{ jobId: string; taskIndex: number; reason: string }> = [];
  const decisions: any[] = [];
  const warnings: string[] = [];
  const presenter = new RunawayAlarmCardPresenter();
  const sender = new RunawayAlarmCardSender(
    options.decisionPort ? options.decisionPort(decisions) : { requestQuestion: async(input: any) => { decisions.push(input); return { record: { id: `decision-${ decisions.length }` } as never } } },
    { resolve: async() => ({ conversationId: 'human-chat', channel: 'sulla-desktop' }) },
    { taskForThread: async() => options.agentThread ? { jobId: 'x' } : undefined },
    presenter,
  );
  const settings = { get: async(key: string, fallback?: unknown) => (options.settings && key in options.settings ? options.settings[key] : fallback) };
  const service = new RunawayAlarmService(
    turns, { aggregateByAgent: async() => [{ agentId: 'codex-worker', jobId: JOB, threadId: 'thread-w', totalTokens: 4_200_000 }] },
    incidents, settings, new RunawayDetector(),
    { job: async() => ({ parentThreadId: 'manager-thread', tasks: [{ threadId: 'thread-w', label: 'Codex worker', agentId: 'codex-worker' }] }) },
    { stopTask: async(jobId, taskIndex, reason) => { if (options.stopThrows) throw new Error('boom'); stops.push({ jobId, taskIndex, reason }); return 'stopped' } },
    sender, presenter, () => clock.now, { warn: message => { warnings.push(message) } },
  );
  return { db, service, turns, clock, stops, decisions, incidents, sender, warnings };
}

const at = (iso: string) => new Date(iso).getTime();
function emptyBurst(turns: FakeTurns, startIso: string, count: number, everyMs = 60_000) {
  for (let i = 0; i < count; i++) turns.empties.push(at(startIso) + i * everyMs);
}

describe('runaway alarm fires on empty-turn runaways', () => {
  // Story: when one agent runs more than 20 empty turns in an hour, Jonathon gets a card naming the agent, wake reason and tokens, and the agent is stopped
  // Asked: 2026-12-23 · Source: token-insights ACCEPTANCE T5
  // Catches: a silent wake loop running unnoticed; a card missing the agent, wake reason or tokens; the task not being stopped
  it('opens one incident, stops the task once and delivers one card to the human chat', async() => {
    const h = await harness({ now: new Date('2026-12-23T11:00:00Z') });
    emptyBurst(h.turns, '2026-12-23T10:20:00Z', 30);
    const result = await h.service.tick();
    expect(result).toMatchObject({ fired: 1, stopped: 1, cardsDelivered: 1 });
    expect(h.stops).toHaveLength(1);
    expect(h.stops[0]).toMatchObject({ jobId: JOB, taskIndex: 0 });
    expect(h.decisions).toHaveLength(1);
    expect(h.decisions[0].conversationId).toBe('human-chat');
    const card = `${ h.decisions[0].title } ${ h.decisions[0].questions[0].question }`;
    expect(card).toContain('Codex worker');
    expect(card).toContain('messages from its manager'); // orchestrator_message in plain words
    expect(card).toContain('4.2M tokens');
  });

  // Story: exactly 20 empty turns in an hour is allowed; 21 is a runaway
  // Asked: 2026-12-23 · Source: token-insights ACCEPTANCE T5 ("exceeds N", default 20)
  // Catches: off-by-one in the threshold, or false alarms on normal agents
  it('does not fire at the limit and fires one over it', async() => {
    const at20 = await harness({ now: new Date('2026-12-23T11:00:00Z') });
    emptyBurst(at20.turns, '2026-12-23T10:30:00Z', 20);
    expect((await at20.service.tick()).fired).toBe(0);
    const at21 = await harness({ now: new Date('2026-12-23T11:00:00Z') });
    emptyBurst(at21.turns, '2026-12-23T10:30:00Z', 21);
    expect((await at21.service.tick()).fired).toBe(1);
  });

  // Story: the fleet limit (default 1500 turns per hour) raises a card but never stops an agent by itself
  // Asked: 2026-12-23 · Source: token-insights ACCEPTANCE T5
  // Catches: fleet overload going unnoticed, or the alarm killing an arbitrary agent for fleet-wide load
  it('fires for fleet turns over 1500 per hour and stops nothing', async() => {
    const h = await harness({ now: new Date('2026-12-23T11:00:00Z') });
    h.turns.extraFleet = 1500;
    expect((await h.service.tick()).fired).toBe(0);
    h.turns.extraFleet = 1501;
    const result = await h.service.tick();
    expect(result).toMatchObject({ fired: 1, stopped: 0, cardsDelivered: 1 });
    expect(h.stops).toHaveLength(0);
  });

  // Story: the thresholds are editable, and 0, blank or negative switch a rule off instead of firing on everything
  // Asked: 2026-12-23 · Source: token-insights ACCEPTANCE T5 + break-it charter (threshold 0, blank, negative, huge)
  // Catches: threshold 0 alarming on every turn, a huge value overflowing, or garbage disabling the alarm
  it('reads thresholds safely', () => {
    const limit = (raw: unknown) => RunawayAlarmThresholds.parseLimit(raw, 100_000);
    expect(limit('0')).toMatchObject({ value: null, status: 'disabled' });
    expect(limit('')).toMatchObject({ value: null, status: 'disabled' });
    expect(limit('-5')).toMatchObject({ value: null, status: 'disabled' });
    expect(limit('999999999')).toMatchObject({ value: 100_000, status: 'clamped' });
    expect(limit('abc').status).toBe('invalid');
    expect(RunawayAlarmThresholds.readStored('abc', 20, 100_000)).toBe(20); // garbage keeps the safe default
    expect(RunawayAlarmThresholds.defaults().values).toMatchObject({ emptyTurnsPerAgentHour: 20, fleetTurnsPerHour: 1500, enabled: true });
  });

  // Story: a user who sets the per-agent limit to 5 gets the alarm at 6 empty turns
  // Asked: 2026-12-23 · Source: token-insights ACCEPTANCE T5 ("Thresholds editable in Settings")
  // Catches: Settings values ignored by the live alarm
  it('uses the limit stored in settings, and nothing fires when the alarm is switched off', async() => {
    const low = await harness({ now: new Date('2026-12-23T11:00:00Z'), settings: { runawayAlarmEmptyTurnsPerAgentHour: 5 } });
    emptyBurst(low.turns, '2026-12-23T10:30:00Z', 6);
    expect((await low.service.tick()).fired).toBe(1);
    const off = await harness({ now: new Date('2026-12-23T11:00:00Z'), settings: { runawayAlarmEnabled: false } });
    emptyBurst(off.turns, '2026-12-23T10:30:00Z', 60);
    expect((await off.service.tick()).fired).toBe(0);
    expect(off.stops).toHaveLength(0);
  });

  // Story: replaying the Dec 23 transcripts fires the alarm for agent-job-1797898453359-27 within its first hour, and changes nothing
  // Asked: 2026-12-23 · Source: token-insights ACCEPTANCE T5 (replay)
  // Catches: the alarm not catching the real incident quickly, or a dry run stopping agents / writing incidents
  it('replay finds the runaway within its first hour and writes, stops and sends nothing', async() => {
    const h = await harness({ now: new Date('2026-12-23T23:00:00Z') });
    emptyBurst(h.turns, '2026-12-23T03:00:00Z', 200, 30_000); // 2 empty turns a minute
    const result = await h.service.replay(new Date('2026-12-23T02:00:00Z'), new Date('2026-12-23T08:00:00Z'));
    const first = result.incidents[0];
    expect(first.jobId).toBe(JOB);
    expect(Date.parse(first.firedAt) - at('2026-12-23T03:00:00Z')).toBeLessThan(3_600_000);
    expect(await h.incidents.listSince(new Date('2026-12-01T00:00:00Z'))).toEqual([]);
    expect(h.stops).toHaveLength(0);
    expect(h.decisions).toHaveLength(0);
  });
});

describe('the alarm cannot loop', () => {
  // Story: the alarm fires once per agent per incident, not every tick, and never repeats the stop or the card
  // Asked: 2026-12-23 · Source: token-insights ACCEPTANCE T6
  // Catches: the alarm itself becoming a wake loop (a card and a stop every few minutes)
  it('ticking again while the same agent is still over the limit changes nothing', async() => {
    const h = await harness({ now: new Date('2026-12-23T11:00:00Z') });
    emptyBurst(h.turns, '2026-12-23T10:20:00Z', 30);
    await h.service.tick();
    for (const minute of [5, 10, 20]) {
      h.clock.now = new Date(at('2026-12-23T11:00:00Z') + minute * 60_000);
      expect((await h.service.tick()).fired).toBe(0);
    }
    expect(h.stops).toHaveLength(1);
    expect(h.decisions).toHaveLength(1);
    expect((await h.incidents.listSince(new Date('2026-12-01T00:00:00Z')))).toHaveLength(1);
  });

  // Story: after the agent has been quiet for a full hour, a new runaway is a new incident (one card), not suppressed forever
  // Asked: 2026-12-23 · Source: token-insights ACCEPTANCE T6 ("once per agent per incident")
  // Catches: a second, separate runaway never alarming; or one runaway alarming every hour via a rolling window
  it('opens a second incident only after a quiet hour', async() => {
    const h = await harness({ now: new Date('2026-12-23T11:00:00Z') });
    emptyBurst(h.turns, '2026-12-23T10:30:00Z', 30);
    await h.service.tick();
    emptyBurst(h.turns, '2026-12-23T13:30:00Z', 30);
    h.clock.now = new Date('2026-12-23T14:00:00Z');
    expect((await h.service.tick()).fired).toBe(1);
    expect(h.decisions).toHaveLength(2);
  });

  // Story: the alarm never messages an agent: the card refuses a target that is an agent task thread
  // Asked: 2026-12-23 · Source: token-insights ACCEPTANCE T6 ("never wakes agents itself")
  // Catches: the card being saved into an agent's own thread, which would wake that agent and feed the loop
  it('refuses to raise the card on an agent thread and sends nothing', async() => {
    const h = await harness({ now: new Date('2026-12-23T11:00:00Z'), agentThread: true });
    emptyBurst(h.turns, '2026-12-23T10:20:00Z', 30);
    const result = await h.service.tick();
    expect(h.decisions).toHaveLength(0);
    expect(result.cardsDelivered).toBe(0);
    expect(h.stops).toHaveLength(1); // the stop still happened once; retried ticks do not stop again
    await h.service.tick();
    expect(h.stops).toHaveLength(1);
  });

  // Story: if stopping fails the human is still told, and nothing is retried silently
  // Asked: 2026-12-23 · Source: token-insights ACCEPTANCE T5/T6
  // Catches: a failed stop swallowing the alarm so the human never hears about the runaway
  it('still delivers the card when the stop fails', async() => {
    const h = await harness({ now: new Date('2026-12-23T11:00:00Z'), stopThrows: true });
    emptyBurst(h.turns, '2026-12-23T10:20:00Z', 30);
    const result = await h.service.tick();
    expect(result).toMatchObject({ fired: 1, stopped: 0, cardsDelivered: 1 });
    expect(h.decisions[0].questions[0].question).toContain('could not stop it automatically');
  });

  // Story: two alarms at once (two agents) each raise their own card, once
  // Asked: 2026-12-23 · Source: token-insights break-it charter (two alarms at once)
  // Catches: dedupe keyed too coarsely, hiding a second runaway agent
  it('keeps incidents of different agents separate', async() => {
    const detector = new RunawayDetector();
    const thresholds = RunawayAlarmThresholds.defaults();
    const row = (jobId: string): RunawayAgentWindowCounts => ({ agentId: 'w', jobId, taskIndex: 0, threadId: null, turns: 30, emptyTurns: 30, dominantWakeReason: 'other' });
    const found = detector.detect(new Date('2026-12-23T11:00:00Z'), [row('job-a'), row('job-b')], 60, thresholds);
    expect(found.map(c => c.agentKey).sort()).toEqual(['job:job-a#0', 'job:job-b#0']);
    expect(detector.incidentKey('agent_empty_turns', 'job:job-a#0', new Date('2026-12-23T11:10:00Z')))
      .toBe(detector.incidentKey('agent_empty_turns', 'job:job-a#0', new Date('2026-12-23T11:50:00Z')));
  });
});

describe('the alarm card does not touch other open questions', () => {
  // Story: an open plain question Jonathon has not answered stays pending when a runaway alarm card is raised in the same chat
  // Asked: 2026-12-24 · Source: Coding Manager brief for token-insights review fixes (alarm card must not retire other questions)
  // Catches: the alarm reusing/absorbing the open question (reuseOpenQuestion) so the question is lost or the alarm card never appears
  it('raises its own card and leaves the other open question pending', async() => {
    const open = { id: 'plain-q', status: 'pending', conversationId: 'human-chat', questions: [{ question: 'Which logo?' }] };
    const store: any[] = [open];
    // Models DecisionService.requestQuestion: an open question is reused only when it is the exact same question (PendingDecisionRepository.findOpenQuestion),
    // and a newly saved question retires the other pending ones unless retireSuperseded === false.
    const port = (decisions: any[]) => ({
      requestQuestion: async(input: any, _signal?: unknown, opts?: { reuseOpenQuestion?: boolean; retireSuperseded?: boolean }) => {
        decisions.push(input);
        const existing = opts?.reuseOpenQuestion === false ? undefined : store.find(q => q.status === 'pending' && q.conversationId === input.conversationId && q.title === input.title && JSON.stringify(q.questions) === JSON.stringify(input.questions));
        if (existing) return { record: existing };
        const record = { id: `alarm-${ store.length }`, status: 'pending', conversationId: input.conversationId, title: input.title, payload: input.payload, questions: input.questions };
        if (opts?.retireSuperseded !== false) store.filter(q => q.status === 'pending' && q.conversationId === input.conversationId).forEach(q => { q.status = 'retired' });
        store.push(record);
        return { record };
      },
    });
    const h = await harness({ now: new Date('2026-12-23T11:00:00Z'), decisionPort: port });
    emptyBurst(h.turns, '2026-12-23T10:20:00Z', 30);
    await h.service.tick();
    const alarmCards = store.filter(q => q.payload?.runawayAlarm);
    expect(alarmCards).toHaveLength(1);
    expect(alarmCards[0].id).not.toBe('plain-q');
    expect(open.status).toBe('pending');
  });
});

const WRITER = { agentId: 'subconscious:memory-writer-world', jobId: null, taskIndex: null, threadId: 'memory-writer:world:1798720823353' };
/** Identities that only contain the writer's name; none of them is a subconscious memory writer. */
const IMPOSTORS = [
  { agentId: 'memory-writer-world', jobId: null, threadId: WRITER.threadId },
  { agentId: WRITER.agentId, jobId: JOB, threadId: WRITER.threadId },
  { agentId: WRITER.agentId, jobId: null, threadId: 'memory-writer:skills:1' },
  { agentId: WRITER.agentId, jobId: null, threadId: 'thread-w' },
  { agentId: 'coding-memory-writer', jobId: null, threadId: WRITER.threadId },
];

/** An incident as the alarm stored it before writers were exempt. */
const storedIncident = (id: string, identity: typeof WRITER | { agentId: string; jobId: null; taskIndex: null; threadId: string }) => ({
  id, rule: 'agent_empty_turns' as const, agentKey: `thread:${ identity.threadId }`, ...identity, agentLabel: identity.agentId,
  dominantWakeReason: 'other', turns: 30, emptyTurns: 30, threshold: 20, tokensLastHour: 0,
  windowStart: new Date('2026-12-23T10:00:00Z'), windowEnd: new Date('2026-12-23T11:00:00Z'), topAgents: [],
});

describe('subconscious memory writers are not runaways', () => {
  // Story: Jonathon is not sent runaway alarms for a memory writer doing its normal empty turns, while a quiet log line still shows it
  // Asked: 2026-12-31 · Source: Jonathon in chat, relayed by the Product Owner (S1)
  // Catches: a writer raising an incident, stop or card (live or in replay), or logging on every tick
  it('raises nothing for a writer with 30 empty turns and logs it once within the hour', async() => {
    const h = await harness({ now: new Date('2026-12-31T11:00:00Z') });
    h.turns.identity = WRITER;
    emptyBurst(h.turns, '2026-12-31T10:20:00Z', 30);
    for (const minute of [0, 5, 10, 20]) {
      h.clock.now = new Date(at('2026-12-31T11:00:00Z') + minute * 60_000);
      expect(await h.service.tick()).toEqual({ fired: 0, stopped: 0, cardsDelivered: 0 });
    }
    expect(h.stops).toHaveLength(0);
    expect(h.decisions).toHaveLength(0);
    expect(await h.incidents.listSince(new Date('2026-12-01T00:00:00Z'))).toEqual([]);
    expect(h.warnings).toHaveLength(1);
    expect(h.warnings[0]).toContain(WRITER.agentId);
    const replay = await h.service.replay(new Date('2026-12-31T10:00:00Z'), new Date('2026-12-31T12:00:00Z'));
    expect(replay.incidents).toEqual([]);
  });

  // Story: a real runaway worker is still stopped and reported even while memory writers are exempt
  // Asked: 2026-12-31 · Source: Jonathon in chat, relayed by the Product Owner (S2)
  // Catches: the exemption swallowing other agents in the same window
  it('still alarms a worker with 25 empty turns that used tokens, next to an exempt writer', async() => {
    const h = await harness({ now: new Date('2026-12-31T11:00:00Z') });
    h.turns.extraRows = [{ ...WRITER, turns: 30, emptyTurns: 30, dominantWakeReason: 'other' }];
    emptyBurst(h.turns, '2026-12-31T10:20:00Z', 25);
    expect(await h.service.tick()).toEqual({ fired: 1, stopped: 1, cardsDelivered: 1 });
    expect(h.stops).toEqual([expect.objectContaining({ jobId: JOB, taskIndex: 0 })]);
    expect(h.decisions).toHaveLength(1);
    expect(h.decisions[0].questions[0].question).toContain('4.2M tokens');
    expect((await h.incidents.listSince(new Date('2026-12-01T00:00:00Z'))).map(i => i.jobId)).toEqual([JOB]);
  });

  // Story: only true subconscious memory writers are silenced; any other agent with a similar name is still alarmed
  // Asked: 2026-12-31 · Source: Jonathon in chat, relayed by the Product Owner (S3, break-it)
  // Catches: a name-only match hiding a real runaway
  it('exempts the full writer identity only, in the policy and through the detector', () => {
    const policy = new RunawayAlarmExemptionPolicy();
    const detector = new RunawayDetector();
    const fired = (identity: { agentId: string; jobId: string | null; threadId: string }) => detector.detect(new Date('2026-12-31T11:00:00Z'),
      [{ ...identity, taskIndex: null, turns: 30, emptyTurns: 30, dominantWakeReason: 'other' }], 30, RunawayAlarmThresholds.defaults()).length;
    expect(policy.isExempt(WRITER)).toBe(true);
    expect(fired(WRITER)).toBe(0);
    for (const impostor of IMPOSTORS) {
      expect(policy.isExempt(impostor), JSON.stringify(impostor)).toBe(false);
      expect(fired(impostor), JSON.stringify(impostor)).toBe(1);
    }
  });

  // Story: Jonathon never gets a card for a memory writer, including incidents stored before the exemption
  // Asked: 2026-12-31 · Source: Jonathon in chat, relayed by the Product Owner (S4)
  // Catches: the card sender or the retry of stored incidents still carding or stopping a writer, or writer rows staying queued for ever
  it('never cards or stops a writer incident, sent directly or left undelivered in the database', async() => {
    const h = await harness({ now: new Date('2026-12-23T11:00:00Z') });
    await h.incidents.insert(storedIncident('writer-undelivered', WRITER));
    await h.incidents.recordStop('writer-undelivered', 'skipped_no_job', false);
    await h.incidents.insert(storedIncident('writer-pending', { ...WRITER, threadId: 'memory-writer:world:1798720000000' }));
    // Control: a stored non-writer incident is still picked up by the same tick.
    await h.incidents.insert(storedIncident('other-undelivered', { agentId: 'coding-memory-writer', jobId: null, taskIndex: null, threadId: 'thread-c' }));
    await h.incidents.recordStop('other-undelivered', 'skipped_no_job', false);

    expect(await h.sender.send((await h.incidents.find('writer-undelivered'))!)).toBeUndefined();
    expect(h.decisions).toHaveLength(0);

    expect(await h.service.tick()).toMatchObject({ stopped: 0, cardsDelivered: 1 });
    expect(h.stops).toHaveLength(0);
    expect(h.decisions.map(d => d.payload.runawayAlarm.incidentId)).toEqual(['other-undelivered']);
    // Both stored writer incidents leave the queue: acted, never stopped, retired without a decision.
    const rows = (await h.db.query<Record<string, unknown>>(`SELECT incident_key, action_status, stop_outcome, card_delivered_at, decision_id
      FROM runaway_alarm_incidents WHERE incident_key LIKE 'writer-%' ORDER BY incident_key`)).rows;
    expect(rows).toEqual(['writer-pending', 'writer-undelivered'].map(id => ({
      incident_key: id, action_status: 'acted', stop_outcome: 'skipped_no_job', card_delivered_at: expect.anything(), decision_id: null,
    })));
  });
});
