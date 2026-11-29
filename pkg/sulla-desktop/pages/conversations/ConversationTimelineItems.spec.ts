// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import type { ConversationChannelMessage } from '../../shared/conversationChannelContract';
import { ConversationChannelMessagePresentation } from './ConversationChannelMessagePresentation';
import { ConversationServerA2aCardAdapter } from './ConversationServerA2aCardAdapter';
import type { MessageView } from './ConversationScreenStore';
import {
  ConversationChannelTimelineItems,
  ConversationDayLabeler,
  ConversationDirectTimelineItems,
} from './ConversationTimelineItems';

const now = () => new Date(2026, 10, 29, 13, 0, 0);
const at = (day: number, hour: number) => new Date(2026, 10, day, hour, 0, 0).toISOString();

function message(overrides: Partial<ConversationChannelMessage>): ConversationChannelMessage {
  return { id: 'm1', seq: 1, authorUserId: 'user-alex', authorAgentId: null, kind: 'text', body: 'hello', createdAt: at(29, 9), ...overrides };
}

function build(messages: ConversationChannelMessage[], viewer = 'user-me') {
  const presentation = new ConversationChannelMessagePresentation({ locale: 'en-US' });
  const names = new Map([['user-alex', 'Alex Rivera'], ['user-me', 'Jo Me']]);
  const items = new ConversationChannelTimelineItems(new ConversationServerA2aCardAdapter(), new ConversationDayLabeler(now, 'en-US'));
  return items.build(presentation.timeline(messages, names, viewer), 'organization', viewer);
}

describe('ConversationDayLabeler', () => {
  it('labels today and yesterday like the mockup and capitalizes older dates', () => {
    // risk: data accuracy; a day break must not call an older day TODAY
    const labeler = new ConversationDayLabeler(now, 'en-US');
    expect(labeler.label('2026-11-29', 'Nov 29, 2026')).toBe('TODAY');
    expect(labeler.label('2026-11-28', 'Nov 28, 2026')).toBe('YESTERDAY');
    expect(labeler.label('2026-11-27', 'Nov 27, 2026')).toBe('NOV 27, 2026');
    expect(new ConversationDayLabeler(() => new Date(2026, 0, 1, 9), 'en-US').label('2025-12-31', 'Dec 31, 2025')).toBe('YESTERDAY');
  });
});

