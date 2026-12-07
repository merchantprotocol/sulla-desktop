// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

import { ChatStallTraceClient } from './ChatStallTraceClient';

describe('ChatStallTraceClient', () => {
  it('projects only renderer phases and bounded metadata before IPC', () => {
    // risk: privacy — prompts, results, and backend-only lifecycle claims never cross the renderer trace bridge.
    let sent: unknown;
    const client = new ChatStallTraceClient({ send: (_channel, payload) => { sent = payload } });
    client.record({
      threadId: 'thread_1700000000000_1', phase: 'stall_enter', indicator: 'bubble', transition: 'entered',
      clientRunId: 'synthetic-client-run', at: 1_000,
      runId: 'CANARY_FORGED_RUN', callId: 'CANARY_CALL', prompt: 'CANARY_PRIVATE_PROMPT',
    } as any);
    expect(JSON.stringify(sent)).not.toContain('CANARY_');
    expect(sent).toMatchObject({ threadId: 'thread_1700000000000_1', phase: 'stall_enter', indicator: 'bubble', transition: 'entered' });
    expect(sent).not.toHaveProperty('runId');
    expect(sent).not.toHaveProperty('callId');
  });

  it('contains a synchronous IPC send failure so Stop and indicator updates continue', () => {
    // risk: cancellation — telemetry failure must not interrupt the user’s Stop action.
    const client = new ChatStallTraceClient({
      send: () => { throw new Error('synthetic IPC failure') },
    });
    expect(() => client.record({ threadId: 'thread_1700000000000_1', phase: 'stop_snapshot', source: 'user_stop' })).not.toThrow();
  });
});
