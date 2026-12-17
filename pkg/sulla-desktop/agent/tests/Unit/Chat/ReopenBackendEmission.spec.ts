// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
//
// Epic D Round 2 — what the backend tells the chat window keeps the original time: user messages projected from
// stored history, and question/approval cards (re)delivered after a reopen or restart. Synthetic data only.
import { PGlite } from '@electric-sql/pglite';
import { describe, expect, it } from 'vitest';

import { DecisionChatCardOutboxRepository } from '@pkg/agent/repositories/DecisionChatCardOutboxRepository';
import { DecisionChatCardComposer } from '@pkg/agent/services/DecisionChatCard';
import { DecisionChatCardWriter } from '@pkg/agent/services/DecisionChatCardWriter';
import { BackendMessageProjector } from '@pkg/shared/BackendMessageProjector';

import type { DecisionChatCard } from '@pkg/agent/services/DecisionChatCard';
import type { DecisionRecord } from '@pkg/shared/decisions';

const T0 = 1_765_000_000_000;
const REOPEN = T0 + 6 * 3_600_000;

describe('user messages projected from stored history keep the time they were sent (BackendMessageProjector)', () => {
  const project = (projector: BackendMessageProjector, message: Record<string, unknown>) => {
    const projected = projector.project({ role: 'user', content: 'hello', ...message } as any, { graphRunning: false });
    if (!projected.handled) throw new Error('Expected user message projection to be handled');
    return projected.message as any;
  };

  // Story: Jonathon's message shows the time he sent it after reopen, never a blank time or the reopen time
  // Asked: 2026-12-15 8:56 PM PT · Source: CHAT-REOPEN-ORDER-BRIEF.md (R3)
  // Catches: a history row without a createdAt being stamped Date.now() when its id still carries the send time
  it('uses the stored time, else the time in the id, and only then the current time', () => {
    const projector = new BackendMessageProjector();

    expect(project(projector, { id: 'plain-1', createdAt: T0 }).createdAt).toBe(T0);
    expect(project(projector, { id: `user_${ T0 + 1000 }_abc` }).createdAt).toBe(T0 + 1000);
    expect(project(projector, { id: `user_${ T0 + 2000 }_abc`, createdAt: 0 }).createdAt).toBe(T0 + 2000);
    const before = Date.now();
    expect(project(projector, { id: 'no-time-anywhere' }).createdAt).toBeGreaterThanOrEqual(before);
  });

  // Story: Opening the chat twice never moves a message later; a better (earlier) time is accepted
  // Asked: 2026-12-15 8:56 PM PT · Source: CHAT-REOPEN-ORDER-BRIEF.md (R1/R3, Break-it: reopen twice)
  // Catches: the second projection of the same message returning a later time, or ignoring a correct earlier one
  it('never moves a message later when it is projected again, but accepts an earlier time', () => {
    const projector = new BackendMessageProjector();
    const id = 'repeat-1';

    expect(project(projector, { id, createdAt: T0 }).createdAt).toBe(T0);
    expect(project(projector, { id, createdAt: REOPEN }).createdAt).toBe(T0);
    expect(project(projector, { id, createdAt: T0 - 5000 }).createdAt).toBe(T0 - 5000);
  });

  // Story: A restored message can be matched to the one Jonathon sent, so the reopened chat does not show it twice
  // Asked: 2026-12-15 8:56 PM PT · Source: CHAT-REOPEN-ORDER-BRIEF.md (R1; R5 post-reopen sends)
  // Catches: the input identity being dropped from the projected message so restore cannot dedupe it
  it('carries the send identity onto the projected user message', () => {
    const message = project(new BackendMessageProjector(), {
      id: 'sent-1', createdAt: T0, metadata: { inputProducerId: 'input-1', sendId: 'send-1', secret: 'dropped' },
    });

    expect(message.metadata).toEqual({ inputProducerId: 'input-1', sendId: 'send-1' });
  });
});

