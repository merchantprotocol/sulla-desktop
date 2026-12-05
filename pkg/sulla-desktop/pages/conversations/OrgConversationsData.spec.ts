// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { ConversationProjection, type ConversationMessageData } from './ConversationProjection';
import { ConversationDataState, OrgConversationsLoader, type OrgConversationsGateway } from './OrgConversationsData';
import { ConversationViewBuilder } from './ConversationViewBuilder';

const ORG_A = 'org-a';
const ORG_B = 'org-b';

function message(id: string, org: string, text = 'hello'): ConversationMessageData {
  return {
    messageId: id, conversationId: 'c-1', orgId: org, kind: 'human',
    from: { userId: 'u-me' }, to: [{ userId: 'u-ada' }], body: { text }, createdAt: '2026-11-18T10:00:00.000Z',
  };
}

/** A gateway where every read answers with a healthy reply unless the test overrides it. */
function gateway(overrides: Partial<OrgConversationsGateway> = {}): OrgConversationsGateway {
  return {
    directory: async () => ({ directory: { people: [{ id: 'u-ada', name: 'Ada Lovelace', agent_host_active: 1 }] } }),
    inbox: async () => ({ messages: [message('m-1', ORG_A)] }),
    participant: async () => ({ userId: 'u-me' }),
    contactRequests: async () => ({ requests: [] }),
    memberships: async () => ({ memberships: [{ userId: 'u-ada', role: 'admin' }] }),
    invitations: async () => ({ invitations: [] }),
    ...overrides,
  };
}

