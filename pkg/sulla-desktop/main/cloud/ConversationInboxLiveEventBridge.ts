// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { LiveEvent } from './liveEventsClient';

export interface ConversationInboxLiveEventSender {
  isDestroyed(): boolean;
  send(channel: string): void;
  once(event: 'destroyed', listener: () => void): unknown;
  removeListener(event: 'destroyed', listener: () => void): unknown;
}

interface AuthorizedInboxSubscription {
  orgId: string;
  revision: number;
}

/** Routes body-free invalidations only to renderers with a current, authorized inbox read. */
export class ConversationInboxLiveEventBridge {
  private readonly subscriptions = new Map<ConversationInboxLiveEventSender, AuthorizedInboxSubscription>();
  private readonly readRevisions = new Map<ConversationInboxLiveEventSender, number>();
  private readonly destroyedListeners = new Map<ConversationInboxLiveEventSender, () => void>();

  /**
   * Start an inbox read before awaiting Cloud. The revision prevents an older org read from
   * restoring its subscription after a newer inbox request or an explicit renderer revoke.
   */
  beginInboxRead(sender: ConversationInboxLiveEventSender): number {
    if (sender.isDestroyed()) return 0;
    if (!this.watchSender(sender)) return 0;
    const revision = (this.readRevisions.get(sender) ?? 0) + 1;
    this.readRevisions.set(sender, revision);
    return revision;
  }

  /** Call only after the authenticated main-process inbox read returns its resolved membership. */
  completeAuthorizedInboxRead(sender: ConversationInboxLiveEventSender, revision: number, orgId: string): void {
    if (!revision || this.readRevisions.get(sender) !== revision || sender.isDestroyed() || !this.isValidOrgId(orgId)) return;

    this.removeSubscription(sender);
    this.subscriptions.set(sender, { orgId, revision });
  }

  /** Revokes delivery on org switch/unmount; any still-pending inbox read becomes stale. */
  unsubscribe(sender: ConversationInboxLiveEventSender): void {
    if (sender.isDestroyed()) { this.forgetDestroyedSender(sender); return; }
    this.readRevisions.set(sender, (this.readRevisions.get(sender) ?? 0) + 1);
    this.removeSubscription(sender);
  }

  dispatch(event: LiveEvent): void {
    if (event.topic !== 'conversations' || event.type !== 'changed' || !this.isValidOrgId(event.orgId)) return;

    for (const [sender, subscription] of this.subscriptions) {
      if (subscription.orgId !== event.orgId) continue;
      if (sender.isDestroyed()) {
        this.forgetDestroyedSender(sender, subscription.revision);
        continue;
      }
      try {
        // The sender already knows its active org. Do not retransmit org, conversation, or message IDs.
        sender.send('org-conversations:changed');
      } catch {
        this.forgetDestroyedSender(sender, subscription.revision);
      }
    }
  }

  private isValidOrgId(orgId: unknown): orgId is string {
    return typeof orgId === 'string' && !!orgId && orgId.trim() === orgId && orgId.length <= 256;
  }

  private removeSubscription(sender: ConversationInboxLiveEventSender): void {
    const subscription = this.subscriptions.get(sender);
    if (!subscription) return;
    this.subscriptions.delete(sender);
  }

  private watchSender(sender: ConversationInboxLiveEventSender): boolean {
    if (this.destroyedListeners.has(sender)) return true;
    const onDestroyed = (): void => this.forgetDestroyedSender(sender);
    try {
      sender.once('destroyed', onDestroyed);
      this.destroyedListeners.set(sender, onDestroyed);
      return true;
    } catch {
      return false;
    }
  }

  private forgetDestroyedSender(sender: ConversationInboxLiveEventSender): void {
    this.removeSubscription(sender);
    this.readRevisions.delete(sender);
    const onDestroyed = this.destroyedListeners.get(sender);
    this.destroyedListeners.delete(sender);
    if (onDestroyed && !sender.isDestroyed()) {
      try { sender.removeListener('destroyed', onDestroyed); } catch { /* sender is gone */ }
    }
  }
}