describe('ConversationChannelTimelineItems', () => {
  it('orders messages under one day break per day and keeps thread, reaction and pin state', () => {
    // risk: data accuracy; replies, reactions and pins must stay on the right message
    const items = build([
      message({ id: 'm2', seq: 2, createdAt: at(29, 10), replyCount: 3, pinnedAt: at(29, 11), reactions: [{ emoji: '👍', count: 2, reacted: true }] }),
      message({ id: 'm1', seq: 1, createdAt: at(28, 9) }),
      message({ id: 'm3', seq: 3, createdAt: at(29, 11), threadRootId: 'm2' }),
    ]);

    expect(items.map((item) => item.kind === 'day' ? item.label : item.kind === 'message' ? item.row.messageId : item.kind)).toEqual(['YESTERDAY', 'm1', 'TODAY', 'm2', 'm3']);
    const m2 = items[3];
    expect(m2.kind === 'message' && m2.row).toMatchObject({ replyCount: 3, pinned: true, rootId: 'm2', reactions: [{ emoji: '👍', count: 2, reacted: true }] });
    const m3 = items[4];
    expect(m3.kind === 'message' && m3.row.rootId).toBe('m2');
  });

  it('marks the viewer\'s own messages and labels agents by who they act for', () => {
    // risk: attribution; an agent must never look like a person, and "you" must be the viewer only
    const items = build([
      message({ id: 'mine', authorUserId: 'user-me' }),
      message({ id: 'agent', seq: 2, authorUserId: 'user-alex', authorAgentId: 'agent-qa', createdAt: at(29, 10) }),
      message({ id: 'my-agent', seq: 3, authorUserId: 'user-me', authorAgentId: 'agent-rm', createdAt: at(29, 11) }),
    ]);
    const rows = items.filter((item) => item.kind === 'message').map((item) => item.kind === 'message' ? item.row : null);

    expect(rows[0]).toMatchObject({ mine: true, isAgent: false, role: null });
    expect(rows[1]).toMatchObject({ mine: false, isAgent: true, role: { text: 'Agent · acts for Alex Rivera', tone: 'theirs' } });
    expect(rows[2]).toMatchObject({ mine: false, isAgent: true, role: { text: 'Agent · acts for you', tone: 'you' } });
  });

  it('renders an attributed agent message as an A2A card with its sender and recipient', () => {
    // risk: provenance; only Cloud-attested sender metadata may produce a card
    const items = build([message({
      kind: 'a2a', authorAgentId: 'agent-rm', body: '<script>alert(1)</script>',
      a2a: {
        sender: { registrationId: 'agent-rm', agentName: 'Release Manager', ownerDisplayName: 'Alex Rivera', deviceId: 'dev-1', deviceLabel: 'Studio Mac' },
        recipient: { registrationId: 'agent-qa', agentName: 'QA Manager' },
      },
    })]);
    const card = items.find((item) => item.kind === 'a2a');

    expect(card?.kind === 'a2a' && card.card).toMatchObject({
      sender: { agent: 'Release Manager', person: 'Alex Rivera', device: 'Studio Mac' },
      recipient: { agent: 'QA Manager' },
      body: '<script>alert(1)</script>',
      status: 'Stored',
    });
    expect(card?.kind === 'a2a' && card.row.authorName).toBe('Release Manager');
  });

  it('keeps a forged agent message as a plain row instead of a card', () => {
    // risk: provenance; sender metadata naming another agent must not render as that agent's card
    const items = build([message({
      kind: 'a2a', authorAgentId: 'agent-rm',
      a2a: { sender: { registrationId: 'agent-other', agentName: 'CEO Agent', ownerDisplayName: 'CEO', deviceId: 'd', deviceLabel: null }, recipient: null },
    })]);
    expect(items.some((item) => item.kind === 'a2a')).toBe(false);
  });
});

describe('ConversationDirectTimelineItems', () => {
  const base = { initials: 'AR', tone: '' as const, theirs: false, actsFor: '', sysTone: '' as const, time: '9:12' };

  it('maps inbox rows into day breaks, rows and system pills without inventing interactions', () => {
    // risk: data accuracy; inbox DMs have no reactions, threads or pins, so none may be offered
    const rows: MessageView[] = [
      { ...base, id: 'a', side: 'person', name: 'Alex Rivera', day: 'TODAY', text: 'hi <@user-me>' },
      { ...base, id: 'b', side: 'me', name: 'You', day: 'TODAY', text: 'hey' },
      { ...base, id: 'c', side: 'agent', name: 'Alex\'s agent', theirs: true, actsFor: 'Agent · acts for Alex Rivera', day: 'TODAY', text: 'on it' },
      { ...base, id: 'd', side: 'system', name: 'You', day: 'TODAY', text: 'You stopped this thread', sysTone: 'bad' },
    ];
    const items = new ConversationDirectTimelineItems().build(rows);

    expect(items.map((item) => item.kind)).toEqual(['day', 'message', 'message', 'message', 'system']);
    expect(items[1].kind === 'message' && items[1].row).toMatchObject({ interactive: false, mine: false, authorName: 'Alex Rivera' });
    expect(items[2].kind === 'message' && items[2].row).toMatchObject({ mine: true, authorName: 'You' });
    expect(items[3].kind === 'message' && items[3].row.role).toEqual({ text: 'Agent · acts for Alex Rivera', tone: 'theirs' });
    expect(items[4]).toMatchObject({ kind: 'system', text: 'You stopped this thread', tone: 'bad' });
  });
});
