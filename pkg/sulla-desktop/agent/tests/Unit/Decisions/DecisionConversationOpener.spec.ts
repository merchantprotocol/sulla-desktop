// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';

import { DecisionConversationOpener, type OwnerChatNavigator } from '@pkg/pages/chat/decisions/DecisionConversationOpener';
import type { DecisionRecord } from '@pkg/shared/decisions';
import type { OwnerChatNavigationResult } from '@pkg/shared/ownerChatNavigation';

const hiddenWorkerQuestion: DecisionRecord = {
  id: 'hidden-question', conversationId: 'hidden-worker-thread', channel: 'opus-worker', kind: 'question', status: 'pending',
  title: 'Pick a branch', createdAt: 1, expiresAt: 10_000,
  route: { authority: 'any', holderIndex: 1, holderSince: 1, history: [], chain: [
    { threadId: 'manager-thread', channel: 'coding-manager', agentId: 'coding-manager', kind: 'agent' },
    { threadId: 'human-root', channel: 'sulla-desktop', agentId: 'sulla', kind: 'human' },
  ] },
};

function navigator(result: OwnerChatNavigationResult): OwnerChatNavigator & { open: ReturnType<typeof vi.fn> } {
  return { open: vi.fn(async() => result) };
}

describe('DecisionConversationOpener', () => {
  it('asks the owner window to open the root chat that owns a hidden sub-agent', async() => {
    // risk: navigation — Decide must open the visible root chat in the owner window, not the hidden worker thread locally.
    const owner = navigator({ ok: true });
    const opener = new DecisionConversationOpener(owner);

    expect(await opener.open(hiddenWorkerQuestion)).toBe(true);

    expect(owner.open).toHaveBeenCalledWith('human-root', 'Pick a branch');
    expect(opener.errorFor(hiddenWorkerQuestion)).toBeUndefined();
  });

  it.each([
    ['missing', /deleted or is missing/],
    ['archived', /archived/],
    ['failed', /could not be opened/],
  ] as const)('keeps a visible reason when the owner window reports %s', async(reason, message) => {
    // risk: dead click — a chat that cannot open must explain why instead of doing nothing.
    const opener = new DecisionConversationOpener(navigator({ ok: false, reason }));

    expect(await opener.open(hiddenWorkerQuestion)).toBe(false);

    expect(opener.errorFor(hiddenWorkerQuestion)).toMatch(message);
  });

  it('sends one owner-window request when Open is double-clicked', async() => {
    // risk: duplicate tabs — a double click must not ask the owner window to open the chat twice.
    let settle!: (result: OwnerChatNavigationResult) => void;
    const owner = { open: vi.fn(() => new Promise<OwnerChatNavigationResult>(resolve => { settle = resolve; })) };
    const opener = new DecisionConversationOpener(owner);

    const first = opener.open(hiddenWorkerQuestion);
    expect(await opener.open(hiddenWorkerQuestion)).toBe(false);
    settle({ ok: true });
    expect(await first).toBe(true);
    expect(owner.open).toHaveBeenCalledTimes(1);
  });
});
