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

interface PendingInboxRead {
  revision: number;
  requestedOrgId?: string;
  changedOrgIds: Set<string>;
}

const MAX_PENDING_ORG_SCOPES = 64;

/** Routes body-free invalidations and response-scoped catch-ups only after matching authorized inbox reads. */
export class ConversationInboxLiveEventBridge {
  private readonly subscriptions = new Map<ConversationInboxLiveEventSender, AuthorizedInboxSubscription>();
  private readonly readRevisions = new Map<ConversationInboxLiveEventSender, number>();
  private readonly pendingReads = new Map<ConversationInboxLiveEventSender, PendingInboxRead>();
  private readonly destroyedListeners = new Map<ConversationInboxLiveEventSender, () => void>();

  /**
   * Start an inbox read before awaiting Cloud. The revision prevents an older org read from
   * restoring its subscription after a newer inbox request or an explicit renderer revoke.
   */
  beginInboxRead(sender: ConversationInboxLiveEventSender, requestedOrgId?: string): number {
    if (sender.isDestroyed()) return 0;
    if (!this.watchSender(sender)) return 0;
    const revision = (this.readRevisions.get(sender) ?? 0) + 1;
    this.readRevisions.set(sender, revision);
    this.pendingReads.set(sender, {
      revision,
      // The renderer normally supplies the selected org id. When it uses the backend's active-org default,
      // retain the already-authorized scope so a denial cannot affect some other sender or organization.
      requestedOrgId: this.isValidOrgId(requestedOrgId) ? requestedOrgId : this.subscriptions.get(sender)?.orgId,
      changedOrgIds: new Set(),
    });
    return revision;
  }

  /**
   * Call only after the authenticated main-process inbox read returns its resolved membership.
   * Returns a body-free catch-up bit when a matching event arrived before the subscription existed.
   */
  completeAuthorizedInboxRead(sender: ConversationInboxLiveEventSender, revision: number, orgId: string): boolean {
    if (!revision || this.readRevisions.get(sender) !== revision) return false;
    if (sender.isDestroyed()) { this.forgetDestroyedSender(sender); return false; }

    const pendingRead = this.pendingReads.get(sender);
    if (pendingRead?.revision === revision) this.pendingReads.delete(sender);
    if (!this.isValidOrgId(orgId)) return false;

    this.removeSubscription(sender);
    this.subscriptions.set(sender, { orgId, revision });
    return pendingRead?.revision === revision && pendingRead.changedOrgIds.has(orgId);
  }

  /** Drop buffered events after a failed read without allowing an older failure to affect a newer read. */
  abandonInboxRead(sender: ConversationInboxLiveEventSender, revision: number): void {
    if (!revision || this.readRevisions.get(sender) !== revision) return;
    if (this.pendingReads.get(sender)?.revision === revision) this.pendingReads.delete(sender);
  }

  /** Revoke only the matching prior scope after the latest inbox read proves access was denied. */
  rejectUnauthorizedInboxRead(sender: ConversationInboxLiveEventSender, revision: number, requestedOrgId?: string): void {
    if (!revision || this.readRevisions.get(sender) !== revision) return;
    const pendingRead = this.pendingReads.get(sender);
    if (pendingRead?.revision !== revision) return;
    this.pendingReads.delete(sender);
    if (sender.isDestroyed()) { this.forgetDestroyedSender(sender); return; }

    const deniedOrgId = this.isValidOrgId(requestedOrgId) ? requestedOrgId : pendingRead.requestedOrgId;
    if (!deniedOrgId || this.subscriptions.get(sender)?.orgId !== deniedOrgId) return;
    this.removeSubscription(sender);
  }

  /** Revokes delivery on org switch/unmount; any still-pending inbox read becomes stale. */
  unsubscribe(sender: ConversationInboxLiveEventSender): void {
    if (sender.isDestroyed()) { this.forgetDestroyedSender(sender); return; }
    this.readRevisions.set(sender, (this.readRevisions.get(sender) ?? 0) + 1);
    this.pendingReads.delete(sender);
    this.removeSubscription(sender);
  }

  dispatch(event: LiveEvent): void {
    if (event.topic !== 'conversations' || event.type !== 'changed' || !this.isValidOrgId(event.orgId)) return;

    this.rememberPendingChange(event.orgId);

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
        // A send can fail while the sender remains alive; only destruction revokes its lifecycle state.
        if (sender.isDestroyed()) this.forgetDestroyedSender(sender, subscription.revision);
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

  /** Keep a bounded set while reads are in flight; completion matches it only to the resolved membership. */
  private rememberPendingChange(orgId: string): void {
    for (const [sender, pendingRead] of this.pendingReads) {
      if (pendingRead.revision !== this.readRevisions.get(sender)) {
        this.pendingReads.delete(sender);
        continue;
      }
      if (sender.isDestroyed()) {
        this.forgetDestroyedSender(sender);
        continue;
      }
      // An existing same-org subscription already delivered this event directly.
      if (this.subscriptions.get(sender)?.orgId === orgId || pendingRead.changedOrgIds.has(orgId)) continue;
      if (pendingRead.changedOrgIds.size >= MAX_PENDING_ORG_SCOPES) {
        const oldestOrgId = pendingRead.changedOrgIds.values().next().value;
        if (typeof oldestOrgId === 'string') pendingRead.changedOrgIds.delete(oldestOrgId);
      }
      pendingRead.changedOrgIds.add(orgId);
    }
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

  private forgetDestroyedSender(sender: ConversationInboxLiveEventSender, expectedRevision?: number): void {
    // A stale dispatch must not clear reads or subscriptions installed reentrantly at a newer revision.
    if (expectedRevision !== undefined && this.readRevisions.get(sender) !== expectedRevision) return;
    this.removeSubscription(sender);
    this.pendingReads.delete(sender);
    this.readRevisions.delete(sender);
    const onDestroyed = this.destroyedListeners.get(sender);
    this.destroyedListeners.delete(sender);
    if (onDestroyed && !sender.isDestroyed()) {
      try { sender.removeListener('destroyed', onDestroyed); } catch { /* sender is gone */ }
    }
  }
}
