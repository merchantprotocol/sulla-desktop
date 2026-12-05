// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';
import type { ConversationInboxIpc, ConversationTimers } from './ConversationInboxController';
import { ConversationInboxController } from './ConversationInboxController';
import type { ConversationMessageData } from './ConversationProjection';
import { ConversationScreenStore } from './ConversationScreenStore';
import type { OrgConversationsGateway } from './OrgConversationsData';

const ORG_A = 'org-synthetic-a';
const ORG_B = 'org-synthetic-b';
const RECEIVER = 'user-synthetic-receiver';
const SENDER = 'user-synthetic-sender';
const GROUP_MEMBER = 'user-synthetic-group-member';

class DeferredReply<T> {
  readonly promise: Promise<T>;
  private resolveReply!: (value: T) => void;
  private rejectReply!: (reason: unknown) => void;

  constructor() {
    this.promise = new Promise((resolve, reject) => { this.resolveReply = resolve; this.rejectReply = reject; });
  }

  resolve(value: T): void { this.resolveReply(value); }
  reject(reason: unknown): void { this.rejectReply(reason); }
}

class SyntheticInboxEvents {
  private readonly listeners = new Set<(orgId: string) => void>();
  private readonly catchUpListeners = new Set<(orgId: string) => void>();

  subscribe(listener: (orgId: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  subscribeCatchUp(listener: (orgId: string) => void): () => void {
    this.catchUpListeners.add(listener);
    return () => this.catchUpListeners.delete(listener);
  }

  emit(orgId: string): void { for (const listener of [...this.listeners]) listener(orgId); }
  emitCatchUp(orgId: string): void { for (const listener of [...this.catchUpListeners]) listener(orgId); }
  get listenerCount(): number { return this.listeners.size; }
  get catchUpListenerCount(): number { return this.catchUpListeners.size; }
}

class SyntheticInboxGateway implements OrgConversationsGateway {
  readonly inboxReads: string[] = [];

  constructor(private readonly readInbox: (orgId: string) => Promise<unknown>) {}

  async directory(): Promise<unknown> {
    return { directory: { people: [
      { id: RECEIVER, name: 'Synthetic Receiver' },
      { id: SENDER, name: 'Synthetic Sender' },
      { id: GROUP_MEMBER, name: 'Synthetic Group Member' },
    ] } };
  }

  inbox(orgId: string): Promise<unknown> {
    this.inboxReads.push(orgId);
    return this.readInbox(orgId);
  }

  async participant(): Promise<unknown> { return { userId: RECEIVER }; }
  async contactRequests(): Promise<unknown> { return { requests: [] }; }
  async memberships(): Promise<unknown> { return { memberships: [] }; }
  async invitations(): Promise<unknown> { return { invitations: [] }; }
}

class ConversationInboxHarness {
  readonly events = new SyntheticInboxEvents();
  readonly store = new ConversationScreenStore();
  readonly liveEventOrganizations: (string | null)[] = [];
  readonly controller: ConversationInboxController;

  constructor(gateway: OrgConversationsGateway, send: ConversationInboxIpc['send'] = async () => ({ message: null })) {
    const ipc: ConversationInboxIpc = {
      organizations: async () => [
        { orgId: ORG_A, name: 'Synthetic Org A', memberCount: 3 },
        { orgId: ORG_B, name: 'Synthetic Org B', memberCount: 3 },
      ],
      participant: async () => ({ userId: RECEIVER }),
      start: async () => ({ conversationId: 'conversation-synthetic-new' }),
      send: input => send(input),
      onOrganizationChanged: listener => this.events.subscribe(listener),
      onInboxRefreshAfterRead: listener => this.events.subscribeCatchUp(listener),
      setActiveOrganization: orgId => this.liveEventOrganizations.push(orgId),
    };
    const timers: ConversationTimers = { setTimeout: () => 1, clearTimeout: () => undefined };
    this.controller = new ConversationInboxController(gateway, ipc, this.store, timers);
  }

  async mountWithInitialInbox(): Promise<void> {
    this.controller.mount();
    await vi.waitFor(() => expect(this.controller.data.userId).toBe(RECEIVER));
  }
}

function message(
  messageId: string,
  conversationId: string,
  orgId: string,
  from: string,
  to: string[],
  text: string,
  createdAt: string,
): ConversationMessageData {
  return {
    messageId, conversationId, orgId, kind: 'human',
    from: { userId: from }, to: to.map(userId => ({ userId })),
    body: { text }, createdAt,
  };
}

function threadMessageIds(controller: ConversationInboxController, conversationId: string): string[] {
  return controller.threads.value.find(thread => thread.id === conversationId)?.messages.map(entry => entry.messageId) ?? [];
}

describe('ConversationInboxController live refresh', () => {
  it('consumes a scoped adapter catch-up callback and reads the updated inbox before settling', async () => {
    // risk: data accuracy; the refresh-owned IPC adapter signal must trigger a follow-up authenticated inbox read
    const initial = [message('first-1', 'conversation-synthetic-direct', ORG_A, SENDER, [RECEIVER], 'Synthetic first snapshot', '2026-12-05T10:00:00.000Z')];
    const updated = [...initial, message('first-2', 'conversation-synthetic-direct', ORG_A, SENDER, [RECEIVER], 'Synthetic caught-up message', '2026-12-05T10:01:00.000Z')];
    let inboxReadCount = 0;
    const gateway = new SyntheticInboxGateway(async orgId => {
      if (orgId !== ORG_A) return { messages: [] };
      inboxReadCount++;
      return { messages: inboxReadCount === 1 ? initial : updated };
    });
    const harness = new ConversationInboxHarness(gateway);
    await harness.mountWithInitialInbox();

    await vi.waitFor(() => expect(inboxReadCount).toBe(1));
    harness.events.emitCatchUp(ORG_A);
    await vi.waitFor(() => expect(threadMessageIds(harness.controller, 'conversation-synthetic-direct')).toEqual(['first-1', 'first-2']));
    expect(inboxReadCount).toBe(2);
    expect(gateway.inboxReads).toEqual([ORG_A, ORG_A]);
    harness.controller.unmount();
  });

  it('refreshes open direct and group threads after a burst without duplicate messages or reopening', async () => {
    // risk: data accuracy; body-free invalidations must refresh the receiver's direct and group messages exactly once
    const initial = [
      message('direct-1', 'conversation-synthetic-direct', ORG_A, SENDER, [RECEIVER], 'Synthetic direct one', '2026-12-05T10:00:00.000Z'),
      message('group-1', 'conversation-synthetic-group', ORG_A, SENDER, [RECEIVER, GROUP_MEMBER], 'Synthetic group one', '2026-12-05T10:00:00.000Z'),
    ];
    const directTwo = message('direct-2', 'conversation-synthetic-direct', ORG_A, SENDER, [RECEIVER], 'Synthetic direct two', '2026-12-05T10:01:00.000Z');
    const groupTwo = message('group-2', 'conversation-synthetic-group', ORG_A, SENDER, [RECEIVER, GROUP_MEMBER], 'Synthetic group two', '2026-12-05T10:01:00.000Z');
    let latest = [...initial, directTwo, groupTwo, directTwo, groupTwo];
    const inFlight = new DeferredReply<unknown>();
    let orgAReads = 0;
    const gateway = new SyntheticInboxGateway(async orgId => {
      if (orgId !== ORG_A) return { messages: [] };
      orgAReads++;
      if (orgAReads === 1) return { messages: initial };
      if (orgAReads === 2) return inFlight.promise;
      return { messages: latest };
    });
    const harness = new ConversationInboxHarness(gateway);
    await harness.mountWithInitialInbox();
    harness.store.openThread('conversation-synthetic-direct');

    harness.events.emit(ORG_A);
    await vi.waitFor(() => expect(orgAReads).toBe(2));
    harness.events.emit(ORG_A);
    harness.events.emit(ORG_A);
    harness.events.emit(ORG_A);
    inFlight.resolve({ messages: initial });

    await vi.waitFor(() => {
      expect(threadMessageIds(harness.controller, 'conversation-synthetic-direct')).toEqual(['direct-1', 'direct-2']);
      expect(threadMessageIds(harness.controller, 'conversation-synthetic-group')).toEqual(['group-1', 'group-2']);
    });
    expect(orgAReads).toBe(3);
    expect(harness.controller.threads.value.find(thread => thread.id === 'conversation-synthetic-direct')?.kind).toBe('direct');
    expect(harness.controller.threads.value.find(thread => thread.id === 'conversation-synthetic-group')?.kind).toBe('group');
    expect(harness.store.s.thread).toBe('conversation-synthetic-direct');
    expect(harness.controller.snapshot.value?.bodies['conversation-synthetic-direct'].map(item => item.text)).toEqual(['Synthetic direct one', 'Synthetic direct two']);

    harness.store.openThread('conversation-synthetic-group');
    latest = [...latest, message('group-3', 'conversation-synthetic-group', ORG_A, SENDER, [RECEIVER, GROUP_MEMBER], 'Synthetic group three', '2026-12-05T10:02:00.000Z')];
    harness.events.emit(ORG_A);
    await vi.waitFor(() => expect(threadMessageIds(harness.controller, 'conversation-synthetic-group')).toEqual(['group-1', 'group-2', 'group-3']));
    expect(orgAReads).toBe(4);
    expect(harness.store.s.thread).toBe('conversation-synthetic-group');
  });

  it('ignores a foreign-org event and does not let a stale old-org response replace the selected org', async () => {
    // risk: tenant isolation; switching org during a reload must not render stale results or react to foreign events
    const oldOrgReply = new DeferredReply<unknown>();
    const orgAInitial = [message('a-1', 'conversation-synthetic-a', ORG_A, SENDER, [RECEIVER], 'Synthetic A', '2026-12-05T10:00:00.000Z')];
    const orgBReply = [message('b-1', 'conversation-synthetic-b', ORG_B, SENDER, [RECEIVER], 'Synthetic B', '2026-12-05T10:00:00.000Z')];
    let orgAReads = 0;
    const gateway = new SyntheticInboxGateway(async orgId => {
      if (orgId === ORG_B) return { messages: orgBReply };
      orgAReads++;
      return orgAReads === 1 ? { messages: orgAInitial } : oldOrgReply.promise;
    });
    const harness = new ConversationInboxHarness(gateway);
    await harness.mountWithInitialInbox();
    expect(harness.liveEventOrganizations).toEqual([ORG_A]);

    const oldRefresh = harness.controller.refresh();
    await vi.waitFor(() => expect(orgAReads).toBe(2));
    harness.controller.switchOrg(ORG_B);
    expect(harness.liveEventOrganizations).toEqual([ORG_A, ORG_B]);
    await vi.waitFor(() => expect(threadMessageIds(harness.controller, 'conversation-synthetic-b')).toEqual(['b-1']));
    const orgBReadsBeforeStaleCatchUp = gateway.inboxReads.filter(orgId => orgId === ORG_B).length;
    oldOrgReply.resolve({ messages: [message('a-late', 'conversation-synthetic-a', ORG_A, SENDER, [RECEIVER], 'Synthetic stale A', '2026-12-05T10:02:00.000Z')] });
    await oldRefresh;
    harness.events.emitCatchUp(ORG_A);
    expect(gateway.inboxReads.filter(orgId => orgId === ORG_B)).toHaveLength(orgBReadsBeforeStaleCatchUp);

    const bReadsBeforeForeignEvent = gateway.inboxReads.filter(orgId => orgId === ORG_B).length;
    harness.events.emit(ORG_A);
    await Promise.resolve();
    expect(gateway.inboxReads.filter(orgId => orgId === ORG_B)).toHaveLength(bReadsBeforeForeignEvent);
    expect(harness.controller.data.org).toBe(ORG_B);
    expect(harness.controller.data.messages.map(entry => entry.messageId)).toEqual(['b-1']);
    harness.controller.unmount();
    expect(harness.liveEventOrganizations).toEqual([ORG_A, ORG_B, null]);
  });

  it.each([
    ['membership denial', () => Object.assign(new Error('You are not a member of the organization "org-synthetic-a"'), { name: 'OrgMembershipRequiredError' })],
    ['HTTP 403', () => new Error('Cloud org messaging request failed (403)')],
  ] as const)('clears denied org message state and ignores a send completion after %s', async (_case, createDenial) => {
    // risk: permissions; a definitive membership denial must hide cached bodies and local sends immediately
    const initial = [message('inbox-synthetic-1', 'conversation-synthetic-direct', ORG_A, SENDER, [RECEIVER], 'Synthetic cached body', '2026-12-05T10:00:00.000Z')];
    const denial = createDenial();
    let inboxReads = 0;
    const gateway = new SyntheticInboxGateway(async orgId => {
      if (orgId !== ORG_A) return { messages: [] };
      inboxReads++;
      if (inboxReads === 1) return { messages: initial };
      throw denial;
    });
    const sendReply = new DeferredReply<{ message: unknown }>();
    const harness = new ConversationInboxHarness(gateway, () => sendReply.promise);
    await harness.mountWithInitialInbox();
    const peopleBeforeDenial = harness.controller.data.people.map(person => person.userId);
    harness.store.openThread('conversation-synthetic-direct');
    harness.controller.dataState.addSent(message('local-synthetic-before-denial', 'conversation-synthetic-direct', ORG_A, RECEIVER, [SENDER], 'Synthetic local body', '2026-12-05T10:01:00.000Z'));
    const pendingSend = harness.controller.send('Synthetic pending body');
    await vi.waitFor(() => expect(harness.controller.state.sending).toBe(true));

    await harness.controller.refresh();
    expect(harness.controller.data.org).toBe(ORG_A);
    expect(harness.controller.data.messages).toEqual([]);
    expect(harness.controller.data.localSent).toEqual([]);
    expect(harness.controller.data.requests).toEqual([]);
    expect(harness.controller.data.people.map(person => person.userId)).toEqual(peopleBeforeDenial);

    sendReply.resolve({ message: message('local-synthetic-after-denial', 'conversation-synthetic-direct', ORG_A, RECEIVER, [SENDER], 'Synthetic stale send body', '2026-12-05T10:02:00.000Z') });
    await pendingSend;
    expect(harness.controller.data.localSent).toEqual([]);
    expect(threadMessageIds(harness.controller, 'conversation-synthetic-direct')).toEqual([]);
    harness.controller.unmount();
  });

  it('keeps last-good inbox and local-send bodies on a transient read failure', async () => {
    // risk: data accuracy; a network outage must not be mistaken for loss of org access
    const initial = [message('inbox-synthetic-1', 'conversation-synthetic-direct', ORG_A, SENDER, [RECEIVER], 'Synthetic cached body', '2026-12-05T10:00:00.000Z')];
    const sent = message('local-synthetic-1', 'conversation-synthetic-direct', ORG_A, RECEIVER, [SENDER], 'Synthetic sent body', '2026-12-05T10:01:00.000Z');
    let failInbox = false;
    const gateway = new SyntheticInboxGateway(async orgId => {
      if (orgId !== ORG_A) return { messages: [] };
      if (failInbox) throw new Error('synthetic temporary transport failure');
      return { messages: initial };
    });
    const harness = new ConversationInboxHarness(gateway, async () => ({ message: sent }));
    await harness.mountWithInitialInbox();
    harness.store.openThread('conversation-synthetic-direct');
    await harness.controller.send('Synthetic sent body');
    failInbox = true;

    await harness.controller.refresh();

    expect(harness.controller.data.messages.map(entry => entry.messageId)).toEqual(['inbox-synthetic-1']);
    expect(harness.controller.data.localSent.map(entry => entry.messageId)).toEqual(['local-synthetic-1']);
    expect(threadMessageIds(harness.controller, 'conversation-synthetic-direct')).toEqual(['inbox-synthetic-1', 'local-synthetic-1']);
    harness.controller.unmount();
  });

  it('does not let a stale denial from an earlier read clear the same org after a newer success', async () => {
    // risk: authorization race; only the latest inbox read may revoke the visible org snapshot
    const initial = [message('inbox-synthetic-old', 'conversation-synthetic-direct', ORG_A, SENDER, [RECEIVER], 'Synthetic old body', '2026-12-05T10:00:00.000Z')];
    const latest = [message('inbox-synthetic-new', 'conversation-synthetic-direct', ORG_A, SENDER, [RECEIVER], 'Synthetic latest body', '2026-12-05T10:02:00.000Z')];
    const delayedDenial = new DeferredReply<unknown>();
    let inboxReads = 0;
    const gateway = new SyntheticInboxGateway(async orgId => {
      if (orgId !== ORG_A) return { messages: [] };
      inboxReads++;
      if (inboxReads === 1) return { messages: initial };
      if (inboxReads === 2) return delayedDenial.promise;
      return { messages: latest };
    });
    const harness = new ConversationInboxHarness(gateway);
    await harness.mountWithInitialInbox();
    const staleRefresh = harness.controller.refresh();
    await vi.waitFor(() => expect(inboxReads).toBe(2));
    await harness.controller.refresh();
    expect(harness.controller.data.messages.map(entry => entry.messageId)).toEqual(['inbox-synthetic-new']);

    delayedDenial.reject(Object.assign(new Error('Cloud org messaging request failed (403)'), { status: 403 }));
    await staleRefresh;

    expect(harness.controller.data.org).toBe(ORG_A);
    expect(harness.controller.data.messages.map(entry => entry.messageId)).toEqual(['inbox-synthetic-new']);
    expect(harness.controller.data.problems).toEqual([]);
    harness.controller.unmount();
  });

  it('does not let a stale old-org denial clear the newly selected org', async () => {
    // risk: tenant isolation; a denial for an old org must never clear the current org's inbox
    const oldOrgMessage = message('inbox-synthetic-a', 'conversation-synthetic-a', ORG_A, SENDER, [RECEIVER], 'Synthetic A body', '2026-12-05T10:00:00.000Z');
    const newOrgMessage = message('inbox-synthetic-b', 'conversation-synthetic-b', ORG_B, SENDER, [RECEIVER], 'Synthetic B body', '2026-12-05T10:01:00.000Z');
    const delayedDenial = new DeferredReply<unknown>();
    let orgAReads = 0;
    const gateway = new SyntheticInboxGateway(async orgId => {
      if (orgId === ORG_B) return { messages: [newOrgMessage] };
      orgAReads++;
      return orgAReads === 1 ? { messages: [oldOrgMessage] } : delayedDenial.promise;
    });
    const harness = new ConversationInboxHarness(gateway);
    await harness.mountWithInitialInbox();
    const staleRefresh = harness.controller.refresh();
    await vi.waitFor(() => expect(orgAReads).toBe(2));
    harness.controller.switchOrg(ORG_B);
    await vi.waitFor(() => expect(harness.controller.data.messages.map(entry => entry.messageId)).toEqual(['inbox-synthetic-b']));

    delayedDenial.reject(Object.assign(new Error('Could not list Sulla Cloud organizations (403)'), { status: 403 }));
    await staleRefresh;

    expect(harness.controller.data.org).toBe(ORG_B);
    expect(harness.controller.data.messages.map(entry => entry.messageId)).toEqual(['inbox-synthetic-b']);
    harness.controller.unmount();
  });

  it('recovers from a failed refresh on later activity and removes the subscription on unmount', async () => {
    // risk: reliability; transient read failures must recover on the next scoped invalidation and teardown must stop later work
    const initial = [message('m-1', 'conversation-synthetic-direct', ORG_A, SENDER, [RECEIVER], 'Synthetic initial', '2026-12-05T10:00:00.000Z')];
    const updated = [...initial, message('m-2', 'conversation-synthetic-direct', ORG_A, SENDER, [RECEIVER], 'Synthetic recovered', '2026-12-05T10:01:00.000Z')];
    let shouldFail = false;
    let orgAReads = 0;
    const gateway = new SyntheticInboxGateway(async orgId => {
      if (orgId !== ORG_A) return { messages: [] };
      orgAReads++;
      if (shouldFail) { shouldFail = false; throw new Error('synthetic temporary failure'); }
      return { messages: orgAReads === 1 ? initial : updated };
    });
    const harness = new ConversationInboxHarness(gateway);
    await harness.mountWithInitialInbox();

    shouldFail = true;
    harness.events.emit(ORG_A);
    await vi.waitFor(() => expect(harness.controller.data.problems).toContain('Conversations could not be loaded (synthetic temporary failure).'));
    expect(threadMessageIds(harness.controller, 'conversation-synthetic-direct')).toEqual(['m-1']);

    harness.events.emit(ORG_A);
    await vi.waitFor(() => expect(harness.controller.data.problems).toEqual([]));
    expect(threadMessageIds(harness.controller, 'conversation-synthetic-direct')).toEqual(['m-1', 'm-2']);
    const readsBeforeUnmount = gateway.inboxReads.length;
    expect(harness.events.listenerCount).toBe(1);
    expect(harness.events.catchUpListenerCount).toBe(1);
    harness.controller.unmount();
    expect(harness.liveEventOrganizations.at(-1)).toBeNull();
    expect(harness.events.listenerCount).toBe(0);
    expect(harness.events.catchUpListenerCount).toBe(0);
    harness.events.emit(ORG_A);
    harness.events.emitCatchUp(ORG_A);
    await Promise.resolve();
    expect(gateway.inboxReads).toHaveLength(readsBeforeUnmount);
  });
});
