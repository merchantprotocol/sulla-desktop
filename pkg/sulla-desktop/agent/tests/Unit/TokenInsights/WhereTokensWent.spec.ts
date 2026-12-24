// SPDX-License-Identifier: GPL-2.0-or-later
// Token insights T4: why each turn ran (stored per turn) and whether it was empty, with aggregates by agent/job and wake reason.
import { PGlite } from '@electric-sql/pglite';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../database/PostgresClient', () => ({ postgresClient: { query: async() => [] } }));

import { TurnInsightsRepository } from '../../../app/Repositories/TurnInsightsRepository';
import { CreateAgentTurnFactsMigration } from '../../../database/migrations/0212_create_agent_turn_facts';
import { EmptyTurnPolicy } from '../../../database/models/AgentTurnFactsRepository';
import { WakeReasonClassifier } from '../../../services/telemetry/WakeReasonClassifier';

const classifier = new WakeReasonClassifier();
const job = (prompt: string) => classifier.classify({ prompt, hasJob: true });

describe('wake reason classifier', () => {
  // Story: every turn is labeled with why it ran (human, heartbeat, peer, orchestrator, wait, child result, reminder, other)
  // Asked: 2026-12-23 · Source: token-insights ACCEPTANCE T4
  // Catches: a real framing landing in the wrong bucket so the dashboard blames the wrong cause
  it.each([
    ['[Message from orchestrator]\nplease continue', 'orchestrator_message'],
    ['[Peer message from heartbeat]\nhi', 'peer_message'],
    ['[Wait complete]\nwaited', 'wait_complete'],
    ['[Sub-agent result]\nok', 'child_result'],
    ['[Return contract reminder]\nreturn', 'reminder'],
    ['--- HEARTBEAT NOTICE ---\nwake', 'heartbeat'],
    ['[Stop requested by human]', 'other'],
  ])('labels %j as %s', (prompt, expected) => {
    expect(job(prompt)).toBe(expected);
  });

  // Story: a human typing in a top-level chat is a human message; a delegated job's own brief is not
  // Asked: 2026-12-23 · Source: token-insights ACCEPTANCE T4 + break-it charter (turn with no job id)
  // Catches: top-level chat turns lost as "other", or job briefs blamed on the human
  it('treats unframed top-level chat as human and an unframed job brief as other', () => {
    expect(classifier.classify({ prompt: 'hello there', hasJob: false })).toBe('human_message');
    expect(job('Do the thing in the repo.')).toBe('other');
    expect(classifier.classify({ prompt: null, hasJob: false })).toBe('other');
  });

  // Story: the silent wake loop (orchestrator message re-fed) is attributed to the NEWEST message, not boilerplate or old blocks
  // Asked: 2026-12-23 · Source: token-insights ACCEPTANCE T4 + silent-wake-loop BUG.md
  // Catches: the "[How your job works]" guidance, which quotes "[Message from orchestrator]", labeling every worker turn as orchestrator wake
  it('strips worker boilerplate and lets the last framed header win', () => {
    const boilerplate = '[How your job works]\nManager messages arrive at your next model step as "[Message from orchestrator]"; acknowledge new direction.\nEnding your turn without agents/return_result fails your task.\n';
    expect(job(`${ boilerplate }\n[Wait complete]\nwaited`)).toBe('wait_complete');
    expect(job(`[Message from orchestrator]\nold\n\n[Sub-agent result]\nnew child output`)).toBe('child_result');
    expect(job(`<brain_memory>\n[Message from orchestrator]\nrecalled note\n</brain_memory>\n[Peer message from heartbeat]\nping`)).toBe('peer_message');
    expect(job(boilerplate)).toBe('other');
  });
});

