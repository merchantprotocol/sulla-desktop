// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

import { DecisionCardTargetResolver, type DecisionCardHop } from '../../../services/DecisionCardTargetResolver';

class AncestryFixture {
  readonly hops = new Map<string, DecisionCardHop>();
  async cardHop(threadId: string): Promise<DecisionCardHop | null> { return this.hops.get(threadId) ?? null }
}

describe('DecisionCardTargetResolver', () => {
  it('delivers a hidden worker card to its direct hidden manager, not the visible root', async() => {
    // risk: routing — a hidden parent still owns its worker's question; visibility must not skip it for the human root.
    const ancestry = new AncestryFixture();
    ancestry.hops.set('worker', { visible: false, parentThreadId: 'manager', parentChannel: 'manager-channel' });
    ancestry.hops.set('manager', { visible: false, parentThreadId: 'root', parentChannel: 'root-channel' });

    await expect(new DecisionCardTargetResolver(ancestry).resolve({ conversationId: 'worker', channel: 'worker-channel' }))
      .resolves.toEqual({ threadId: 'manager', channel: 'manager-channel' });
  });

  it('uses a direct parent chat even when the parent is visible', async() => {
    // risk: routing — direct chat children should keep the card in the parent chat.
    const ancestry = new AncestryFixture();
    ancestry.hops.set('child', { visible: false, parentThreadId: 'parent-chat', parentChannel: 'sulla-desktop' });

    await expect(new DecisionCardTargetResolver(ancestry).resolve({ conversationId: 'child', channel: 'worker-channel' }))
      .resolves.toEqual({ threadId: 'parent-chat', channel: 'sulla-desktop' });
  });

  it('uses the asker thread only when persisted ancestry has no parent', async() => {
    // risk: routing — a missing ancestry hop must not fabricate a different answer recipient.
    const ancestry = new AncestryFixture();
    await expect(new DecisionCardTargetResolver(ancestry).resolve({ conversationId: 'root-chat', channel: 'sulla-desktop' }))
      .resolves.toEqual({ threadId: 'root-chat', channel: 'sulla-desktop' });
  });
});