describe('OrgConversationsLoader', () => {
  it('keeps the inbox and the member list when one other read fails', async () => {
    // risk: data accuracy; before the fix Promise.all rejected on one failed read and blanked the whole screen
    const load = await new OrgConversationsLoader(gateway({
      directory: async () => { throw new Error("Error invoking remote method 'org-conversations:directory': Error: Broker request timed out"); },
    })).load(ORG_A);

    const people = load.people ?? [];
    expect(people).toMatchObject([{ userId: 'u-ada', displayName: 'u-ada', role: 'admin' }]);
    expect(new ConversationViewBuilder(people, 'u-me').displayName('u-ada')).toBe('Member');
    expect(load.messages?.map(entry => entry.messageId)).toEqual(['m-1']);
    expect(load.userId).toBe('u-me');
    expect(load.problems).toEqual(['Members could not be loaded (Broker request timed out).']);
  });

  it('reports a malformed reply as a problem instead of an empty list', async () => {
    // risk: data accuracy; an unexpected reply shape must not look like "no people" or "no conversations"
    const load = await new OrgConversationsLoader(gateway({
      directory: async () => ({ membership: { orgId: ORG_A } }),
      inbox: async () => null,
    })).load(ORG_A);

    const people = load.people ?? [];
    expect(people).toMatchObject([{ userId: 'u-ada', displayName: 'u-ada', role: 'admin' }]);
    expect(new ConversationViewBuilder(people, 'u-me').displayName('u-ada')).toBe('Member');
    expect(load.messages).toBeUndefined();
    expect(load.problems).toEqual(['Members response was malformed.', 'Conversations response was malformed.']);
  });

  it('shows members without roles when only the memberships read fails, and raises no problem', async () => {
    // risk: permissions; a failed role read must hide the role pill, not show a wrong one, and it is best-effort
    const load = await new OrgConversationsLoader(gateway({
      memberships: async () => { throw new Error('forbidden'); },
    })).load(ORG_A);

    expect(load.people?.map(person => ({ id: person.userId, role: person.role }))).toEqual([{ id: 'u-ada', role: undefined }]);
    expect(load.problems).toEqual([]);

    const emptyMemberships = await new OrgConversationsLoader(gateway({
      memberships: async () => ({ memberships: [] }),
    })).load(ORG_A);
    expect(emptyMemberships.people?.[0]).not.toHaveProperty('role');
  });

  it('normalizes production directory flags and only accepts known membership roles', async () => {
    // risk: data accuracy/permissions; wire-format changes must not falsify agent state or elevate a role pill
    const load = await new OrgConversationsLoader(gateway({
      directory: async () => ({ directory: { people: [
        { id: 'u-online', name: 'Grace Hopper', agent_host_active: 1 },
        { id: 'u-offline', name: 'Alan Turing', agent_host_active: 0 },
        { userId: 'u-bool', displayName: 'Ada', agent_host_active: true, presence: 'busy', agentName: 'Ada agent' },
        { id: 'u-precedence', name: 'Sam', agentHostOnline: false, agent_host_active: 1 },
        { id: 'u-no-flag', name: 'Lee' },
        { userId: 'u-unknown-role', displayName: 'Morgan' },
      ] } }),
      memberships: async () => ({ memberships: [
        { userId: 'u-online', role: 'owner' },
        { userId: 'u-offline', role: 'admin' },
        { userId: 'u-bool', role: 'member' },
        { userId: 'u-precedence', role: 'member' },
        { userId: 'u-unknown-role', role: 'superuser' },
      ] }),
    })).load(ORG_A);
    const people = new Map((load.people ?? []).map(person => [person.userId, person]));

    expect(people.get('u-online')).toMatchObject({ displayName: 'Grace Hopper', agentHostOnline: true, role: 'owner' });
    expect(people.get('u-offline')).toMatchObject({ displayName: 'Alan Turing', agentHostOnline: false, role: 'admin' });
    expect(people.get('u-bool')).toMatchObject({ displayName: 'Ada', agentHostOnline: true, presence: 'busy', agentName: 'Ada agent', role: 'member' });
    expect(people.get('u-precedence')?.agentHostOnline).toBe(false);
    expect(people.get('u-no-flag')).not.toHaveProperty('agentHostOnline');
    expect(people.get('u-unknown-role')).not.toHaveProperty('role');
  });

  it('uses exact current-org membership names without exposing identifiers, emails, or hidden fields', async () => {
    // risk: privacy/data accuracy; fallback names must be exact-org data, unique per id, and safe to render
    const uuid = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
    const authId = 'user_01h8m2t4x6p9k3q7v5n0b8c1d2';
    const historicalAda = { ...message('m-ada-history', ORG_A), from: { userId: 'u-ada' }, to: [{ userId: 'u-me' }] };
    const groupHistory = { ...message('m-group-history', ORG_A), conversationId: 'c-group', from: { userId: 'u-missing' }, to: [{ userId: 'u-me' }, { userId: 'u-ada' }], body: { text: 'group update' } };
    const load = await new OrgConversationsLoader(gateway({
      directory: async () => ({ directory: { people: [
        { userId: 'u-directory', displayName: ' Canonical Directory Name ' },
        { userId: 'u-ada', displayName: '   ', email: 'private@example.org', hiddenProfileField: 'not for display' },
        { userId: 'u-grace', displayName: 'u-grace' },
        { userId: uuid, displayName: uuid },
        { userId: authId, displayName: authId },
        { userId: 'u-hex', displayName: '0123456789abcdef' },
        { userId: 'u-email', displayName: '', email: 'private@example.org' },
        { userId: 'u-exact', displayName: 'u-exact' },
      ] } }),
      inbox: async () => ({ messages: [
        message('m-ada', ORG_A),
        { ...message('m-grace', ORG_A), conversationId: 'c-grace', to: [{ userId: 'u-grace' }] },
        { ...message('m-directory', ORG_A), conversationId: 'c-directory', to: [{ userId: 'u-directory' }] },
        historicalAda,
        groupHistory,
        { ...message('m-email', ORG_A), conversationId: 'c-email', to: [{ userId: 'u-email' }] },
      ] }),
      memberships: async () => ({ memberships: [
        { userId: 'u-directory', role: 'owner', name: 'Membership Name Must Lose' },
        { userId: 'u-ada', role: 'admin', name: 'Ada Lovelace' },
        { userId: 'u-grace', role: 'member', name: 'Grace Hopper' },
        { userId: 'u-missing', role: 'member', name: 'Zoë 李' },
        { userId: 'u-missing', role: 'admin', name: 'Duplicate row must not duplicate the person' },
        { userId: 'u-email', role: 'member', name: 'private@example.org' },
        { userId: uuid, role: 'member', name: '李小龍' },
        { userId: authId, role: 'member', name: 'Zoë 東京' },
        { userId: 'u-grace-copy', role: 'member', name: 'Grace Hopper' },
        { userId: 'u-exact-other', name: 'Must not match by a similar id' },
        { userId: 'u-hex', role: 'member' },
      ] }),
    })).load(ORG_A);

    const people = load.people ?? [];
    const threads = new ConversationProjection().project(load.messages ?? [], people, ORG_A, 'u-me');
    const views = new ConversationViewBuilder(people, 'u-me');
    const byId = new Map(threads.map(thread => [thread.id, views.thread(thread)]));
    expect(byId.get('c-1')?.title).toBe('Ada Lovelace');
    expect(byId.get('c-grace')?.title).toBe('Grace Hopper');
    expect(byId.get('c-group')?.title).toBe('Group conversation');
    expect(byId.get('c-group')?.latest).toBe('Zoë: group update');
    expect(byId.get('c-directory')?.title).toBe('Canonical Directory Name');
    expect(byId.get('c-email')?.title).toBe('Member');
    expect(views.message(historicalAda).name).toBe('Ada Lovelace');
    expect(views.message(groupHistory).name).toBe('Zoë 李');
    expect(views.displayName(uuid)).toBe('李小龍');
    expect(views.displayName(authId)).toBe('Zoë 東京');
    expect(views.displayName('u-exact')).toBe('Member');
    expect(views.displayName('u-hex')).toBe('Member');
    expect(views.displayName('u-email')).toBe('Member');
    expect(views.displayName('u-exact-other')).toBe('Must not match by a similar id');
    expect(people.filter(person => person.userId === 'u-missing')).toHaveLength(1);
    expect(people.filter(person => person.displayName === 'Grace Hopper').map(person => person.userId).sort()).toEqual(['u-grace', 'u-grace-copy']);

    const visiblePeople = people.map(person => views.person(person));
    const rendered = JSON.stringify({ visiblePeople, threads: [...byId.values()], historical: views.message(historicalAda) });
    expect(rendered).not.toContain('private@example.org');
    expect(rendered).not.toContain('hiddenProfileField');
    expect(visiblePeople.find(person => person.id === 'u-ada')?.name).toBe('Ada Lovelace');
    expect(visiblePeople.find(person => person.id === 'u-missing')?.name).toBe('Zoë 李');
  });

  it('uses authorized membership names when the active org directory is unavailable', async () => {
    // risk: privacy/availability; an unavailable directory must not force raw ids or email fallbacks into titles
    const load = await new OrgConversationsLoader(gateway({
      directory: async () => { throw new Error('directory unavailable'); },
      inbox: async () => ({ messages: [{ ...message('m-grace', ORG_A), to: [{ userId: 'u-grace' }] }] }),
      memberships: async org => {
        expect(org).toBe(ORG_A);
        return { memberships: [{ userId: 'u-grace', role: 'member', name: 'Grace Hopper' }] };
      },
    })).load(ORG_A);

    const threads = new ConversationProjection().project(load.messages ?? [], load.people ?? [], ORG_A, 'u-me');
    expect(threads[0]?.title).toBe('Grace Hopper');
    expect(load.problems).toEqual(['Members could not be loaded (directory unavailable).']);
  });

  it('clears an org name cache on serialized authorization denial, but not on transient outages', async () => {
    // risk: tenant isolation/privacy; denied org reads must not preserve names from the last authorized snapshot
    const scenarios: Array<Partial<OrgConversationsGateway>> = [
      { directory: async () => { throw new Error("Error invoking remote method 'org-conversations:directory': Error: Server org messaging request failed (403)"); } },
      { memberships: async () => { throw new Error("Error invoking remote method 'org-conversations:memberships': Error: Organization memberships unavailable (401)"); } },
      { directory: async () => { throw new Error("Error invoking remote method 'org-conversations:directory': Error: You are not a member of the organization \"org-a\""); } },
    ];

    for (const overrides of scenarios) {
      const state = new ConversationDataState();
      const initial = await new OrgConversationsLoader(gateway()).load(ORG_A);
      state.apply(state.begin(ORG_A), ORG_A, initial);
      expect(state.data.people.some(person => person.displayName === 'Ada Lovelace')).toBe(true);

      const denied = await new OrgConversationsLoader(gateway(overrides)).load(ORG_A);
      expect(denied.people).toEqual([]);
      state.apply(state.begin(ORG_A), ORG_A, denied);
      expect(state.data.people).toEqual([]);
    }
  });

  it('retains the authorized last-good names when both org name sources have transient outages', async () => {
    // risk: availability/data accuracy; transient transport failures must not erase a still-authorized view
    const state = new ConversationDataState();
    const initial = await new OrgConversationsLoader(gateway()).load(ORG_A);
    state.apply(state.begin(ORG_A), ORG_A, initial);
    const lastGoodPeople = state.data.people.map(person => ({ ...person }));

    const outage = await new OrgConversationsLoader(gateway({
      directory: async () => { throw new Error("Error invoking remote method 'org-conversations:directory': Error: Broker request timed out"); },
      memberships: async () => { throw new Error("Error invoking remote method 'org-conversations:memberships': Error: Failed to fetch"); },
    })).load(ORG_A);
    expect(outage.people).toBeUndefined();
    state.apply(state.begin(ORG_A), ORG_A, outage);

    expect(state.data.people).toEqual(lastGoodPeople);
  });

  it('turns a missing member id into a problem and never sends an empty id on', async () => {
    // risk: data accuracy; an empty sender id would author messages as nobody
    const load = await new OrgConversationsLoader(gateway({ participant: async () => ({ userId: '' }) })).load(ORG_A);

    expect(load.userId).toBeUndefined();
    expect(load.problems).toEqual(['Your member id could not be read.']);
  });
});

