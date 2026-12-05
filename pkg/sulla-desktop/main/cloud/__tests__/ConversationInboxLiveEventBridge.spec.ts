// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { ConversationInboxLiveEventBridge, type ConversationInboxLiveEventSender } from '../ConversationInboxLiveEventBridge';

class SyntheticInboxSender implements ConversationInboxLiveEventSender {
  private destroyed = false;
  private readonly destroyListeners = new Set<() => void>();
  readonly deliveries: { channel: string; args: unknown[] }[] = [];
  onSend: (() => void) | undefined = undefined;
  sendFailure: Error | undefined = undefined;

  isDestroyed(): boolean { return this.destroyed; }
  send(channel: string, ...args: unknown[]): void {
    const onSend = this.onSend;
    this.onSend = undefined;
    onSend?.();

    const failure = this.sendFailure;
    this.sendFailure = undefined;
    if (failure) throw failure;
    this.deliveries.push({ channel, args });
  }
  once(event: 'destroyed', listener: () => void): this {
    if (event === 'destroyed') this.destroyListeners.add(listener);
    return this;
  }
  removeListener(event: 'destroyed', listener: () => void): this {
    if (event === 'destroyed') this.destroyListeners.delete(listener);
    return this;
  }
  destroy(): void {
    this.destroyed = true;
    for (const listener of [...this.destroyListeners]) listener();
    this.destroyListeners.clear();
  }
}

