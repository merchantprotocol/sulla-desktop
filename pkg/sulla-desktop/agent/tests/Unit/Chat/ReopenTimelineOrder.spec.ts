// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
//
// Epic D Round 2 — a reopened chat keeps its timeline. These specs drive the renderer's real merge entry points
// (CanonicalThreadReconciler, the shared timestamp policy, the pane-chip hydrator, the approval projector and the
// browser-card projection) with a chat that has user messages, an agent reply, an answered question card, an
// approval card, an inline file card and a pane chip. Every fixture is synthetic.
import { describe, expect, it, vi } from 'vitest';

vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: { invoke: vi.fn(() => Promise.resolve()), on: vi.fn(), removeListener: vi.fn() } }));

import { CanonicalThreadReconciler } from '@pkg/pages/chat/models/CanonicalThreadReconciler';
import { ApprovalTranscriptProjector } from '@pkg/pages/chat/services/ApprovalTranscriptProjector';
import { InlineBrowserCardExpansionState, InlineBrowserTranscriptProjection } from '@pkg/pages/chat/services/browser/InlineBrowserTranscriptProjection';
import { asMessageId } from '@pkg/pages/chat/types/chat';
import { ChatPaneReferenceHydrator } from '@pkg/shared/chatPaneReference';
import { LiveThreadStateMerge } from '@pkg/shared/LiveThreadStateMerge';
import { MessageTimestampPolicy, type TimestampedMessageLike } from '@pkg/shared/MessageTimestampPolicy';

const T0 = 1_765_000_000_000; // the original conversation
const REOPEN = T0 + 6 * 3_600_000; // the moment the chat was reopened
const THREAD = 'thread-1';

const at = (seconds: number) => T0 + seconds * 1000;
const ids = (items: readonly { id: unknown }[]) => items.map(item => String(item.id));
const times = (items: readonly { createdAt?: unknown }[]) => items.map(item => item.createdAt);

const user = (id: string, createdAt: number, extra: Record<string, unknown> = {}) =>
  ({ id: asMessageId(id), kind: 'user', text: `text ${ id }`, createdAt, ...extra }) as any;
const reply = (id: string, createdAt: number) => ({ id: asMessageId(id), kind: 'sulla', text: `reply ${ id }`, createdAt }) as any;
const question = (id: string, questionId: string, createdAt: number) =>
  ({ id: asMessageId(id), kind: 'tool_question', questionId, createdAt, status: 'answered', text: 'Which one?' }) as any;
const approval = (id: string, approvalId: string, createdAt: number) =>
  ({ id: asMessageId(id), kind: 'tool_approval', approvalId, createdAt, decision: 'approved', text: 'Run it?' }) as any;
const fileCard = (id: string, createdAt: number) =>
  ({ id: asMessageId(id), kind: 'inline_file_reference', threadId: THREAD, toolCallId: 'call-file', fileId: 'file-1', createdAt }) as any;
const paneChip = (id: string, createdAt: number) =>
  ({ id: asMessageId(id), kind: 'pane_reference', threadId: THREAD, toolCallId: 'call-pane', createdAt }) as any;

/** The chat as Postgres holds it: the order things happened, original timestamps. */
function storedChat() {
  return [
    user('u1', at(0)),
    reply('s1', at(1)),
    question('decision-question-q1', 'q1', at(2)),
    approval('decision-approval-a1', 'a1', at(3)),
    fileCard('file-card-1', at(4)),
    paneChip('pane-ref:thread-1:call-pane', at(5)),
    user('u2', at(6)),
  ];
}

/** The same chat as a reopened tab re-holds it: every card re-stamped with the reopen time and a legacy UI id. */
function reopenedLiveChat() {
  return [
    user('u1', at(0)),
    reply('s1', at(1)),
    question('ws_tool_q1', 'q1', REOPEN),
    approval('ws_tool_a1', 'a1', REOPEN),
    fileCard('file-card-1-live', REOPEN),
    paneChip('pane-ref:thread-1:call-pane', REOPEN),
    user('u2', at(6)),
  ];
}

