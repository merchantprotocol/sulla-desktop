// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { afterEach, describe, expect, it, vi } from 'vitest';

import '../../Support/TestHomeEnv';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false }, safeStorage: {} }));

afterEach(() => vi.restoreAllMocks());

describe('resume snapshot transport', () => {
  // Story: Jonathon's restart snapshot request returns once without the backend consuming its own reply as another request.
  // Asked: 2026-12-23 · Source: A9 review finding N-MF1 / acceptance A9
  // Catches: using the request type for the reply recursively dispatching snapshots forever on the in-memory IPC bus.
  it('N-MF1 dispatches one request and emits one distinct result without a request loop', async() => {
    const { BackendGraphWebSocketService } = await import('../../../services/BackendGraphWebSocketService');
    const { IpcMessageBus } = await import('../../../services/IpcMessageBus');
    const bus = new IpcMessageBus();
    const channel = 'sulla-desktop';
    const threadId = 'restart-thread';
    const service = Object.create(BackendGraphWebSocketService.prototype) as any;
    service.wsService = bus;
    service.pendingChatTurns = {
      resumeSnapshot: vi.fn(async() => []),
      failedResumeAttempts: vi.fn(async() => []),
    };

    const enteredTypes: string[] = [];
    const pending: Promise<void>[] = [];
    const handle = vi.fn((message: any) => {
      enteredTypes.push(message.type);
      const work = service.handleChannelMessage(channel, 'sulla-desktop', message);
      pending.push(work);
      return work;
    });
    const outbound: any[] = [];
    bus.onMessage(channel, handle);
    bus.setOutboundListener((_target, message) => outbound.push(message));

    await bus.send(channel, { type: 'resume_snapshot', data: { threadId } });
    await Promise.all(pending);

    expect(service.pendingChatTurns.resumeSnapshot).toHaveBeenCalledExactlyOnceWith(channel, threadId);
    expect(service.pendingChatTurns.failedResumeAttempts).toHaveBeenCalledExactlyOnceWith(channel, threadId);
    expect(enteredTypes.filter(type => type === 'resume_snapshot')).toHaveLength(1);
    expect(enteredTypes).toEqual(['resume_snapshot', 'resume_snapshot_result']);
    expect(handle).toHaveBeenCalledTimes(2);
    expect(outbound.filter(message => message.type === 'resume_snapshot_result')).toEqual([
      expect.objectContaining({ type: 'resume_snapshot_result', data: { threadId, turns: [], failedTurns: [] } }),
    ]);
  });

  // Story: Jonathon's restart recovery proof metadata stays bounded while retaining every newest distinct pending send id.
  // Asked: 2026-12-23 · Source: A9 review finding SF5 / acceptance A9
  // Catches: unbounded thread-state growth or duplicate proof ids evicting newer evidence.
  it('SF5 retains only the newest 200 distinct proof ids', async() => {
    const { BackendGraphWebSocketService } = await import('../../../services/BackendGraphWebSocketService');
    const service = Object.create(BackendGraphWebSocketService.prototype) as any;
    const ids = Array.from({ length: 205 }, (_, index) => `proof-${ index }`);
    const state = { metadata: { answeredPendingUserTurnIds: [...ids.slice(0, 5), 'proof-4'] } } as any;

    service.stampPendingTurnProof(state, 'answeredPendingUserTurnIds', [...ids.slice(5), 'proof-204']);

    expect(state.metadata.answeredPendingUserTurnIds).toHaveLength(200);
    expect(new Set(state.metadata.answeredPendingUserTurnIds).size).toBe(200);
    expect(state.metadata.answeredPendingUserTurnIds).toEqual(ids.slice(5));
  });
});
