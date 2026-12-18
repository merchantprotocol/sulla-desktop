// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { expect, it, vi } from 'vitest';

import { ToolCallLogWriter } from '@pkg/agent/services/ToolCallLogWriter';

// risk: secret exposure and payload integrity — tool calls must redact arguments while preserving full results and call IDs synchronously.
it('redacts arguments, forwards full tool results and call IDs, and returns append confirmation', () => {
  const appended: Array<{ conversationId: string; event: Record<string, unknown> }> = [];
  const append = vi.fn((conversationId: string, event: Record<string, unknown>) => {
    appended.push({ conversationId, event });
    return true;
  });
  const redactArgs = vi.fn((_name: string, args: unknown) => ({ ...(args as Record<string, unknown>), secret: '[REDACTED]' }));
  const writer = new ToolCallLogWriter(append, redactArgs);

  expect(writer.write('live', 'vault_set_credential', { secret: 'SYNTHETIC_SECRET', safe: 'visible' }, 'large result', 'call-1')).toBe(true);
  expect(redactArgs).toHaveBeenCalledWith('vault_set_credential', { secret: 'SYNTHETIC_SECRET', safe: 'visible' });
  expect(appended).toHaveLength(1);
  expect(appended[0]).toMatchObject({
    conversationId: 'live',
    event: {
      type: 'tool_call',
      toolName: 'vault_set_credential',
      args: { secret: '[REDACTED]', safe: 'visible' },
      result: 'large result',
      toolCallId: 'call-1',
    },
  });
});

// risk: wallet seal enforcement — a refused or wallet-excluded append must propagate false to callers.
it('propagates false when the underlying append refuses the event', () => {
  const writer = new ToolCallLogWriter(() => false, (_name, args) => args);

  expect(writer.write('wallet-thread', 'fetch', { url: 'http://localhost:4777/api' }, 'excluded')).toBe(false);
});
