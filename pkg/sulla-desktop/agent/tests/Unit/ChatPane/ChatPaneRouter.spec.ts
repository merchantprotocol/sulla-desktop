// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';

import { ChatPaneTestDesk } from './ChatPaneTestDesk';

const report = { kind: 'file' as const, fileId: 'file-1', path: 'Projects/demo/report.html', name: 'report.html' };

describe('ChatPaneRouter root-chat routing', () => {
  // Story: Jonathon can explicitly reopen a dismissed drawer without OS focus stealing or changing chat tabs
  // Asked: 2027-01-01 · Source: Epic F frozen brief and acceptance criteria
  // Catches: dropping the explicit reopen intent before it reaches the existing chat renderer
  it('forwards explicit reopen intent in the pane event without activating a window or tab', async() => {
    const desk = new ChatPaneTestDesk();
    const root = desk.openChat('tab-root', 'thread-root');
    const result = await desk.router.show({ callerThreadId: 'thread-root', scope: 'own-thread', item: report, reopenIfClosed: true });
    expect(result.status).toBe('shown');
    expect(root.sent[0].payload.reopenIfClosed).toBe(true);
    desk.expectNothingActivated(expect);
  });

  it('delivers a hidden sub-agent request only to its root chat window and activates nothing', async() => {
    // risk: isolation/focus — a hidden worker must land in its own root chat, never another open chat, and never steal focus.
    const desk = new ChatPaneTestDesk();
    const root = desk.openChat('tab-root', 'thread-root');
    const other = desk.openChat('tab-other', 'thread-other');
    desk.delegate('thread-worker', 'thread-manager');
    desk.delegate('thread-manager', 'thread-root');

    const result = await desk.router.show({ callerThreadId: 'thread-worker', scope: 'ancestry', item: report, toolCallId: 'call-1' });

    expect(result).toMatchObject({ status: 'shown', threadId: 'thread-root', tabIds: ['tab-root'] });
    expect(root.sent).toEqual([{
      channel: 'chat-pane:show',
      payload: { requestId: 'request-1', threadId: 'thread-root', item: report, origin: 'agent', toolCallId: 'call-1', shownAt: '2026-11-29T18:00:00.000Z' },
    }]);
    expect(other.sent).toEqual([]);
    desk.expectNothingActivated(expect);
  });

  it('shows a visible chat its own request even when an unrelated chat is also open', async() => {
    // risk: isolation — a direct chat must receive its own item, not another tab's.
    const desk = new ChatPaneTestDesk();
    const mine = desk.openChat('tab-a', 'thread-a');
    const theirs = desk.openChat('tab-b', 'thread-b');

    const result = await desk.router.show({ callerThreadId: 'thread-b', scope: 'ancestry', item: report });

    expect(result).toMatchObject({ status: 'shown', threadId: 'thread-b', tabIds: ['tab-b'] });
    expect(theirs.sent).toHaveLength(1);
    expect(mine.sent).toHaveLength(0);
  });

  it('finds a visible agent-owned chat tab by its descriptor thread', async() => {
    // risk: isolation — tab-visible agent chats have no history row yet and must still receive their own pane items.
    const desk = new ChatPaneTestDesk();
    const lead = desk.openAgentChat('tab-lead', 'thread-lead');
    desk.openChat('tab-root', 'thread-root');
    desk.delegate('thread-lead', 'thread-root');

    const result = await desk.router.show({ callerThreadId: 'thread-lead', scope: 'ancestry', item: report });

    expect(result).toMatchObject({ status: 'shown', threadId: 'thread-lead' });
    expect(lead.sent).toHaveLength(1);
  });

  it('returns recorded_not_visible and sends nothing when the root chat is not open anywhere', async() => {
    // risk: focus — a chat that isn't on screen must not be opened, created or brought forward.
    const desk = new ChatPaneTestDesk();
    const unrelated = desk.openChat('tab-other', 'thread-other');
    desk.delegate('thread-worker', 'thread-root');

    const result = await desk.router.show({ callerThreadId: 'thread-worker', scope: 'ancestry', item: report });

    expect(result).toMatchObject({ status: 'recorded_not_visible', threadId: 'thread-root' });
    expect(desk.allEvents()).toEqual([]);
    expect(unrelated.sent).toEqual([]);
    desk.expectNothingActivated(expect);
  });

  it('own-thread scope never climbs to a parent chat', async() => {
    // risk: isolation — thread-scoped artifacts must not be pushed into a parent chat that cannot load them.
    const desk = new ChatPaneTestDesk();
    const parent = desk.openChat('tab-root', 'thread-root');
    desk.delegate('thread-worker', 'thread-root');

    const result = await desk.router.show({ callerThreadId: 'thread-worker', scope: 'own-thread', item: { kind: 'artifact', artifactId: 'artifact-1' } });

    expect(result).toMatchObject({ status: 'recorded_not_visible', threadId: 'thread-worker' });
    expect(parent.sent).toEqual([]);
  });

  it('skips a tab renderer that has been destroyed', async() => {
    // risk: reliability — a closed tab must not count as showing the item.
    const desk = new ChatPaneTestDesk();
    const root = desk.openChat('tab-root', 'thread-root');
    root.destroyed = true;

    const result = await desk.router.show({ callerThreadId: 'thread-root', scope: 'ancestry', item: report });

    expect(result.status).toBe('recorded_not_visible');
    expect(root.contents.send).not.toHaveBeenCalled();
  });

  it('logs a shown URL by origin only, never its path or query string', async() => {
    // risk: secrets — tokens in a URL query must not reach logs.
    const desk = new ChatPaneTestDesk();
    desk.openChat('tab-root', 'thread-root');

    await desk.router.show({ callerThreadId: 'thread-root', scope: 'ancestry', item: { kind: 'url', url: 'https://example.com/private/path?token=s3cr3t#frag' } });

    expect(desk.logs.join('\n')).toContain('origin=https://example.com');
    expect(desk.logs.join('\n')).not.toMatch(/s3cr3t|private|frag/);
  });
});

