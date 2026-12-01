// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { LiveEvent } from './liveEventsClient';

export type ConversationAgentDmChangedListener = (dmId: string) => void | Promise<void>;

/** Turns body-free `{type:'changed', topic:'agent-dms', id:<dmId>}` invalidations into DM catch-up signals. */
export class ConversationAgentDmLiveEventBridge {
  private readonly listeners = new Set<ConversationAgentDmChangedListener>();

  constructor(private readonly logger: Pick<Console, 'warn'> = console) {}

  onDmChanged(listener: ConversationAgentDmChangedListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  dispatch(event: LiveEvent): void {
    if (event.topic !== 'agent-dms' || event.type !== 'changed') return;
    const dmId = typeof event.id === 'string' ? event.id.trim() : '';
    if (!dmId || dmId.length > 256) return;
    for (const listener of [...this.listeners]) this.notify(listener, dmId);
  }

  private notify(listener: ConversationAgentDmChangedListener, dmId: string): void {
    try {
      void Promise.resolve(listener(dmId)).catch(error => this.warn(error));
    } catch (error) {
      this.warn(error);
    }
  }

  private warn(error: unknown): void {
    this.logger.warn('[ConversationAgentDmLiveEventBridge] Agent DM listener failed:', error instanceof Error ? error.message : 'unknown error');
  }
}