describe('reopening a chat keeps its timeline (CanonicalThreadReconciler)', () => {
  const reconciler = new CanonicalThreadReconciler();

  // Story: Jonathon reopens a chat after sleep and sees every message, question card, decision card and file in the order it happened
  // Asked: 2026-12-15 8:56 PM PT · Source: CHAT-REOPEN-ORDER-BRIEF.md (R1), ACCEPTANCE-chat-reopen-order.md
  // Catches: cards moving to the bottom or duplicating when the reopened tab merges with the stored chat
  it('keeps the original order and one row per card when the live tab holds reopen-stamped copies', () => {
    const result = reconciler.reconcileMessages({ canonical: storedChat(), live: reopenedLiveChat() });

    expect(ids(result.merged)).toEqual([
      'u1', 's1', 'decision-question-q1', 'decision-approval-a1', 'file-card-1', 'pane-ref:thread-1:call-pane', 'u2',
    ]);
    expect(times(result.merged)).toEqual([at(0), at(1), at(2), at(3), at(4), at(5), at(6)]);
  });

  // Story: Jonathon reopens a chat and Sulla does not rewrite his history with the reopen time
  // Asked: 2026-12-15 8:56 PM PT · Source: CHAT-REOPEN-ORDER-BRIEF.md (R1/R3)
  // Catches: reopen-stamped live rows being marked dirty and saved over the stored timestamps in Postgres
  it('does not mark reopen-stamped copies of stored rows dirty', () => {
    const result = reconciler.reconcileMessages({ canonical: storedChat(), live: reopenedLiveChat() });

    expect(result.dirtyToUpsert).toEqual([]);
  });

  // Story: Jonathon sees the same order after reopening a chat twice in a row
  // Asked: 2026-12-15 8:56 PM PT · Source: CHAT-REOPEN-ORDER-BRIEF.md (Break-it: reopen twice quickly)
  // Catches: a second reopen merging the first reopen's output and changing order, ids or times again
  it('gives the same timeline when the merged result is merged again (reopen twice)', () => {
    const first = reconciler.reconcileMessages({ canonical: storedChat(), live: reopenedLiveChat() });
    const second = reconciler.reconcileMessages({ canonical: storedChat(), live: first.merged });

    expect(ids(second.merged)).toEqual(ids(first.merged));
    expect(times(second.merged)).toEqual(times(first.merged));
    expect(second.dirtyToUpsert).toEqual([]);
  });

  // Story: Jonathon sees the same chat order after a full Sulla restart (stored rows only, nothing live)
  // Asked: 2026-12-15 8:56 PM PT · Source: CHAT-REOPEN-ORDER-BRIEF.md (R2)
  // Catches: a restart merge reordering or restamping rows that are already in the right order in Postgres
  it('returns the stored chat unchanged after a restart with no live rows', () => {
    const result = reconciler.reconcileMessages({ canonical: storedChat(), live: [] });

    expect(result.merged).toEqual(storedChat());
    expect(result.dirtyToUpsert).toEqual([]);
  });

  // Story: Jonathon's messages keep the time he sent them, never blank and never the reopen time
  // Asked: 2026-12-15 8:56 PM PT · Source: CHAT-REOPEN-ORDER-BRIEF.md (R3)
  // Catches: a live copy with a missing or zero createdAt (or the reopen time) replacing the stored send time
  it('keeps the stored send time when the live copy is blank, zero or later', () => {
    for (const liveCreatedAt of [undefined, 0, Number.NaN, REOPEN]) {
      const result = reconciler.reconcileMessages({
        canonical: [user('u1', at(0))],
        live: [user('u1', liveCreatedAt as number)],
      });
      expect(times(result.merged)).toEqual([at(0)]);
    }
  });

  // Story: Jonathon sends a message right after reopening (even while the restore is still loading) and it lands after the existing chat
  // Asked: 2026-12-15 8:56 PM PT · Source: CHAT-REOPEN-ORDER-BRIEF.md (R5)
  // Catches: a post-reopen message being dropped, placed above older cards, or not queued for saving
  it('puts a message sent after reopening at the end and queues only it for saving', () => {
    const sentAfter = user('u3', REOPEN + 1000, { text: 'sent right after reopening' });
    const result = reconciler.reconcileMessages({
      canonical: storedChat(),
      live: [...reopenedLiveChat(), sentAfter],
    });

    expect(ids(result.merged).at(-1)).toBe('u3');
    expect(ids(result.merged)).toHaveLength(8);
    expect(ids(result.dirtyToUpsert)).toEqual(['u3']);
  });

  // Story: Jonathon opens a long chat and older live-only leftovers do not land at the bottom of the newest page
  // Asked: 2026-12-15 8:56 PM PT · Source: CHAT-REOPEN-ORDER-BRIEF.md (Break-it: long chat with paged history)
  // Catches: a pre-page live row being appended to the tail of a bounded newest page
  it('drops a live row older than the loaded page instead of appending it to the tail', () => {
    const newestPage = storedChat().slice(3);
    const stalePrePage = user('old0', at(-100));
    const result = reconciler.reconcileMessages({
      canonical: newestPage,
      live: [stalePrePage, ...newestPage],
      page: { hasMore: true, cursor: 'older' },
    });

    expect(ids(result.merged)).not.toContain('old0');
    expect(ids(result.merged)).toEqual(ids(newestPage));
  });

  // Story: Jonathon scrolls up a long chat and the older cards appear above, in order, without a second copy at the tail
  // Asked: 2026-12-15 8:56 PM PT · Source: CHAT-REOPEN-ORDER-BRIEF.md (Break-it: paged history keeps cards interleaved)
  // Catches: an older-page card duplicating a re-stamped tail copy, or the tail copy keeping the reopen time
  it('prepends an older page and removes the re-stamped tail copy of a card it contains', () => {
    const older = [user('o1', at(-30)), question('decision-question-q0', 'q0', at(-20)), reply('o3', at(-10))];
    const tailCopyOfOlderCard = question('ws_tool_q0', 'q0', REOPEN);
    const current = [tailCopyOfOlderCard, user('u1', at(0)), reply('s1', at(1))];

    const result = reconciler.reconcilePrependOlder(older, current);

    expect(ids([...result.prefixed, ...result.filteredCurrent])).toEqual(['o1', 'decision-question-q0', 'o3', 'u1', 's1']);
    expect(result.replacedTailIds.map(String)).toEqual(['ws_tool_q0']);
    expect(times(result.filteredCurrent)).toEqual([at(0), at(1)]);
  });

  // Story: Jonathon's already-resolved approval and question cards never revert to pending when a reopened tab replays stale pending copies
  // Asked: 2026-12-15 8:56 PM PT · Source: CHAT-REOPEN-ORDER-BRIEF.md (R4, Break-it; PR #4094 Must-Fix 1)
  // Catches: stale pending or missing-state live cards (same id or legacy ws_tool_* id) overwriting resolved durable cards or marking them dirty
  it('keeps resolved approval and question cards over stale pending live copies without marking them dirty', () => {
    const canonical = [
      user('u1', at(0)),
      { id: asMessageId('decision-approval-a1'), kind: 'tool_approval', approvalId: 'a1', createdAt: at(1), decision: 'approved', reason: 'ok', resolvedAt: at(2), text: 'Run it?' } as any,
      { id: asMessageId('decision-approval-a2'), kind: 'tool_approval', approvalId: 'a2', createdAt: at(2), decision: 'denied', text: 'Delete it?' } as any,
      { id: asMessageId('decision-approval-a3'), kind: 'tool_approval', approvalId: 'a3', createdAt: at(3), decision: 'timed_out', text: 'Timeout?' } as any,
      { id: asMessageId('decision-question-q1'), kind: 'tool_question', questionId: 'q1', createdAt: at(4), status: 'answered', answers: [{ question: 'Pick?', selected: ['A'] }], resolvedAt: at(5), text: 'Pick?' } as any,
      { id: asMessageId('decision-question-q2'), kind: 'tool_question', questionId: 'q2', createdAt: at(5), status: 'timed_out', text: 'Expired?' } as any,
      { id: asMessageId('decision-approval-a4'), kind: 'tool_approval', approvalId: 'a4', createdAt: at(6), decision: 'pending', text: 'Newly resolved?' } as any,
    ];
    const live = [
      user('u1', at(0)),
      { id: asMessageId('ws_tool_a1'), kind: 'tool_approval', approvalId: 'a1', createdAt: REOPEN, decision: 'pending', text: 'Run it?' } as any,
      { id: asMessageId('decision-approval-a2'), kind: 'tool_approval', approvalId: 'a2', createdAt: REOPEN, text: 'Delete it?' } as any,
      { id: asMessageId('ws_tool_a3'), kind: 'tool_approval', approvalId: 'a3', createdAt: REOPEN, decision: 'pending', text: 'Timeout?' } as any,
      { id: asMessageId('ws_tool_q1'), kind: 'tool_question', questionId: 'q1', createdAt: REOPEN, status: 'pending', text: 'Pick?' } as any,
      { id: asMessageId('decision-question-q2'), kind: 'tool_question', questionId: 'q2', createdAt: REOPEN, text: 'Expired?' } as any,
      { id: asMessageId('decision-approval-a4'), kind: 'tool_approval', approvalId: 'a4', createdAt: at(6), decision: 'approved', resolvedAt: at(7), text: 'Newly resolved?' } as any,
    ];

    const result = reconciler.reconcileMessages({ canonical, live });

    expect(ids(result.merged)).toEqual([
      'u1', 'decision-approval-a1', 'decision-approval-a2', 'decision-approval-a3',
      'decision-question-q1', 'decision-question-q2', 'decision-approval-a4',
    ]);
    expect(result.merged[1]).toMatchObject({ decision: 'approved', reason: 'ok', resolvedAt: at(2), createdAt: at(1) });
    expect(result.merged[2]).toMatchObject({ decision: 'denied', createdAt: at(2) });
    expect(result.merged[3]).toMatchObject({ decision: 'timed_out', createdAt: at(3) });
    expect(result.merged[4]).toMatchObject({ status: 'answered', answers: [{ question: 'Pick?', selected: ['A'] }], resolvedAt: at(5), createdAt: at(4) });
    expect(result.merged[5]).toMatchObject({ status: 'timed_out', createdAt: at(5) });
    expect(result.merged[6]).toMatchObject({ decision: 'approved', resolvedAt: at(7), createdAt: at(6) });
    expect(ids(result.dirtyToUpsert)).toEqual(['decision-approval-a4']);
    expect(result.idsToDiscardFromDirty.map(String)).toEqual(expect.arrayContaining(['ws_tool_a1', 'ws_tool_a3', 'ws_tool_q1']));
  });

  // Story: Stale pending decision cards left in a local outbox or live cache never win over resolved cards during merge or outbox replay
  // Asked: 2026-12-15 8:56 PM PT · Source: CHAT-REOPEN-ORDER-BRIEF.md (R4, Break-it; PR #4094 Must-Fix 1)
  // Catches: MessageLogicalIdentity disposition tie-breaking letting a pending card beat a resolved one in LiveThreadStateMerge, deduplicateMessages, or reconcileOutbox
  it('prefers resolved decision cards over pending copies across LiveThreadStateMerge, deduplicateMessages and reconcileOutbox', () => {
    const resolvedApproval = { id: asMessageId('decision-approval-a1'), kind: 'tool_approval', approvalId: 'a1', createdAt: at(1), decision: 'approved', text: 'Run?' } as any;
    const pendingApproval = { id: asMessageId('ws_tool_a1'), kind: 'tool_approval', toolApproval: { approvalId: 'a1', decision: 'pending' }, createdAt: REOPEN, text: 'Run?' } as any;
    const resolvedQuestion = { id: asMessageId('decision-question-q1'), kind: 'tool_question', toolQuestion: { questionId: 'q1', status: 'answered' }, createdAt: at(2), text: 'Which?' } as any;
    const pendingQuestion = { id: asMessageId('ws_tool_q1'), kind: 'tool_question', questionId: 'q1', createdAt: REOPEN, status: 'pending', text: 'Which?' } as any;

    const merged = new LiveThreadStateMerge().list([resolvedApproval, resolvedQuestion], [pendingApproval, pendingQuestion]);
    expect(ids(merged)).toEqual(['decision-approval-a1', 'decision-question-q1']);
    expect(merged[0]).toMatchObject({ decision: 'approved', createdAt: at(1) });
    expect((merged[1] as any).toolQuestion?.status).toBe('answered');

    const deduped = reconciler.deduplicateMessages([resolvedApproval, pendingApproval, resolvedQuestion, pendingQuestion]);
    expect(ids(deduped)).toEqual(['decision-approval-a1', 'decision-question-q1']);
    expect(deduped[0]).toMatchObject({ decision: 'approved' });
    expect((deduped[1] as any).toolQuestion?.status).toBe('answered');

    const outbox = reconciler.reconcileOutbox(
      ['ws_tool_a1', 'ws_tool_q1'],
      [pendingApproval, pendingQuestion],
      [resolvedApproval, resolvedQuestion],
    );
    expect(outbox.dirtyToUpsert).toEqual([]);
    expect(outbox.staleOutboxIds).toEqual(['ws_tool_a1', 'ws_tool_q1']);
  });

  // Story: Jonathon sends a message on a long paged chat before restore completes and a backend reply arrives in Postgres first; his message is not dropped
  // Asked: 2026-12-15 8:56 PM PT · Source: CHAT-REOPEN-ORDER-BRIEF.md (R5, Break-it paged cold restore; PR #4094 Must-Fix 3)
  // Catches: isExcludedPrePage or LiveThreadStateMerge dropping a dirty post-mount send because it precedes the first matched canonical row in live[]
  it('preserves a dirty post-mount send on a paged thread when a backend reply lands first while still dropping pre-page items', () => {
    const olderInPage = user('u-page-start', at(10));
    const dirtySend = user('u-dirty-send', at(15));
    const backendReply = reply('s-backend-reply', at(20));
    const genuinePrePage = user('u-pre-page', at(5));

    const result = reconciler.reconcileMessages({
      canonical: [olderInPage, backendReply],
      live: [genuinePrePage, dirtySend, backendReply],
      page: { hasMore: true, cursor: 'older' },
      existingDirtyIds: ['u-dirty-send', 'u-pre-page'],
    });

    expect(ids(result.merged)).toEqual(['u-page-start', 'u-dirty-send', 's-backend-reply']);
    expect(ids(result.dirtyToUpsert)).toEqual(['u-dirty-send']);
    expect(result.idsToDiscardFromDirty.map(String)).toContain('u-pre-page');

    // When the oldest canonical row has no valid timestamp, protectedLiveIds still protects the dirty send.
    const timelessCanonical = user('u-timeless', 0);
    const timelessBackendReply = reply('s-timeless-reply', 0);
    const timelessDirty = user('u-dirty-timeless', 0);
    const noBoundary = reconciler.reconcileMessages({
      canonical: [timelessCanonical, timelessBackendReply],
      live: [timelessDirty, timelessBackendReply],
      page: { hasMore: true, cursor: 'older' },
      existingDirtyIds: ['u-dirty-timeless'],
    });
    expect(ids(noBoundary.merged)).toContain('u-dirty-timeless');
    expect(ids(noBoundary.dirtyToUpsert)).toContain('u-dirty-timeless');

    // Direct LiveThreadStateMerge boundary check: protectedLiveIds preserves dirty items when oldestCreatedAt is absent,
    // while unprotected pre-page live items before the first matched canonical row are still excluded.
    const directMerge = new LiveThreadStateMerge().list(
      [timelessCanonical, timelessBackendReply],
      [user('u-unprotected-old', 0), timelessDirty, timelessBackendReply],
      undefined,
      { hasMore: true, oldestCreatedAt: undefined, protectedLiveIds: new Set(['u-dirty-timeless']) },
    );
    expect(ids(directMerge)).toContain('u-dirty-timeless');
    expect(ids(directMerge)).not.toContain('u-unprotected-old');
  });
});

