// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { LiveEvent } from './liveEventsClient';

export type ConversationServersA2aChannelListener = (channelId: string) => void | Promise<void>;
export type ConversationServersA2aServersListener = () => void | Promise<void>;

/** Converts body-free Cloud channel invalidations into a renderer refetch signal. */
export class ConversationServersLiveEventBridge {
  private readonly channelListeners = new Set<ConversationServersA2aChannelListener>();
  private readonly serversListeners = new Set<ConversationServersA2aServersListener>();
  private serversNotificationRunning = false;
  private serversNotificationPending = false;

  constructor(private readonly publish: (channelId: string) => void) {}

  onChannelChanged(listener: ConversationServersA2aChannelListener): () => void {
    this.channelListeners.add(listener);
    return () => this.channelListeners.delete(listener);
  }

  onServersChanged(listener: ConversationServersA2aServersListener): () => void {
    this.serversListeners.add(listener);
    return () => this.serversListeners.delete(listener);
  }

  /** Local server creation and Cloud org-membership invalidations share one refresh path. */
  notifyServersChanged(): void {
    if (this.serversNotificationRunning) {
      this.serversNotificationPending = true;
      return;
    }
    this.serversNotificationRunning = true;
    void this.runServersNotification();
  }

  dispatch(event: LiveEvent): void {
    if (event.topic !== 'conversations' || event.type !== 'changed') return;
    if (event.id) {
      this.publish(event.id);
      for (const listener of this.channelListeners) this.notify(() => listener(event.id!), 'channel');
    }
    // Org channel messages carry both ids. Only an org-level event without a channel id is a
    // membership/server invalidation; ordinary text chat must not rescan all A2A channels.
    if (event.orgId && !event.id) this.notifyServersChanged();
  }

  private async runServersNotification(): Promise<void> {
    const listeners = [...this.serversListeners];
    await Promise.all(listeners.map(listener => this.notifyAsync(listener, 'server membership')));
    if (this.serversNotificationPending) {
      this.serversNotificationPending = false;
      await this.runServersNotification();
      return;
    }
    this.serversNotificationRunning = false;
  }

  private notify(listener: () => void | Promise<void>, change: string): void {
    try {
      void Promise.resolve(listener()).catch(error => {
        console.warn(`[ConversationServersLiveEventBridge] A2A ${ change } listener failed:`, error instanceof Error ? error.message : 'unknown error');
      });
    } catch (error) {
      console.warn(`[ConversationServersLiveEventBridge] A2A ${ change } listener failed:`, error instanceof Error ? error.message : 'unknown error');
    }
  }

  private async notifyAsync(listener: () => void | Promise<void>, change: string): Promise<void> {
    try { await listener() } catch (error) {
      console.warn(`[ConversationServersLiveEventBridge] A2A ${ change } listener failed:`, error instanceof Error ? error.message : 'unknown error');
    }
  }
}
