// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { LiveEvent } from './liveEventsClient';

/** Publishes a body-free organization scope for the renderer to refetch its own inbox. */
export class ConversationInboxLiveEventBridge {
  constructor(private readonly publish: (orgId: string) => void) {}

  dispatch(event: LiveEvent): void {
    if (event.topic !== 'conversations' || event.type !== 'changed') return;
    const orgId = typeof event.orgId === 'string' ? event.orgId : '';
    if (!orgId || orgId.trim() !== orgId || orgId.length > 256) return;

    // Do not forward message ids, bodies, or other live payload data to renderer windows.
    this.publish(orgId);
  }
}
