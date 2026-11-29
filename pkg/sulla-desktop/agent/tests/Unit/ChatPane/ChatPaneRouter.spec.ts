// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';

import { ChatPaneTestDesk } from './ChatPaneTestDesk';

const report = { kind: 'file' as const, fileId: 'file-1', path: 'Projects/demo/report.html', name: 'report.html' };

describe('ChatPaneRouter root-chat routing', () => {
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

  it('coalesces two concurrent identical requests into one event', async() => {
    // risk: duplicate items — two agents showing the same item at the same moment must produce one pane event.
    const desk = new ChatPaneTestDesk();
    const root = desk.openChat('tab-root', 'thread-root');
    desk.delegate('thread-worker-a', 'thread-root');
    desk.delegate('thread-worker-b', 'thread-root');

    const [first, second] = await Promise.all([
      desk.router.show({ callerThreadId: 'thread-worker-a', scope: 'ancestry', item: report }),
      desk.router.show({ callerThreadId: 'thread-worker-b', scope: 'ancestry', item: report }),
    ]);

    expect(root.sent).toHaveLength(1);
    expect(first.status).toBe('shown');
    expect(second.status).toBe('shown');
    expect([first, second].map(result => (result as any).requestId)).toEqual(['request-1', 'request-1']);
    expect([first, second].filter(result => (result as any).deduplicated)).toHaveLength(1);
  });

  it('shows the same item again once the dedupe window has passed, and different items immediately', async() => {
    // risk: data accuracy — dedupe must not swallow a genuinely new show request.
    const desk = new ChatPaneTestDesk();
    const root = desk.openChat('tab-root', 'thread-root');

    await desk.router.show({ callerThreadId: 'thread-root', scope: 'ancestry', item: report });
    await desk.router.show({ callerThreadId: 'thread-root', scope: 'ancestry', item: { ...report, fileId: 'file-2' } });
    desk.clock += 2_001;
    await desk.router.show({ callerThreadId: 'thread-root', scope: 'ancestry', item: report });

    expect(root.sent.map(entry => (entry.payload.item as any).fileId)).toEqual(['file-1', 'file-2', 'file-1']);
  });

  it('stops climbing on an ancestry cycle instead of hanging', async() => {
    // risk: reliability — corrupt job ancestry must not loop forever.
    const desk = new ChatPaneTestDesk();
    desk.delegate('thread-a', 'thread-b');
    desk.delegate('thread-b', 'thread-a');

    const result = await desk.router.show({ callerThreadId: 'thread-a', scope: 'ancestry', item: report });

    expect(result).toMatchObject({ status: 'recorded_not_visible', threadId: 'thread-b' });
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
