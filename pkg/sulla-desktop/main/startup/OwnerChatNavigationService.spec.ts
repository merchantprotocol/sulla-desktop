// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it, vi } from 'vitest';

import type { ConversationHistoryRecord } from '@pkg/agent/database/models/ConversationHistoryModel';
import type { OwnerChatNavigationResult } from '@pkg/shared/ownerChatNavigation';
import { OWNER_CHAT_ACK_CHANNEL, OWNER_CHAT_OPEN_CHANNEL, OWNER_CHAT_REQUEST_CHANNEL } from '@pkg/shared/ownerChatNavigation';

import { OwnerChatNavigationService } from './OwnerChatNavigationService';

class FakeIpc {
  readonly handlers = new Map<string, (event: any, payload: unknown) => Promise<OwnerChatNavigationResult>>();
  readonly listeners = new Map<string, (event: any, payload: unknown) => void>();

  handle(channel: string, listener: (event: any, payload: unknown) => Promise<OwnerChatNavigationResult>): void { this.handlers.set(channel, listener); }
  on(channel: string, listener: (event: any, payload: unknown) => void): void { this.listeners.set(channel, listener); }
}

class FakeConversationHistoryRepository {
  constructor(private readonly records: readonly ConversationHistoryRecord[]) {}
  async getById(id: string): Promise<ConversationHistoryRecord | null> { return this.records.find(record => record.id === id) ?? null; }
  async listByThread(threadId: string): Promise<ConversationHistoryRecord[]> { return this.records.filter(record => record.thread_id === threadId); }
}

const historyRecord = (overrides: Partial<ConversationHistoryRecord> = {}): ConversationHistoryRecord => ({
  id: 'root-chat', type: 'graph', status: 'active', message_count: 3, created_at: '', last_active_at: '', updated_at: '',
  pinned: false, archived: false, unread_count: 0, hidden: false, title: 'Root chat', ...overrides,
});

function setup(records: readonly ConversationHistoryRecord[] = [historyRecord()], timeoutMs = 100) {
  const sender = { isDestroyed: () => false } as unknown as Electron.WebContents;
  const foreignSender = { isDestroyed: () => false } as unknown as Electron.WebContents;
  const ownerContents = { isDestroyed: () => false, send: vi.fn() } as unknown as Electron.WebContents;
  const owner = { isDestroyed: () => false, webContents: ownerContents } as unknown as Electron.BrowserWindow;
  const manager = { resolveOwner: vi.fn((source: Electron.WebContents) => source === sender ? owner : null) };
  const ipc = new FakeIpc();
  const service = new OwnerChatNavigationService(manager, new FakeConversationHistoryRepository(records), ipc, timeoutMs, () => 'request-1');
  service.register();
  return { sender, foreignSender, ownerContents, manager, ipc, service };
}

describe('OwnerChatNavigationService', () => {
  it('rejects a sender that is not a registered internal tab view', async() => {
    // risk: arbitrary renderer switches the owner's active chat
    const { ipc, foreignSender, manager, ownerContents } = setup();
    await expect(ipc.handlers.get(OWNER_CHAT_OPEN_CHANNEL)!({ sender: foreignSender }, { conversationId: 'root-chat', title: 'Root' }))
      .rejects.toThrow('Untrusted internal tab caller');
    expect(manager.resolveOwner).toHaveBeenCalledWith(foreignSender);
    expect(ownerContents.send).not.toHaveBeenCalled();
  });

  it.each([
    ['missing', [], { ok: false, reason: 'missing' }],
    ['archived', [historyRecord({ archived: true, status: 'archived' })], { ok: false, reason: 'archived' }],
  ] as const)('returns %s for an unavailable target before sending to the owner', async(_name, records, expected) => {
    // risk: Decide reports success while targeting a chat the user cannot open
    const { ipc, sender, ownerContents } = setup(records);
    await expect(ipc.handlers.get(OWNER_CHAT_OPEN_CHANNEL)!({ sender }, { conversationId: 'root-chat', title: 'Root' })).resolves.toEqual(expected);
    expect(ownerContents.send).not.toHaveBeenCalled();
  });

  it('forwards an owner acknowledgement reason to the caller', async() => {
    // risk: owner-side missing/archived reasons get lost and Decide shows a false success
    const { ipc, sender, ownerContents } = setup();
    const pending = ipc.handlers.get(OWNER_CHAT_OPEN_CHANNEL)!({ sender }, { conversationId: 'root-chat', title: 'Root' });
    await vi.waitFor(() => expect(ownerContents.send).toHaveBeenCalledWith(OWNER_CHAT_REQUEST_CHANNEL, expect.objectContaining({ requestId: 'request-1' })));
    ipc.listeners.get(OWNER_CHAT_ACK_CHANNEL)!({ sender: ownerContents }, {
      requestId: 'request-1', result: { ok: false, reason: 'archived' },
    });
    await expect(pending).resolves.toEqual({ ok: false, reason: 'archived' });
  });

  it('does not accept an acknowledgement from another renderer', async() => {
    // risk: a different renderer can spoof a successful owner focus response
    const { ipc, sender, foreignSender, ownerContents } = setup([historyRecord()], 250);
    const pending = ipc.handlers.get(OWNER_CHAT_OPEN_CHANNEL)!({ sender }, { conversationId: 'root-chat', title: 'Root' });
    await vi.waitFor(() => expect(ownerContents.send).toHaveBeenCalledWith(OWNER_CHAT_REQUEST_CHANNEL, expect.any(Object)));
    ipc.listeners.get(OWNER_CHAT_ACK_CHANNEL)!({ sender: foreignSender }, {
      requestId: 'request-1', result: { ok: true },
    });

    await expect(pending).resolves.toEqual({ ok: false, reason: 'failed' });
  });

  it('returns failed after the bounded acknowledgement window expires', async() => {
    // risk: a dead owner renderer leaves a Decide click pending forever
    vi.useFakeTimers();
    try {
      const { ipc, sender } = setup([historyRecord()], 25);
      const pending = ipc.handlers.get(OWNER_CHAT_OPEN_CHANNEL)!({ sender }, { conversationId: 'root-chat', title: 'Root' });
      await vi.advanceTimersByTimeAsync(26);
      await expect(pending).resolves.toEqual({ ok: false, reason: 'failed' });
    } finally {
      vi.useRealTimers();
    }
  });
});
