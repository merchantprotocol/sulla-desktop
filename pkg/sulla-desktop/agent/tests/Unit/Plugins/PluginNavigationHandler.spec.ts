/*
 * Sulla Desktop · https://sulladesktop.com
 * Copyright (c) 2025-2026 Merchant Protocol LLC.
 * SPDX-License-Identifier: GPL-2.0-or-later
 * "Sulla" is a trademark. See TRADEMARK.md.
 */
import { describe, expect, it } from 'vitest';

import { PluginDecisionNavigation, PluginNavigationHandler, type PluginNavigateIpc, type PluginNavigationTarget } from '@pkg/pages/chat/plugins/PluginNavigationHandler';
import type { PluginHostNavigateEvent } from '@pkg/shared/plugins/PluginHostIpc';

type Listener = (event: unknown, payload: PluginHostNavigateEvent) => void;
class FakeIpc implements PluginNavigateIpc {
  listener: Listener | null = null;
  on(_channel: 'plugin-host:navigate', listener: Listener) { this.listener = listener }
  removeListener() { this.listener = null }
  emit(payload: PluginHostNavigateEvent) { this.listener?.({}, payload) }
}

function setup(overrides: { threadId?: string; active?: boolean; drawerEnabled?: boolean } = {}) {
  const calls: string[] = [];
  const decisionNavigation = new PluginDecisionNavigation({
    drawerEnabled: () => overrides.drawerEnabled !== false,
    showForYou: id => calls.push(`for-you:${ id }`),
    openDecide: id => calls.push(`decide:${ id }`),
  });
  const target: PluginNavigationTarget = {
    threadId:      () => overrides.threadId ?? 'thread-A',
    isActive:      () => overrides.active ?? true,
    messages:      () => [
      { id: 'msg-1', kind: 'user', role: 'user', createdAt: 1, text: 'hi' },
      { id: 'msg-q', kind: 'tool_question', role: 'assistant', createdAt: 2, questionId: 'dec-inline', questions: [], status: 'pending', text: '' },
      { id: 'msg-a', kind: 'tool_approval', role: 'assistant', createdAt: 3, approvalId: 'dec-approval', decision: 'pending', command: 'x' },
    ] as any,
    decisions:     () => [
      { id: 'dec-here', conversationId: 'thread-A', channel: 'sulla', title: 'Here', kind: 'question' },
      { id: 'dec-linked', conversationId: 'thread-agent', channel: 'worker', title: 'Linked', kind: 'approval' },
    ] as any,
    artifacts:     () => [{ id: 'art-1', name: 'Report' }] as any,
    jumpToMessage: id => calls.push(`jump:${ id }`),
    showDecision:  id => { decisionNavigation.open(id) },
    openAgent:     t => { calls.push(`agent:${ t.threadId }:${ t.agentId }`); return true },
    showArtifact:  a => calls.push(`artifact:${ a.id }`),
    openFile:      id => calls.push(`file:${ id }`),
  };
  const ipc = new FakeIpc();
  const handler = new PluginNavigationHandler(ipc, target);
  handler.start();
  return { ipc, handler, calls };
}

describe('PluginNavigationHandler', () => {
  // risk: policy/tenant isolation — a plugin bound to another chat can't move this chat.
  it('ignores navigate events for another thread, a background tab, or a chat with no thread', () => {
    const own = setup();
    own.ipc.emit({ threadId: 'thread-B', kind: 'message', id: 'msg-1' });
    expect(own.calls).toEqual([]);

    const background = setup({ active: false });
    background.ipc.emit({ threadId: 'thread-A', kind: 'message', id: 'msg-1' });
    expect(background.calls).toEqual([]);

    const fresh = setup({ threadId: '' });
    fresh.ipc.emit({ threadId: '', kind: 'file', id: 'file-1' });
    expect(fresh.calls).toEqual([]);
  });

  // risk: business logic — each kind lands on the real core UI path.
  it('routes message, artifact and file jumps to the existing core paths', () => {
    const { ipc, calls } = setup();
    ipc.emit({ threadId: 'thread-A', kind: 'message', id: 'msg-1' });
    ipc.emit({ threadId: 'thread-A', kind: 'message', id: 'msg-missing' });
    ipc.emit({ threadId: 'thread-A', kind: 'artifact', id: 'art-1' });
    ipc.emit({ threadId: 'thread-A', kind: 'artifact', id: 'art-missing' });
    ipc.emit({ threadId: 'thread-A', kind: 'file', id: 'file-1' });
    expect(calls).toEqual(['jump:msg-1', 'artifact:art-1', 'file:file-1']);
  });

  // risk: business logic — a decision opens its transcript card first, else For You or the linked agent's chat.
  it('routes a decision to its transcript card, then For You for this chat, then the linked agent chat', () => {
    const { ipc, calls } = setup();
    ipc.emit({ threadId: 'thread-A', kind: 'decision', id: 'dec-inline' });
    ipc.emit({ threadId: 'thread-A', kind: 'decision', id: 'dec-approval' });
    ipc.emit({ threadId: 'thread-A', kind: 'decision', id: 'dec-here' });
    ipc.emit({ threadId: 'thread-A', kind: 'decision', id: 'dec-linked' });
    ipc.emit({ threadId: 'thread-A', kind: 'decision', id: 'dec-unknown' });
    expect(calls).toEqual(['jump:msg-q', 'jump:msg-a', 'for-you:dec-here', 'agent:thread-agent:worker']);
  });

  // risk: business logic — the optional drawer must not intercept a decision jump when disabled.
  it('opens the real Decide screen for a decision without a transcript card when the drawer is off', () => {
    const { ipc, calls } = setup({ drawerEnabled: false });
    ipc.emit({ threadId: 'thread-A', kind: 'decision', id: 'dec-here' });
    expect(calls).toEqual(['decide:dec-here']);
  });

  it('stops handling after stop()', () => {
    const { ipc, handler, calls } = setup();
    handler.stop();
    ipc.emit({ threadId: 'thread-A', kind: 'message', id: 'msg-1' });
    expect(calls).toEqual([]);
  });
});