describe('message timestamp policy', () => {
  const policy = new MessageTimestampPolicy();

  // Story: Jonathon's original message times survive any later write of a blank, zero or later time
  // Asked: 2026-12-15 8:56 PM PT · Source: CHAT-REOPEN-ORDER-BRIEF.md (R3)
  // Catches: 0, NaN, a missing time or a later reopen time winning over a valid original time
  it('keeps the earliest valid createdAt', () => {
    expect(policy.keepDurableCreatedAt({ createdAt: REOPEN }, { createdAt: T0 }).createdAt).toBe(T0);
    expect(policy.keepDurableCreatedAt({ createdAt: 0 }, { createdAt: T0 }).createdAt).toBe(T0);
    expect(policy.keepDurableCreatedAt({ createdAt: Number.NaN }, { createdAt: T0 }).createdAt).toBe(T0);
    expect(policy.keepDurableCreatedAt<TimestampedMessageLike>({}, { createdAt: T0 }).createdAt).toBe(T0);
    expect(policy.keepDurableCreatedAt({ createdAt: T0 }, { createdAt: REOPEN }).createdAt).toBe(T0);
  });

  // Story: A thinking/streaming line keeps showing how long it really ran after reopen
  // Asked: 2026-12-16 7:27 PM PT · Source: CHAT-REOPEN-ORDER-BRIEF.md (expanded live recurrence, R6)
  // Catches: createdAt moving earlier while startedAt stays at the reopen time, making the elapsed time negative or wrong
  it('pulls startedAt back with createdAt on a thinking row', () => {
    const merged = policy.keepDurableCreatedAt({ kind: 'thinking', createdAt: REOPEN, startedAt: REOPEN }, { createdAt: T0 });

    expect(merged).toMatchObject({ createdAt: T0, startedAt: T0 });
  });

  // Story: A message with a time embedded in its id still sorts at the time it was created if the stored time is lost
  // Asked: 2026-12-16 7:27 PM PT · Source: CHAT-REOPEN-ORDER-BRIEF.md (R3/R6)
  // Catches: a nonsense 13-digit id prefix (or a far-future one) being trusted as a real send time
  it('trusts only a realistic 13-digit id prefix and otherwise falls back', () => {
    const now = T0 + 1000;
    expect(policy.extractIdTime(`user_${ T0 }_abc`, now)).toBe(T0);
    expect(policy.extractIdTime('user_0000000000001_abc', now)).toBeUndefined();
    expect(policy.extractIdTime(`user_${ now + 10 * 60_000 }_abc`, now)).toBeUndefined();
    expect(policy.resolveStableCreatedAt('plain-id', 0, now)).toBe(now);
    expect(policy.resolveStableCreatedAt(`user_${ T0 }_abc`, 0, now + 5000)).toBe(T0);
  });
});