describe('empty turn rule', () => {
  // Story: the dashboard shows the empty-turn share: no tool call and an empty or [SILENT] reply
  // Asked: 2026-12-23 · Source: token-insights ACCEPTANCE T4
  // Catches: a turn with a tool call, or a real reply, counted as empty (or [SILENT] turns not counted)
  it('is empty only with no tool call and blank or exactly [SILENT] replies', () => {
    const policy = new EmptyTurnPolicy();
    expect(policy.isEmpty(false, [])).toBe(true);
    expect(policy.isEmpty(false, ['  ', null, '[SILENT]'])).toBe(true);
    expect(policy.isEmpty(false, ['[SILENT]\n'])).toBe(true);
    expect(policy.isEmpty(true, ['[SILENT]'])).toBe(false);
    expect(policy.isEmpty(false, ['Done. PR is up.'])).toBe(false);
    expect(policy.isEmpty(false, ['[SILENT]', 'oops'])).toBe(false);
  });
});

describe('turn aggregates', () => {
  const databases: PGlite[] = [];
  afterEach(async() => { await Promise.all(databases.splice(0).map(db => db.close())) });

  async function seeded() {
    const db = new PGlite();
    databases.push(db);
    await CreateAgentTurnFactsMigration.up({ query: (sql: string) => db.exec(sql) } as never);
    let n = 0;
    const turn = (at: string, agent: string | null, jobId: string | null, taskIndex: number | null, thread: string, wake: string, empty: boolean) =>
      db.query(`INSERT INTO agent_turn_facts (turn_key, thread_id, agent_id, job_id, task_index, event_at, wake_reason, empty_turn, terminal_message_id, source)
        VALUES ($1,$2,$3,$4,$5,$6::timestamptz,$7,$8,$9,'live')`, [`k${ ++n }`, thread, agent, jobId, taskIndex, at, wake, empty, n]);
    return { db, turn, repo: new TurnInsightsRepository({ query: async(sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows } as never) };
  }
  const from = new Date('2026-12-23T00:00:00Z');
  const to = new Date('2026-12-24T00:00:00Z');

  // Story: the dashboard breaks turns down by agent/job and by wake reason, with the empty share, stored per turn
  // Asked: 2026-12-23 · Source: token-insights ACCEPTANCE T4
  // Catches: turns grouped under the wrong agent/reason, empty turns miscounted, turns outside the window leaking in
  it('counts turns and empty turns per agent/job and per wake reason inside the window only', async() => {
    const { turn, repo } = await seeded();
    for (let i = 0; i < 3; i++) await turn(`2026-12-23T10:0${ i }:00Z`, 'worker', 'job-1', 0, 'th-a', 'orchestrator_message', true);
    await turn('2026-12-23T11:00:00Z', 'worker', 'job-1', 0, 'th-a', 'child_result', false);
    await turn('2026-12-23T12:00:00Z', 'sulla', null, null, 'th-top', 'human_message', false);
    await turn('2026-12-22T23:59:59Z', 'worker', 'job-1', 0, 'th-a', 'heartbeat', true); // before the window
    const byAgent = await repo.turnsByAgent(from, to);
    expect(byAgent).toEqual([
      { agentId: 'worker', jobId: 'job-1', threadId: null, turns: 4, emptyTurns: 3, topWakeReason: 'orchestrator_message' },
      { agentId: 'sulla', jobId: null, threadId: 'th-top', turns: 1, emptyTurns: 0, topWakeReason: 'human_message' },
    ]);
    const byReason = Object.fromEntries((await repo.turnsByWakeReason(from, to)).map(r => [r.wakeReason, [r.turns, r.emptyTurns]]));
    expect(byReason).toEqual({ orchestrator_message: [3, 3], child_result: [1, 0], human_message: [1, 0] });
    expect(await repo.fleetTurns(from, to)).toBe(5);
  });

  // Story: a turn stored once is never stored twice (replay/backfill idempotent)
  // Asked: 2026-12-23 · Source: token-insights ACCEPTANCE T4 ("stored per turn") + break-it charter (duplicate events)
  // Catches: the same turn key counted twice, doubling the turn and empty-turn counts
  it('rejects a second row for the same turn key', async() => {
    const { db, turn } = await seeded();
    await turn('2026-12-23T10:00:00Z', 'a', 'j', 0, 't', 'other', true);
    await expect(db.query(`INSERT INTO agent_turn_facts (turn_key, thread_id, event_at, wake_reason, empty_turn, terminal_message_id, source)
      VALUES ('k1','t',now(),'other',true,1,'live')`)).rejects.toThrow();
  });
});