describe('ConversationDataState', () => {
  it('uses refreshed current-org names for historical message titles and rows', () => {
    // risk: data accuracy; a refreshed member name should relabel existing history without refetching messages
    const state = new ConversationDataState();
    const historical = { ...message('m-history', ORG_A), from: { userId: 'u-ada' }, to: [{ userId: 'u-me' }] };
    state.apply(state.begin(ORG_A), ORG_A, { messages: [historical], people: [{ userId: 'u-ada', displayName: 'Old Name' }], problems: [] });
    state.apply(state.begin(ORG_A), ORG_A, { people: [{ userId: 'u-ada', displayName: 'New Name' }], problems: [] });

    const thread = new ConversationProjection().project(state.data.messages, state.data.people, ORG_A, 'u-me')[0];
    const views = new ConversationViewBuilder(state.data.people, 'u-me');
    expect(thread?.title).toBe('New Name');
    expect(views.message(historical).name).toBe('New Name');
  });

  it('ignores a load that a newer load has superseded', () => {
    // risk: data accuracy; an old org's reply landing late must not overwrite the org the person picked
    const state = new ConversationDataState();
    const first = state.begin(ORG_A);
    const second = state.begin(ORG_B);

    expect(state.apply(first, ORG_A, { messages: [message('m-old', ORG_A)], people: [{ userId: 'u-old', displayName: 'Old org name' }], problems: [] })).toBe(false);
    expect(state.apply(second, ORG_B, { messages: [message('m-b', ORG_B)], people: [{ userId: 'u-new', displayName: 'New org name' }], problems: [] })).toBe(true);
    expect(state.data.org).toBe(ORG_B);
    expect(state.data.messages.map(entry => entry.messageId)).toEqual(['m-b']);
    expect(state.data.people).toEqual([{ userId: 'u-new', displayName: 'New org name' }]);
  });

  it('keeps the last good data for the same org when a reload fails', () => {
    // risk: data accuracy; a Cloud or vault failure must not blank the conversations the person was reading
    const state = new ConversationDataState();
    state.apply(state.begin(ORG_A), ORG_A, { messages: [message('m-1', ORG_A)], people: [], problems: [] });

    state.apply(state.begin(ORG_A), ORG_A, { problems: ['Conversations could not be loaded (Broker request timed out).'] });

    expect(state.data.messages.map(entry => entry.messageId)).toEqual(['m-1']);
    expect(state.data.problems).toEqual(['Conversations could not be loaded (Broker request timed out).']);
  });

  it('starts an org switch empty so the previous org never shows under the new one', () => {
    // risk: permissions and tenant isolation; a failed load for the new org must not show the old org's people or threads
    const state = new ConversationDataState();
    state.apply(state.begin(ORG_A), ORG_A, { messages: [message('m-1', ORG_A)], people: [{ userId: 'u-ada', displayName: 'Ada', agentHostOnline: false }], problems: [] });

    state.apply(state.begin(ORG_B), ORG_B, { problems: ['Members could not be loaded (forbidden).'] });

    expect(state.data.org).toBe(ORG_B);
    expect(state.data.messages).toEqual([]);
    expect(state.data.people).toEqual([]);
  });

  it('keeps a message the person sent through a failing reload until the inbox returns it', () => {
    // risk: data accuracy; before the fix refresh() cleared localSent first, so a sent message vanished on a failed reload
    const state = new ConversationDataState();
    state.apply(state.begin(ORG_A), ORG_A, { messages: [], problems: [] });
    state.addSent(message('m-sent', ORG_A, 'sent just now'));

    state.apply(state.begin(ORG_A), ORG_A, { problems: ['Conversations could not be loaded (timeout).'] });
    expect(state.data.localSent.map(entry => entry.messageId)).toEqual(['m-sent']);

    state.apply(state.begin(ORG_A), ORG_A, { messages: [message('m-sent', ORG_A, 'sent just now')], problems: [] });
    expect(state.data.localSent).toEqual([]);
  });

  it('does not keep a sent message for an org the person has already left', () => {
    // risk: tenant isolation; a send that finishes after an org switch must not show in the other org
    const state = new ConversationDataState();
    state.apply(state.begin(ORG_B), ORG_B, { messages: [], problems: [] });

    state.addSent(message('m-a', ORG_A));

    expect(state.data.localSent).toEqual([]);
  });
});
