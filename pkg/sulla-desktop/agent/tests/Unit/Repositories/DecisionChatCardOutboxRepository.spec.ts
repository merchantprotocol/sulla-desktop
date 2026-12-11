// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DecisionChatCardOutboxRepository } from '../../../repositories/DecisionChatCardOutboxRepository';
import { DecisionCardBackfill } from '../../../services/DecisionCardBackfill';
import { DecisionChatCardComposer } from '../../../services/DecisionChatCard';
import { TestDatabase } from '../../Support/TestDatabase';

import type { DecisionRecord } from '@pkg/shared/decisions';

const databaseDescribe = TestDatabase.available() ? describe : describe.skip;

databaseDescribe('decision card backfill against PostgreSQL', () => {
  const database = new TestDatabase();
  const outbox = new DecisionChatCardOutboxRepository({ query: (sql, params) => database.query(sql, params) as any });
  const backfill = new DecisionCardBackfill(outbox, new DecisionChatCardComposer(), { resolve: async record => ({ threadId: record.conversationId, channel: record.channel }) }, () => 1_000);

  beforeAll(async() => { await database.initialize() });
  afterAll(async() => { await database.dispose() });

  /** A row saved before the card outbox existed: human_decisions only, no decision_chat_cards entry. */
  const legacy = async(id: string, over: Partial<DecisionRecord>) => {
    const record = {
      id, kind: 'question', conversationId: 'root-chat', channel: 'sulla-desktop', title: id, createdAt: 1, expiresAt: 5_000,
      status: 'pending', attention: 'active', questions: [{ question: 'Pick?', options: [{ label: 'A' }] }], ...over,
    } as DecisionRecord;
    await database.query('INSERT INTO human_decisions (id, session_id, status, record) VALUES ($1, $2, $3, $4::jsonb)', [id, 'old-session', record.status, JSON.stringify(record)]);
  };

  it('writes exactly one card for each live legacy decision and none for settled history', async() => {
    // risk: data accuracy — an upgraded install must show every live decision in chat once and never re-post settled ones.
    await legacy('live-question', {});
    await legacy('late-answerable', { status: 'expired', attention: 'active' });
    await legacy('live-approval', { kind: 'approval', questions: undefined });
    await legacy('answered', { status: 'answered', attention: 'answered' });
    await legacy('dismissed', { attention: 'dismissed' });
    await legacy('approval-past-deadline', { kind: 'approval', questions: undefined, expiresAt: 500 });
    await legacy('denied', { kind: 'approval', questions: undefined, status: 'denied' });

    const [first, second] = await Promise.all([backfill.run(), backfill.run()]);
    const third = await backfill.run();

    const rows = await database.query<{ decision_id: string; kind: string }>(
      'SELECT decision_id, kind FROM decision_chat_cards WHERE decision_id=ANY($1::text[]) ORDER BY decision_id',
      [['late-answerable', 'live-approval', 'live-question']],
    );
    expect(rows).toEqual([
      { decision_id: 'late-answerable', kind: 'tool_question' },
      { decision_id: 'live-approval', kind: 'tool_approval' },
      { decision_id: 'live-question', kind: 'tool_question' },
    ]);
    const targetIds = ['late-answerable', 'live-approval', 'live-question'];
    expect(first.map(card => card.decisionId).filter(id => targetIds.includes(id)).sort()).toEqual(targetIds);
    expect(second).toBe(first);
    expect(third.map(card => card.decisionId).filter(id => targetIds.includes(id))).toEqual([]);
    await expect(outbox.undelivered('root-chat')).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({ decisionId: 'late-answerable' }),
      expect.objectContaining({ decisionId: 'live-approval' }),
      expect.objectContaining({ decisionId: 'live-question' }),
    ]));
  });

  it('does not add a card for a decision settled after it was read', async() => {
    // risk: data accuracy — a decision answered between the scan and the write must not get a fresh card.
    await legacy('settles-meanwhile', {});
    const [record] = (await outbox.liveWithoutCard(1_000)).filter(row => row.id === 'settles-meanwhile');
    await database.query(`UPDATE human_decisions SET status='answered', record=record || '{"attention":"answered"}'::jsonb WHERE id=$1`, ['settles-meanwhile']);
    await expect(backfill.ensure(record)).resolves.toBeUndefined();
    expect(await database.query('SELECT 1 FROM decision_chat_cards WHERE decision_id=$1', ['settles-meanwhile'])).toEqual([]);
  });

  // Story: Questions expired because their asking agent ended stay out of the live card outbox, while ordinary expired questions remain late-answerable
  // Asked: 2026-12-10 · Source: Coding Manager follow-up for #3696
  // Catches: a stale ended-agent question being reposted into chat or an ordinary expired question losing its late-answer card
  it('excludes asker-ended questions from live card recovery without excluding ordinary expired questions', async() => {
    await legacy('asker-ended-question', { status: 'expired', attention: undefined, expiredReason: 'asker_ended' });
    await legacy('ordinary-expired-question', { status: 'expired', attention: 'active' });

    const liveIds = (await outbox.liveWithoutCard(1_000)).map(record => record.id);
    expect(liveIds).not.toContain('asker-ended-question');
    expect(liveIds).toContain('ordinary-expired-question');
  });
});