describe('pane chips and file cards keep their original time on a cold load', () => {
  // Story: Jonathon's pane chips keep the time they were shown when the chat is loaded cold from Postgres
  // Asked: 2026-12-16 7:27 PM PT · Source: CHAT-REOPEN-ORDER-BRIEF.md (R6)
  // Catches: a stored chip with no usable time being stamped with Date.now() (the reopen time) and floating to the bottom
  it('never stamps a stored chip with the load time', () => {
    const hydrator = new ChatPaneReferenceHydrator();
    const stored = {
      id: `pane-ref:${ THREAD }:call-pane`,
      kind: 'pane_reference',
      threadId: THREAD,
      toolCallId: 'call-pane',
      status: 'shown',
      item: { kind: 'url', url: 'https://example.com/page' },
    };
    const loadedAt = Date.now();

    const withRowTime = hydrator.chip({ ...stored, createdAt: at(5) });
    const withFallback = hydrator.chip(stored, at(5));
    const withNothing = hydrator.chip(stored);

    expect(withRowTime?.createdAt).toBe(at(5));
    expect(withFallback?.createdAt).toBe(at(5));
    expect(withNothing?.createdAt).toBeLessThan(loadedAt - 1_000_000);
  });

  // Story: Jonathon sees the agent browser card where the browser was opened, not at the bottom
  // Asked: 2026-12-16 7:27 PM PT · Source: CHAT-REOPEN-ORDER-BRIEF.md (R6)
  // Catches: a browser card landing after later messages, or a card with no time being dropped on a cold tab load
  it('places a browser card at its creation time and keeps timeless cards at the end', () => {
    const projection = new InlineBrowserTranscriptProjection();
    const entry = (id: string, createdAt: number) => ({ id, sourceId: id, createdAt, kind: 'activity', label: 'Status', level: 'debug', text: id }) as any;
    const session = (sessionId: string, createdAt: number) => ({
      sessionId, rootThreadId: THREAD, executionThreadId: THREAD, agentId: 'agent-1', url: 'https://example.com/', title: sessionId,
      lastAction: 'Opened page', lastActionAt: createdAt, status: 'acting', placement: 'chat', createdAt,
    }) as any;

    const rows = projection.project(
      [entry('before', at(1)), entry('after', at(9))],
      [session('browser-1', at(5)), session('browser-timeless', 0)],
      THREAD,
      new InlineBrowserCardExpansionState(),
    );

    expect(rows.map(row => row.id)).toEqual(['before', 'inline-browser:browser-1', 'after', 'inline-browser:browser-timeless']);
  });
});

describe('decision cards keep their original place (ApprovalTranscriptProjector)', () => {
  // Story: An answered or open question/approval card stays where it was asked, not at the bottom of the chat
  // Asked: 2026-12-15 8:56 PM PT · Source: CHAT-REOPEN-ORDER-BRIEF.md (R4)
  // Catches: a card re-stamped with the reopen time being sorted after later messages, or a second copy being added
  it('restores a re-stamped card to the decision time without adding a duplicate', () => {
    const projector = new ApprovalTranscriptProjector();
    const messages = [
      user('u1', at(0)),
      question('decision-question-q1', 'q1', REOPEN),
      approval('decision-approval-a1', 'a1', REOPEN),
      user('u2', at(6)),
    ];
    const decisions = [
      { id: 'q1', kind: 'question', status: 'answered', createdAt: at(2), conversationId: THREAD },
      { id: 'a1', kind: 'approval', status: 'approved', createdAt: at(3), conversationId: THREAD },
    ] as any[];

    const projected = projector.project(messages, decisions, THREAD, true);

    expect(ids(projected)).toEqual(['u1', 'decision-question-q1', 'decision-approval-a1', 'u2']);
    expect(times(projected)).toEqual([at(0), at(2), at(3), at(6)]);
  });
});
