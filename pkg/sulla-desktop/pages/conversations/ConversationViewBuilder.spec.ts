// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import type { ConversationMessageData } from './ConversationProjection';
import { ConversationViewBuilder, type DirectoryPerson } from './ConversationViewBuilder';
import { DirectoryPersonNormalizer } from './DirectoryPersonNormalizer';

const people: DirectoryPerson[] = [
  { userId: 'u-me', displayName: 'Ada Lovelace', presence: 'online', agentHostOnline: true, role: 'owner' },
  { userId: 'u-two', displayName: 'Grace Hopper', presence: 'busy', agentHostOnline: false },
  { userId: 'u-three', displayName: 'Alan Turing' },
];
const NOW = new Date(2026, 10, 18, 12, 0, 0);
const builder = new ConversationViewBuilder(people, 'u-me', () => NOW);

function message(overrides: Partial<ConversationMessageData>): ConversationMessageData {
  return { messageId: 'm1', conversationId: 'c1', orgId: 'o1', kind: 'human', from: { userId: 'u-two' }, to: [{ userId: 'u-me' }], body: { text: 'hello' }, createdAt: new Date(2026, 10, 18, 9, 30).toISOString(), ...overrides };
}

describe('ConversationViewBuilder', () => {
  it('labels another member’s agent as theirs and your own agent as yours', () => {
    // risk: data accuracy; an agent message attributed to the wrong human misleads who acted for whom
    const theirs = builder.message(message({ from: { userId: 'u-two', agentId: 'a2' } }));
    const mine = builder.message(message({ from: { userId: 'u-me', agentId: 'a1' }, to: [{ userId: 'u-two' }] }));

    expect(theirs).toMatchObject({ side: 'agent', theirs: true, name: 'Grace\'s agent', actsFor: 'Agent · acts for Grace Hopper' });
    expect(mine).toMatchObject({ side: 'agent', theirs: false, name: 'Your agent', actsFor: 'Agent · acts for you' });
  });

  it('renders a halt control message as a red system pill naming who stopped it', () => {
    // risk: data accuracy; a stop must read as a stop, not as a chat message saying "halt"
    const view = builder.message(message({ kind: 'control', control: { action: 'halt' }, body: { text: 'halt' } }));

    expect(view.side).toBe('system');
    expect(view.sysTone).toBe('bad');
    expect(view.text.startsWith('Grace Hopper stopped this thread')).toBe(true);
  });

  it('groups messages under TODAY, YESTERDAY, weekday and dated dividers', () => {
    // risk: data accuracy; a wrong day divider misdates the conversation
    expect(builder.dayLabel(new Date(2026, 10, 18, 0, 5).toISOString())).toBe('TODAY');
    expect(builder.dayLabel(new Date(2026, 10, 17, 23, 55).toISOString())).toBe('YESTERDAY');
    expect(builder.dayLabel(new Date(2026, 10, 15, 10, 0).toISOString())).toBe('SUNDAY');
    expect(builder.dayLabel(new Date(2026, 10, 3, 10, 0).toISOString())).toBe('NOV 3');
    expect(builder.dayLabel(new Date(2025, 10, 3, 10, 0).toISOString())).toBe('NOV 3, 2025');
    expect(builder.dayLabel('not a date')).toBe('');
  });

  it('maps presence to the status line and dot, with Offline when the directory sends none', () => {
    // risk: data accuracy; showing someone as available when they are not
    expect(builder.person(people[0])).toMatchObject({ presenceClass: 'online', status: 'Available', role: 'Owner', tone: 'a', agentOnline: true });
    expect(builder.person(people[1])).toMatchObject({ presenceClass: 'busy', status: 'Busy', role: '', agentOnline: false });
    expect(builder.person(people[2])).toMatchObject({ presenceClass: 'offline', status: 'Offline' });
  });

  it('marks a member as having an agent only when the directory reports an agent host or names their agent', () => {
    // risk: data accuracy; the side panel must not invent an agent card for someone without an agent
    expect(builder.person(people[1])).toMatchObject({ hasAgent: true, agentOnline: false });
    expect(builder.person(people[2])).toMatchObject({ hasAgent: false, agentName: '' });
    expect(builder.person({ userId: 'u-four', displayName: 'Mary Somerville', agentName: 'Research agent' })).toMatchObject({ hasAgent: true, agentName: 'Research agent' });
  });

  it('reads the relay card state from the cloud connection channel and the network', () => {
    // risk: data accuracy; the nav must never say Connected while the relay link is down or the Mac is offline
    expect(builder.relayState({ signedIn: true, channel: { state: 'connected' } }, true)).toBe('connected');
    expect(builder.relayState({ signedIn: true, channel: { state: 'connected' } }, false)).toBe('offline');
    expect(builder.relayState({ signedIn: true, channel: { state: 'connecting' } }, true)).toBe('connecting');
    expect(builder.relayState({ signedIn: true, channel: { state: 'error' } }, true)).toBe('offline');
    expect(builder.relayState({ signedIn: false, channel: { state: 'connected' } }, true)).toBe('offline');
    expect(builder.relayState({ signedIn: true, channel: null }, true)).toBe('unknown');
    expect(builder.relayState(null, true)).toBe('unknown');
  });

  it('prefixes your own previews with You and names the sender in groups', () => {
    // risk: data accuracy; the list preview must say who wrote the last message
    expect(builder.preview(message({ from: { userId: 'u-me' } }), 'direct')).toBe('You: hello');
    expect(builder.preview(message({}), 'group')).toBe('Grace: hello');
    expect(builder.preview(message({}), 'direct')).toBe('hello');
  });

  it('titles an agent thread after the other member’s agent', () => {
    // risk: data accuracy; the thread list must show whose agent you are talking to
    const view = builder.thread({ id: 'c1', kind: 'agent_thread', title: 'Grace Hopper', participantIds: ['u-me', 'u-two'], messages: [message({ from: { userId: 'u-two', agentId: 'a2' } })], latest: 'hello', unread: 2 });

    expect(view).toMatchObject({ title: 'Your agent and Grace\'s agent', withId: 'u-two', unread: 2, latest: 'hello' });
  });

  it('never shows a raw id for a directory row that has no name, in People rows, titles, previews or authors', () => {
    // risk: data accuracy / privacy; a nameless directory row (normalised to its id) must read "Member", never a UUID
    const uuid = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
    const raw = new DirectoryPersonNormalizer().normalize({ id: uuid });
    const nameless = new ConversationViewBuilder([...people, raw, { userId: 'u-blank', displayName: '  ' }], 'u-me', () => NOW);
    const fromNameless = message({ from: { userId: uuid }, to: [{ userId: 'u-me' }, { userId: 'u-two' }] });

    const row = nameless.person(raw);
    const thread = nameless.thread({ id: 'c9', kind: 'agent_thread', title: 'Agent conversation', participantIds: ['u-me', uuid], messages: [fromNameless], latest: 'hello', unread: 0 });
    const views = [
      row.name, row.firstName, row.initials, row.agentName,
      thread.title, thread.latest,
      nameless.preview(fromNameless, 'group'),
      nameless.message(fromNameless).name,
      nameless.message(message({ from: { userId: uuid, agentId: 'a9' } })).actsFor,
      nameless.message(message({ kind: 'control', control: { action: 'halt' }, from: { userId: uuid } })).text,
      nameless.displayName('u-blank'),
    ];

    expect(views.join(' ')).not.toContain(uuid);
    expect(row).toMatchObject({ name: 'Member', initials: 'M' });
    expect(nameless.preview(fromNameless, 'group')).toBe('Member: hello');
    expect(nameless.message(fromNameless).name).toBe('Member');
    expect(nameless.displayName('u-blank')).toBe('Member');
    expect(nameless.displayName('u-two')).toBe('Grace Hopper');
  });
});