describe('ConversationInboxLiveEventBridge', () => {
  it('returns one matching-org catch-up when an event lands during the first authorized inbox read', () => {
    // risk: data accuracy and tenant isolation; a post-snapshot event must be recovered without notifying an unbound renderer
    const bridge = new ConversationInboxLiveEventBridge();
    const sender = new SyntheticInboxSender();
    const unrelatedSender = new SyntheticInboxSender();
    const revision = bridge.beginInboxRead(sender);
    const unrelatedRevision = bridge.beginInboxRead(unrelatedSender);

    // The remote snapshot is already in flight, but membership has not yet authorized either sender.
    bridge.dispatch({ topic: 'conversations', type: 'changed', orgId: 'org-synthetic' });
    bridge.dispatch({ topic: 'conversations', type: 'changed', orgId: 'org-synthetic' });
    expect(sender.deliveries).toEqual([]);
    expect(unrelatedSender.deliveries).toEqual([]);

    expect(bridge.completeAuthorizedInboxRead(sender, revision, 'org-synthetic')).toBe(true);
    expect(bridge.completeAuthorizedInboxRead(unrelatedSender, unrelatedRevision, 'org-synthetic-other')).toBe(false);
    // The caller returns the boolean to the authorized inbox response; no renderer event crosses this gap.
    expect(sender.deliveries).toEqual([]);
    expect(unrelatedSender.deliveries).toEqual([]);
  });

  it('does not request catch-up for an event from an unrelated organization', () => {
    // risk: tenant isolation; a foreign organization's traffic must not trigger an inbox reload
    const bridge = new ConversationInboxLiveEventBridge();
    const sender = new SyntheticInboxSender();
    const revision = bridge.beginInboxRead(sender);

    bridge.dispatch({ topic: 'conversations', type: 'changed', orgId: 'org-synthetic-foreign' });

    expect(bridge.completeAuthorizedInboxRead(sender, revision, 'org-synthetic-authorized')).toBe(false);
    expect(sender.deliveries).toEqual([]);
  });

  it('delivers a body-free invalidation only to the sender with an authorized inbox read for that org', () => {
    // risk: tenant isolation and privacy; unrelated windows must receive nothing and event payloads must not cross IPC
    const bridge = new ConversationInboxLiveEventBridge();
    const inboxSender = new SyntheticInboxSender();
    const unrelatedSender = new SyntheticInboxSender();
    const foreignOrgSender = new SyntheticInboxSender();
    const revision = bridge.beginInboxRead(inboxSender);
    const foreignRevision = bridge.beginInboxRead(foreignOrgSender);

    // Main calls this only after the existing authenticated inbox path resolves a membership.
    bridge.completeAuthorizedInboxRead(inboxSender, revision, 'org-synthetic');
    bridge.completeAuthorizedInboxRead(foreignOrgSender, foreignRevision, 'org-other-synthetic');
    bridge.dispatch({
      topic: 'conversations', type: 'changed', orgId: 'org-synthetic', id: 'private-thread-id',
      body: { text: 'private message content' },
    } as never);

    expect(inboxSender.deliveries).toEqual([{ channel: 'org-conversations:changed', args: [] }]);
    expect(unrelatedSender.deliveries).toEqual([]);
    expect(foreignOrgSender.deliveries).toEqual([]);
  });

  it('keeps the authorized subscription when a send fails but the sender remains alive', () => {
    // risk: availability and tenant isolation; a transient IPC send failure must not revoke the sender's authorized scope
    const bridge = new ConversationInboxLiveEventBridge();
    const sender = new SyntheticInboxSender();
    const revision = bridge.beginInboxRead(sender, 'org-synthetic');
    bridge.completeAuthorizedInboxRead(sender, revision, 'org-synthetic');

    sender.sendFailure = new Error('synthetic transient send failure');
    bridge.dispatch({ topic: 'conversations', type: 'changed', orgId: 'org-synthetic' });
    expect(sender.deliveries).toEqual([]);

    bridge.dispatch({ topic: 'conversations', type: 'changed', orgId: 'org-synthetic' });
    expect(sender.deliveries).toEqual([{ channel: 'org-conversations:changed', args: [] }]);
  });

  it('forgets a sender destroyed during an invalidation send failure', () => {
    // risk: privacy and lifecycle safety; a destroyed renderer must not retain an authorized live subscription
    const bridge = new ConversationInboxLiveEventBridge();
    const sender = new SyntheticInboxSender();
    const revision = bridge.beginInboxRead(sender, 'org-synthetic');
    bridge.completeAuthorizedInboxRead(sender, revision, 'org-synthetic');

    sender.onSend = () => sender.destroy();
    sender.sendFailure = new Error('synthetic destroyed-sender send failure');
    bridge.dispatch({ topic: 'conversations', type: 'changed', orgId: 'org-synthetic' });
    bridge.dispatch({ topic: 'conversations', type: 'changed', orgId: 'org-synthetic' });

    expect(sender.deliveries).toEqual([]);
  });

  it('preserves a newer pending read and subscription when an older send fails reentrantly', () => {
    // risk: tenant isolation and refresh recovery; an older delivery failure must not erase a newer authorized scope
    const bridge = new ConversationInboxLiveEventBridge();
    const sender = new SyntheticInboxSender();
    const revision = bridge.beginInboxRead(sender, 'org-synthetic-a');
    bridge.completeAuthorizedInboxRead(sender, revision, 'org-synthetic-a');

    let refreshAfterRead = false;
    sender.onSend = () => {
      const newerRevision = bridge.beginInboxRead(sender, 'org-synthetic-b');
      bridge.dispatch({ topic: 'conversations', type: 'changed', orgId: 'org-synthetic-b' });
      refreshAfterRead = bridge.completeAuthorizedInboxRead(sender, newerRevision, 'org-synthetic-b');
    };
    sender.sendFailure = new Error('synthetic reentrant send failure');

    bridge.dispatch({ topic: 'conversations', type: 'changed', orgId: 'org-synthetic-a' });
    expect(refreshAfterRead).toBe(true);

    bridge.dispatch({ topic: 'conversations', type: 'changed', orgId: 'org-synthetic-a' });
    bridge.dispatch({ topic: 'conversations', type: 'changed', orgId: 'org-synthetic-b' });
    expect(sender.deliveries).toEqual([{ channel: 'org-conversations:changed', args: [] }]);
  });

  it('fails closed for other event types, topics, and malformed org scopes', () => {
    // risk: tenant isolation; only authenticated organization-scoped conversation changes may invalidate an inbox
    const bridge = new ConversationInboxLiveEventBridge();
    const sender = new SyntheticInboxSender();
    const revision = bridge.beginInboxRead(sender);
    bridge.completeAuthorizedInboxRead(sender, revision, 'org-synthetic');

    bridge.dispatch({ topic: 'agent-dms', type: 'changed', orgId: 'org-synthetic' });
    bridge.dispatch({ topic: 'conversations', type: 'created', orgId: 'org-synthetic' });
    bridge.dispatch({ topic: 'conversations', type: 'changed' });
    bridge.dispatch({ topic: 'conversations', type: 'changed', orgId: '   ' });
    bridge.dispatch({ topic: 'conversations', type: 'changed', orgId: ' org-synthetic ' });
    bridge.dispatch({ topic: 'conversations', type: 'changed', orgId: 'x'.repeat(257) });

    expect(sender.deliveries).toEqual([]);
  });

  it('revokes on org switch, unmount, and sender destruction without letting a stale read restore access', () => {
    // risk: tenant isolation; stale org reads and destroyed inbox renderers cannot retain live delivery
    const bridge = new ConversationInboxLiveEventBridge();
    const sender = new SyntheticInboxSender();
    const oldRead = bridge.beginInboxRead(sender);
    bridge.completeAuthorizedInboxRead(sender, oldRead, 'org-synthetic-a');

    bridge.unsubscribe(sender); // switch away from org A before starting the B inbox read
    const newRead = bridge.beginInboxRead(sender);
    bridge.completeAuthorizedInboxRead(sender, oldRead, 'org-synthetic-a');
    bridge.completeAuthorizedInboxRead(sender, newRead, 'org-synthetic-b');
    bridge.dispatch({ topic: 'conversations', type: 'changed', orgId: 'org-synthetic-a' });
    bridge.dispatch({ topic: 'conversations', type: 'changed', orgId: 'org-synthetic-b' });
    expect(sender.deliveries).toEqual([{ channel: 'org-conversations:changed', args: [] }]);

    bridge.unsubscribe(sender); // inbox unmount
    bridge.dispatch({ topic: 'conversations', type: 'changed', orgId: 'org-synthetic-b' });
    expect(sender.deliveries).toHaveLength(1);

    const pendingRead = bridge.beginInboxRead(sender);
    bridge.dispatch({ topic: 'conversations', type: 'changed', orgId: 'org-synthetic-c' });
    bridge.unsubscribe(sender); // revoke must discard buffered catch-up before the read can finish
    expect(bridge.completeAuthorizedInboxRead(sender, pendingRead, 'org-synthetic-c')).toBe(false);
    expect(sender.deliveries).toHaveLength(1);

    const mountedRead = bridge.beginInboxRead(sender);
    bridge.completeAuthorizedInboxRead(sender, mountedRead, 'org-synthetic-b');
    const destroyedRead = bridge.beginInboxRead(sender);
    bridge.dispatch({ topic: 'conversations', type: 'changed', orgId: 'org-synthetic-c' });
    sender.destroy();
    expect(bridge.completeAuthorizedInboxRead(sender, destroyedRead, 'org-synthetic-c')).toBe(false);
    bridge.dispatch({ topic: 'conversations', type: 'changed', orgId: 'org-synthetic-b' });
    expect(sender.deliveries).toHaveLength(1);
  });

  it('revokes only the matching subscription for the latest denied read', () => {
    // risk: tenant isolation; a denial for one org or an older request must not revoke another org's authorized live scope
    const bridge = new ConversationInboxLiveEventBridge();
    const sender = new SyntheticInboxSender();
    const firstRead = bridge.beginInboxRead(sender, 'org-synthetic-a');
    bridge.completeAuthorizedInboxRead(sender, firstRead, 'org-synthetic-a');

    const deniedOtherOrgRead = bridge.beginInboxRead(sender, 'org-synthetic-b');
    bridge.rejectUnauthorizedInboxRead(sender, deniedOtherOrgRead, 'org-synthetic-b');
    bridge.dispatch({ topic: 'conversations', type: 'changed', orgId: 'org-synthetic-a' });
    expect(sender.deliveries).toEqual([{ channel: 'org-conversations:changed', args: [] }]);

    const staleDeniedRead = bridge.beginInboxRead(sender, 'org-synthetic-a');
    const newerAuthorizedRead = bridge.beginInboxRead(sender, 'org-synthetic-b');
    bridge.completeAuthorizedInboxRead(sender, newerAuthorizedRead, 'org-synthetic-b');
    bridge.rejectUnauthorizedInboxRead(sender, staleDeniedRead, 'org-synthetic-a');
    bridge.dispatch({ topic: 'conversations', type: 'changed', orgId: 'org-synthetic-b' });
    expect(sender.deliveries).toEqual([
      { channel: 'org-conversations:changed', args: [] },
      { channel: 'org-conversations:changed', args: [] },
    ]);

    const deniedCurrentOrgRead = bridge.beginInboxRead(sender, 'org-synthetic-b');
    bridge.rejectUnauthorizedInboxRead(sender, deniedCurrentOrgRead, 'org-synthetic-b');
    bridge.dispatch({ topic: 'conversations', type: 'changed', orgId: 'org-synthetic-b' });
    expect(sender.deliveries).toHaveLength(2);
  });
});
