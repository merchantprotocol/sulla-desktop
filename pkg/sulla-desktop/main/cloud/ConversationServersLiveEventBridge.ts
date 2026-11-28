// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { LiveEvent } from './liveEventsClient';

export type ConversationServersA2aChannelListener = (channelId: string) => void | Promise<void>;

/** Converts body-free Cloud channel invalidations into a renderer refetch signal. */
export class ConversationServersLiveEventBridge {
  private readonly channelListeners = new Set<ConversationServersA2aChannelListener>();

  constructor(private readonly publish: (channelId: string) => void) {}

  onChannelChanged(listener: ConversationServersA2aChannelListener): () => void {
    this.channelListeners.add(listener);
    return () => this.channelListeners.delete(listener);
  }

  dispatch(event: LiveEvent): void {
    if (event.topic !== 'conversations' || event.type !== 'changed' || !event.id) return;
    this.publish(event.id);
    for (const listener of this.channelListeners) {
      try {
        void Promise.resolve(listener(event.id)).catch(error => {
          console.warn('[ConversationServersLiveEventBridge] A2A listener failed:', error instanceof Error ? error.message : 'unknown error');
        });
      } catch (error) {
        console.warn('[ConversationServersLiveEventBridge] A2A listener failed:', error instanceof Error ? error.message : 'unknown error');
      }
    }
  }
}
