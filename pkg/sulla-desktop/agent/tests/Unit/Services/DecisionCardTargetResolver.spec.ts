// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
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
    ancestry.hops.set('worker', { promotedToTab: false, parentThreadId: 'manager', parentChannel: 'manager-channel' });
    ancestry.hops.set('manager', { promotedToTab: false, parentThreadId: 'root', parentChannel: 'root-channel' });

    await expect(new DecisionCardTargetResolver(ancestry).resolve({ conversationId: 'worker', channel: 'worker-channel' }))
      .resolves.toEqual({ threadId: 'manager', channel: 'manager-channel' });
  });

  it('uses a direct parent chat even when the parent is visible', async() => {
    // risk: routing — direct chat children should keep the card in the parent chat.
    const ancestry = new AncestryFixture();
    ancestry.hops.set('child', { promotedToTab: false, parentThreadId: 'parent-chat', parentChannel: 'sulla-desktop' });

    await expect(new DecisionCardTargetResolver(ancestry).resolve({ conversationId: 'child', channel: 'worker-channel' }))
      .resolves.toEqual({ threadId: 'parent-chat', channel: 'sulla-desktop' });
  });

  it('uses the asker thread only when persisted ancestry has no parent', async() => {
    // risk: routing — a missing ancestry hop must not fabricate a different answer recipient.
    const ancestry = new AncestryFixture();
    await expect(new DecisionCardTargetResolver(ancestry).resolve({ conversationId: 'root-chat', channel: 'sulla-desktop' }))
      .resolves.toEqual({ threadId: 'root-chat', channel: 'sulla-desktop' });
  });

  it('keeps a promoted hidden task card in its own tab rather than its originating parent', async() => {
    // risk: routing — a hidden task promoted to a tab owns its decision cards while that tab is open.
    const ancestry = new AncestryFixture();
    ancestry.hops.set('promoted-tab', { promotedToTab: true, parentThreadId: 'origin-parent', parentChannel: 'sulla-desktop' });

    await expect(new DecisionCardTargetResolver(ancestry).resolve({ conversationId: 'promoted-tab', channel: 'sulla-desktop' }))
      .resolves.toEqual({ threadId: 'promoted-tab', channel: 'sulla-desktop' });
  });

  it('returns a card to the parent thread once the promoted tab has closed', async() => {
    // risk: routing — a closed tab must not keep capturing cards the human can no longer see.
    const ancestry = new AncestryFixture();
    ancestry.hops.set('closed-tab', { promotedToTab: false, parentThreadId: 'origin-parent', parentChannel: 'sulla-desktop' });

    await expect(new DecisionCardTargetResolver(ancestry).resolve({ conversationId: 'closed-tab', channel: 'worker-channel' }))
      .resolves.toEqual({ threadId: 'origin-parent', channel: 'sulla-desktop' });
  });

  it('routes a hidden sub-agent under a promoted tab to that tab as its immediate parent', async() => {
    // risk: routing — a hidden worker's card belongs in its immediate parent's thread, not its own hidden thread.
    const ancestry = new AncestryFixture();
    ancestry.hops.set('hidden-worker', { promotedToTab: false, parentThreadId: 'promoted-tab', parentChannel: 'sulla-desktop' });
    ancestry.hops.set('promoted-tab', { promotedToTab: true, parentThreadId: 'origin-parent', parentChannel: 'sulla-desktop' });

    await expect(new DecisionCardTargetResolver(ancestry).resolve({ conversationId: 'hidden-worker', channel: 'worker-channel' }))
      .resolves.toEqual({ threadId: 'promoted-tab', channel: 'sulla-desktop' });
  });
});
