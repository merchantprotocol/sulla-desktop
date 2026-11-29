// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';

import { DecisionCardTargetResolver, type DecisionCardHop } from '../../../services/DecisionCardTargetResolver';

/** Persisted job ancestry: thread → hop. A thread with no entry is a chat the human talks to directly. */
class AncestryFixture {
  readonly hops = new Map<string, DecisionCardHop>();
  hidden(thread: string, parent: string | null, parentChannel = 'sulla-desktop'): this {
    this.hops.set(thread, { visible: false, parentThreadId: parent, parentChannel });
    return this;
  }

  async cardHop(threadId: string): Promise<DecisionCardHop | null> { return this.hops.get(threadId) ?? null }
}

class Warnings { readonly messages: string[] = []; warn(message: string) { this.messages.push(message) } }

describe('DecisionCardTargetResolver', () => {
  it('walks a hidden chain deeper than 32 levels to its visible root chat', async() => {
    // risk: data accuracy — a deep hidden sub-agent's card must land in the chat the human can see, not on a hidden thread.
    const ancestry = new AncestryFixture();
    for (let depth = 0; depth < 40; depth++) ancestry.hidden(`hidden-${ depth }`, depth === 39 ? 'root-chat' : `hidden-${ depth + 1 }`);
    const warnings = new Warnings();
    const target = await new DecisionCardTargetResolver(ancestry, warnings).resolve({ conversationId: 'hidden-0', channel: 'worker' });
    expect(target).toEqual({ threadId: 'root-chat', channel: 'sulla-desktop' });
    expect(warnings.messages).toEqual([]);
  });

  it('stops at the nearest visible tab above a hidden thread', async() => {
    // risk: data accuracy — a tab agent's own chat is where its sub-agent's question belongs.
    const ancestry = new AncestryFixture().hidden('child', 'tab');
    ancestry.hops.set('tab', { visible: true, parentThreadId: 'root', parentChannel: 'sulla-desktop' });
    await expect(new DecisionCardTargetResolver(ancestry).resolve({ conversationId: 'child', channel: 'worker' }))
      .resolves.toEqual({ threadId: 'tab', channel: 'sulla-desktop' });
  });

  it('breaks a cycle and falls back to a visible conversation in the saved ancestry', async() => {
    // risk: data accuracy — corrupt ancestry must neither loop forever nor return a hidden thread.
    const ancestry = new AncestryFixture().hidden('a', 'b').hidden('b', 'a');
    const warnings = new Warnings();
    const target = await new DecisionCardTargetResolver(ancestry, warnings)
      .resolve({ conversationId: 'a', channel: 'worker', relatedConversationIds: ['a', 'b', 'saved-root'] });
    expect(target.threadId).toBe('saved-root');
    expect(warnings.messages).toEqual([]);
  });

  it('with only hidden conversations known, falls back to the root-most one and warns', async() => {
    // risk: data accuracy — with no visible conversation proven, the card goes to the root-most known one and the gap is logged.
    const ancestry = new AncestryFixture().hidden('a', 'b').hidden('b', 'a').hidden('c', null);
    const warnings = new Warnings();
    const target = await new DecisionCardTargetResolver(ancestry, warnings)
      .resolve({ conversationId: 'a', channel: 'worker', relatedConversationIds: ['a', 'b', 'c'] });
    expect(target.threadId).toBe('c');
    expect(warnings.messages).toHaveLength(1);
  });
});