describe('decision cards delivered after a reopen carry the time the decision was asked', () => {
  const question = (createdAt: number | undefined): DecisionRecord => ({
    id: 'q-1', kind: 'question', conversationId: 'chat-1', channel: 'sulla-desktop', title: 'Pick one', createdAt,
    expiresAt: REOPEN + 3_600_000, status: 'pending', attention: 'active', questions: [{ question: 'Pick?', options: [{ label: 'A' }] }],
  } as unknown as DecisionRecord);
  const target = { channel: 'sulla-desktop', threadId: 'chat-1' };

  async function delivered(card: DecisionChatCard) {
    const sent: any[] = [];
    const writer = new DecisionChatCardWriter(
      { undelivered: async() => [], markDelivered: async() => true, recordFailedAttempt: async() => undefined },
      async() => ({ send: async(_channel: string, message: unknown) => { sent.push(message); return true } }),
      () => REOPEN,
    );
    expect(await writer.deliver(card)).toBe(true);
    return sent[0];
  }

  // Story: A question card replayed after sleep or restart lands where it was asked, not at the reopen time
  // Asked: 2026-12-15 8:56 PM PT · Source: CHAT-REOPEN-ORDER-BRIEF.md (R4/R6)
  // Catches: a replayed card being stamped with the delivery time, which sorts it below every later message
  it('stamps the wire message with the decision time, and with now only when the decision has none', async() => {
    const composer = new DecisionChatCardComposer();

    const withTime = await delivered(composer.compose(question(T0 + 2000), target));
    expect(withTime.timestamp).toBe(T0 + 2000);
    expect(withTime.data).toMatchObject({ kind: 'tool_question', timestamp: T0 + 2000, createdAt: T0 + 2000 });

    for (const unusable of [undefined, 0, Number.NaN]) {
      const fallback = await delivered(composer.compose(question(unusable), target));
      expect(fallback.timestamp).toBe(REOPEN);
    }
  });

  // Story: Cards still waiting for Jonathon are replayed in the order and at the time they were asked
  // Asked: 2026-12-15 8:56 PM PT · Source: CHAT-REOPEN-ORDER-BRIEF.md (R4, R6)
  // Catches: the outbox losing the decision's own time (or using the outbox insert time) when it replays a card
  it('replays undelivered cards with the decision time from the decision inbox', async() => {
    const pg = new PGlite();
    try {
      await pg.exec(`
        CREATE TABLE human_decisions (id TEXT PRIMARY KEY, record JSONB NOT NULL);
        CREATE TABLE decision_chat_cards (
          decision_id TEXT PRIMARY KEY, channel TEXT NOT NULL, thread_id TEXT NOT NULL, kind TEXT NOT NULL, card JSONB NOT NULL,
          delivered_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
      `);
      const insert = async(id: string, decisionCreatedAt: unknown, outboxCreatedAt: number) => {
        await pg.query('INSERT INTO human_decisions (id, record) VALUES ($1, $2::jsonb)', [id, JSON.stringify(decisionCreatedAt === null ? {} : { createdAt: decisionCreatedAt })]);
        await pg.query(
          `INSERT INTO decision_chat_cards (decision_id, channel, thread_id, kind, card, created_at)
           VALUES ($1, 'sulla-desktop', 'chat-1', 'tool_question', '{}'::jsonb, to_timestamp($2::double precision / 1000.0))`, [id, outboxCreatedAt]);
      };
      await insert('with-decision-time', T0 + 2000, REOPEN);
      await insert('without-decision-time', null, T0 + 3000);
      await insert('with-zero-decision-time', 0, T0 + 4000);
      await insert('with-negative-decision-time', -500, T0 + 5000);
      await insert('with-string-decision-time', 'not-a-number', T0 + 6000);
      const outbox = new DecisionChatCardOutboxRepository({ query: async<T>(sql: string, params?: unknown[]) => (await pg.query(sql, params as any[])).rows as T[] });

      const cards = await outbox.undelivered('chat-1');

      expect(Object.fromEntries(cards.map(card => [card.decisionId, card.createdAt]))).toEqual({
        'with-decision-time': T0 + 2000,
        'without-decision-time': T0 + 3000,
        'with-zero-decision-time': T0 + 4000,
        'with-negative-decision-time': T0 + 5000,
        'with-string-decision-time': T0 + 6000,
      });
    } finally {
      await pg.close();
    }
  });
});
