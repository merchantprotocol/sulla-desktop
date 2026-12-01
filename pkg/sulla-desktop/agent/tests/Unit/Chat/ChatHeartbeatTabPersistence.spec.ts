// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.


import { expect, it } from 'vitest';
import { ChatController } from '@pkg/pages/chat/controller/ChatController';

it('neither hydrates nor serializes an unverified browser heartbeat', () => {
  // risk: a stale tab can restore ON after a human switched a heartbeat off.
  const controller = new ChatController();
  controller.setBackendThreadId('thread-a');
  const config = { intervalMinutes: 7, message: 'Keep moving.', startedAt: 1_000, expiresAt: 21_601_000 };
  const reopened = new ChatController({ hydrateFrom: { ...controller.serialize(), heartbeat: config } });
  expect(reopened.heartbeat.value).toBeNull();
  expect(reopened.confirmHeartbeat({
    ...config, threadId: 'thread-a', enabled: true, startedAt: 1_000, expiresAt: 21_601_000,
    revision: 3, nextAt: 421_000, pending: false,
  })).toBe(true);
  expect(reopened.serialize()).not.toHaveProperty('heartbeat');
  expect(reopened.confirmHeartbeat({
    ...config, threadId: 'thread-b', enabled: true, startedAt: 1_000, expiresAt: 21_601_000,
    revision: 4, nextAt: 421_000, pending: false,
  })).toBe(false);
});