describe('ChatPaneRouter targeting: own chat, otherwise only the proven root', () => {
  // Every lead/root visibility combination for a hidden worker -> lead -> root chain.
  it.each([
    { lead: false, root: false, expected: { status: 'recorded_not_visible', threadId: 'thread-root' }, receives: [] as string[] },
    { lead: false, root: true, expected: { status: 'shown', threadId: 'thread-root' }, receives: ['tab-root'] },
    { lead: true, root: false, expected: { status: 'recorded_not_visible', threadId: 'thread-root' }, receives: [] as string[] },
    { lead: true, root: true, expected: { status: 'shown', threadId: 'thread-root' }, receives: ['tab-root'] },
  ])('hidden worker with lead open=$lead, root open=$root never lands in the lead', async({ lead, root, expected, receives }) => {
    // risk: isolation — a visible intermediate lead chat must never receive a hidden worker's item; only the root may.
    const desk = new ChatPaneTestDesk();
    const leadTab = lead ? desk.openAgentChat('tab-lead', 'thread-lead') : undefined;
    const rootTab = root ? desk.openChat('tab-root', 'thread-root') : undefined;
    desk.delegate('thread-worker', 'thread-lead');
    desk.delegate('thread-lead', 'thread-root');

    const result = await desk.router.show({ callerThreadId: 'thread-worker', scope: 'ancestry', item: report });

    expect(result).toMatchObject(expected);
    expect(leadTab?.sent ?? []).toEqual([]);
    expect(desk.tabs.filter(tab => tab.sent.length > 0).map(tab => tab.tabId)).toEqual(receives);
    if (rootTab && receives.length) expect(rootTab.sent[0].payload.threadId).toBe('thread-root');
    desk.expectNothingActivated(expect);
  });

  it.each([
    { root: false, receives: ['tab-worker'] },
    { root: true, receives: ['tab-worker'] },
  ])('a worker whose own chat is open as a tab gets it in its own chat only (root open=$root)', async({ root, receives }) => {
    // risk: isolation — the caller's own visible chat wins and nothing is duplicated into the root.
    const desk = new ChatPaneTestDesk();
    desk.openAgentChat('tab-worker', 'thread-worker');
    desk.openAgentChat('tab-lead', 'thread-lead');
    if (root) desk.openChat('tab-root', 'thread-root');
    desk.delegate('thread-worker', 'thread-lead');
    desk.delegate('thread-lead', 'thread-root');

    const result = await desk.router.show({ callerThreadId: 'thread-worker', scope: 'ancestry', item: report });

    expect(result).toMatchObject({ status: 'shown', threadId: 'thread-worker', tabIds: ['tab-worker'] });
    expect(desk.tabs.filter(tab => tab.sent.length > 0).map(tab => tab.tabId)).toEqual(receives);
  });

  it('fails closed on an ancestry cycle: rejected, nothing sent, cause logged', async() => {
    // risk: isolation — corrupt ancestry must not pick a partial node as the root (or hang).
    const desk = new ChatPaneTestDesk();
    const a = desk.openChat('tab-a', 'thread-a');
    const b = desk.openChat('tab-b', 'thread-b');
    desk.delegate('thread-worker', 'thread-a');
    desk.delegate('thread-a', 'thread-b');
    desk.delegate('thread-b', 'thread-a');

    const result = await desk.router.show({ callerThreadId: 'thread-worker', scope: 'ancestry', item: report });

    expect(result).toMatchObject({ status: 'rejected', reason: 'target-unresolved' });
    expect(a.sent).toEqual([]);
    expect(b.sent).toEqual([]);
    expect(desk.logs.join('\n')).toContain('cause=cycle');
  });

  it('fails closed when a parent lookup errors instead of treating the last node read as root', async() => {
    // risk: isolation — a job-store error part way up must not deliver to the visible lead.
    const desk = new ChatPaneTestDesk();
    const lead = desk.openAgentChat('tab-lead', 'thread-lead');
    const root = desk.openChat('tab-root', 'thread-root');
    desk.delegate('thread-worker', 'thread-lead');
    desk.delegate('thread-lead', 'thread-root');
    desk.brokenLookups.add('thread-lead');

    const result = await desk.router.show({ callerThreadId: 'thread-worker', scope: 'ancestry', item: report });

    expect(result).toMatchObject({ status: 'rejected', reason: 'target-unresolved' });
    expect(lead.sent).toEqual([]);
    expect(root.sent).toEqual([]);
    expect(desk.logs.join('\n')).toContain('cause=lookup-failed');
  });

  it('fails closed when the ancestry is deeper than the walk allows', async() => {
    // risk: isolation — a truncated walk must not deliver to whatever chat it stopped at.
    const desk = new ChatPaneTestDesk();
    const stoppedAt = desk.openChat('tab-16', 'thread-16');
    const realRoot = desk.openChat('tab-20', 'thread-20');
    for (let i = 0; i < 20; i++) desk.delegate(`thread-${ i }`, `thread-${ i + 1 }`);

    const result = await desk.router.show({ callerThreadId: 'thread-0', scope: 'ancestry', item: report });

    expect(result).toMatchObject({ status: 'rejected', reason: 'target-unresolved' });
    expect(stoppedAt.sent).toEqual([]);
    expect(realRoot.sent).toEqual([]);
    expect(desk.logs.join('\n')).toContain('cause=too-deep');
  });

  it('treats a parent with no job record as the root (the human\'s chat) and delivers there', async() => {
    // risk: routing — a missing parent record is the top of the chain, not an error.
    const desk = new ChatPaneTestDesk();
    const root = desk.openChat('tab-root', 'thread-root');
    desk.delegate('thread-worker', 'thread-root');

    const result = await desk.router.show({ callerThreadId: 'thread-worker', scope: 'ancestry', item: report });

    expect(result).toMatchObject({ status: 'shown', threadId: 'thread-root' });
    expect(root.sent).toHaveLength(1);
  });

  it('fails closed when tab threads cannot be read, rather than guessing the caller is not open', async() => {
    // risk: isolation — a history lookup error must not reroute the item to the root chat.
    const desk = new ChatPaneTestDesk();
    const mine = desk.openChat('tab-worker', 'thread-worker');
    const root = desk.openAgentChat('tab-root', 'thread-root');
    desk.delegate('thread-worker', 'thread-root');
    desk.historyFails = true;

    const result = await desk.router.show({ callerThreadId: 'thread-worker', scope: 'ancestry', item: report });

    expect(result).toMatchObject({ status: 'rejected', reason: 'target-unresolved' });
    expect(mine.sent).toEqual([]);
    expect(root.sent).toEqual([]);
    expect(desk.logs.join('\n')).toContain('cause=tab-lookup-failed');
  });
});

