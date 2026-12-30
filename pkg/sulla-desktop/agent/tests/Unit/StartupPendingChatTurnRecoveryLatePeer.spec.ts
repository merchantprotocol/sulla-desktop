// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import type { PendingChatTurnRecord } from '../../database/repositories/PendingChatTurnRepository';
import { StartupPendingChatTurnRecoveryService } from '../../services/StartupPendingChatTurnRecoveryService';

describe('StartupPendingChatTurnRecoveryService late peer monitoring', () => {
  // Story: Jonathon's waiting chat is recovered when another runtime starts after this runtime and later dies.
  // Asked: 2026-12-23 · Source: A9 builder final risk M6 / restart-resume acceptance
  // Catches: the startup watcher exiting before a later peer runtime can acquire and abandon pending work.
  it('M6 notices a peer that starts after the initial watcher found no live owners', async() => {
    let rows: PendingChatTurnRecord[] = [];
    let continuePolling!: () => void;
    const turns = {
      findDeadOwned: vi.fn(async() => rows),
      settleDeadOwned: vi.fn(async() => true),
    };
    const wait = vi.fn(() => new Promise<void>(resolve => { continuePolling = resolve }));
    const service = new StartupPendingChatTurnRecoveryService(turns, 'first-runtime', {
      read: async() => ({ answered: new Set(), handedOff: new Set() }),
    }, { pollIntervalMs: 1, wait });

    await service.start();
    expect(turns.findDeadOwned).toHaveBeenCalledTimes(1);
    rows = [{
      channelId: 'sulla-desktop', threadId: 'late-peer-thread', sendId: 'late-peer-send',
      triggerType: 'user_message', message: 'recover me', metadata: {},
      status: 'pending', claimOwner: 'late-peer', acceptSeq: 1, resumeAttempts: 0,
      createdAt: new Date().toISOString(), stale: false,
    }];
    continuePolling();
    await vi.waitFor(() => expect(turns.settleDeadOwned).toHaveBeenCalledWith(rows[0], 'first-runtime', 'requeued'));
    service.stop();
  });
});
