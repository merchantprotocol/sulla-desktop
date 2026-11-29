// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { ConversationCreateSubmitGate } from './ConversationCreateSubmitGate';

describe('ConversationCreateSubmitGate', () => {
  it('refuses a second claim while the first create request is in flight', () => {
    // risk: duplicate creation; a double click must not create two servers or channels
    const gate = new ConversationCreateSubmitGate();
    expect(gate.claim()).toBe(true);
    gate.observe({ busy: true });
    expect(gate.claim()).toBe(false);
  });

  it('allows a retry only after the parent reports the request failed', () => {
    // risk: stuck dialog; a failed create must be retryable, exactly once more
    const gate = new ConversationCreateSubmitGate();
    gate.claim();
    gate.observe({ busy: true });
    gate.observe({ busy: false, error: 'Sulla Cloud is unreachable.' });
    expect(gate.claim()).toBe(true);
    expect(gate.claim()).toBe(false);
  });

  it('keeps the claim when an old error is still showing before the new request starts', () => {
    // risk: duplicate creation; a stale error from the previous attempt must not reopen the gate
    const gate = new ConversationCreateSubmitGate();
    gate.claim();
    gate.observe({ busy: false, error: 'Previous failure' });
    expect(gate.claim()).toBe(false);
  });
});