describe('ChatPaneRouter dedupe: concurrent duplicates only', () => {
  // Story: Jonathon's explicit reopen must not be swallowed by a simultaneous passive update for the same item
  // Asked: 2027-01-01 · Source: Epic F frozen brief and acceptance criteria
  // Catches: coalescing passive and explicit reopen requests into one delivery and losing one user's requested outcome
  it('keeps concurrent passive and explicit reopen requests separate', async() => {
    const desk = new ChatPaneTestDesk();
    const root = desk.openChat('tab-root', 'thread-root');
    const [passive, explicit] = await Promise.all([
      desk.router.show({ callerThreadId: 'thread-root', scope: 'own-thread', item: report }),
      desk.router.show({ callerThreadId: 'thread-root', scope: 'own-thread', item: report, reopenIfClosed: true }),
    ]);
    expect(root.sent).toHaveLength(2);
    expect(root.sent.map(event => event.payload.reopenIfClosed ?? false).sort()).toEqual([false, true]);
    expect((passive as any).deduplicated).toBe(false);
    expect((explicit as any).deduplicated).toBe(false);
  });

  it('coalesces concurrent identical requests into one event and keeps nothing afterwards', async() => {
    // risk: duplicate items — the same request fired twice at once must produce one pane event, with bounded memory.
    const desk = new ChatPaneTestDesk();
    const root = desk.openChat('tab-root', 'thread-root');
    desk.delegate('thread-worker', 'thread-root');

    const results = await Promise.all([1, 2, 3].map(() => desk.router.show({ callerThreadId: 'thread-worker', scope: 'ancestry', item: report })));

    expect(root.sent).toHaveLength(1);
    expect(results.map(result => (result as any).requestId)).toEqual(['request-1', 'request-1', 'request-1']);
    expect(results.filter(result => (result as any).deduplicated)).toHaveLength(2);
    expect(desk.router.inFlightCount).toBe(0);
  });

  it('re-showing the same item right after a completed show produces a new event', async() => {
    // risk: data accuracy — an agent re-show (e.g. after the human closed the pane) must not be swallowed.
    const desk = new ChatPaneTestDesk();
    const root = desk.openChat('tab-root', 'thread-root');

    const first = await desk.router.show({ callerThreadId: 'thread-root', scope: 'ancestry', item: report });
    const second = await desk.router.show({ callerThreadId: 'thread-root', scope: 'ancestry', item: report });

    expect(root.sent.map(entry => entry.payload.requestId)).toEqual(['request-1', 'request-2']);
    expect([first, second].map(result => (result as any).deduplicated)).toEqual([false, false]);
  });

  it('a retry after the root chat becomes visible delivers instead of replaying recorded_not_visible', async() => {
    // risk: data accuracy — a stale "not visible" result must not suppress delivery once the chat is open.
    const desk = new ChatPaneTestDesk();
    desk.delegate('thread-worker', 'thread-root');

    const before = await desk.router.show({ callerThreadId: 'thread-worker', scope: 'ancestry', item: report });
    const root = desk.openChat('tab-root', 'thread-root');
    const after = await desk.router.show({ callerThreadId: 'thread-worker', scope: 'ancestry', item: report });

    expect(before.status).toBe('recorded_not_visible');
    expect(after).toMatchObject({ status: 'shown', threadId: 'thread-root', deduplicated: false });
    expect(root.sent).toHaveLength(1);
  });

  it('stops coalescing past the in-flight cap instead of growing without bound', async() => {
    // risk: memory — a burst of distinct requests must not be retained beyond the cap.
    const desk = new ChatPaneTestDesk();
    const root = desk.openChat('tab-root', 'thread-root');
    const capped = desk.buildRouter({ maxInFlight: 2 });

    const pending = [1, 2, 3, 4].map(n => capped.show({ callerThreadId: 'thread-root', scope: 'ancestry', item: { ...report, fileId: `file-${ n }` } }));
    expect(capped.inFlightCount).toBe(2);
    await Promise.all(pending);

    expect(root.sent).toHaveLength(4);
    expect(capped.inFlightCount).toBe(0);
  });
});
