// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const runtime = vi.hoisted(() => ({ db: null as any }));

vi.mock('@pkg/agent/database/PostgresClient', () => ({
  postgresClient: {
    query: async(sql: string, values?: unknown[]) => (await runtime.db.query(sql, values)).rows,
    transaction: async(work: (client: any) => Promise<unknown>) => runtime.db.transaction((transaction: any) => work({
      query: (sql: string, values?: unknown[]) => transaction.query(sql, values),
    })),
  },
}));
vi.mock('@pkg/main/sullaCloudAuth', () => ({
  getActiveContractorId: async() => 'account-a',
  getCurrentUserId: async() => 'account-a',
}));
vi.mock('@pkg/main/cloud/cloudSettings', () => ({ getCloudPreferences: async() => ({ enabled: false, conversations: false }) }));
vi.mock('@pkg/main/sync/syncQueue', () => ({ enqueueSyncOp: vi.fn() }));

import { DesktopRelayAgentBridge } from '@pkg/main/cloud/relay/DesktopRelayAgentBridge';
import { DesktopRelayConversationOutbox } from '@pkg/main/cloud/relay/DesktopRelayConversationOutbox';
import { DesktopRelayRequestHandlers } from '@pkg/main/cloud/relay/DesktopRelayRequestHandlers';
import { DesktopRelayTurnScribe } from '@pkg/main/cloud/relay/DesktopRelayTurnScribe';
import { acceptRelayUserTurn, admitRelayThread, deriveMessageId, scribeRelayTurn } from '@pkg/main/sync/syncMirror';

class RelayContinuationFixture {
  readonly db = new PGlite();
  readonly log = { log: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  readonly agentChannel = {
    connect: vi.fn(),
    send: vi.fn(),
    onMessage: vi.fn((_channel: string, handler: (message: { type: string; data?: unknown }) => unknown) => {
      this.agentMessage = handler;
    }),
  };
  readonly transport = { deviceId: 'desktop-device-a', send: vi.fn(), sendUnchecked: vi.fn() };
  readonly timers = {
    now: () => Date.now(),
    setTimeout: () => 1,
    clearTimeout: vi.fn(),
    setInterval: () => 2,
    clearInterval: vi.fn(),
  } as any;
  readonly outbox = new DesktopRelayConversationOutbox(this.transport, this.timers, this.log);
  readonly scribe = new DesktopRelayTurnScribe({
    scribe: turn => scribeRelayTurn(turn),
    acceptUserTurn: turn => acceptRelayUserTurn(turn),
    deriveMessageId: (thread, role, content, ts) => deriveMessageId(thread, role, content, ts),
  }, this.log);
  readonly bridge = new DesktopRelayAgentBridge(
    () => this.agentChannel as any,
    this.outbox,
    this.scribe,
    { registerMobileCard: async() => undefined, allowScopedHistory: async() => false },
    async() => 'desktop-device-a',
    this.log,
  );
  readonly handlers = new DesktopRelayRequestHandlers(
    { deviceId: 'desktop-device-a' },
    async() => 'desktop-device-a',
    this.outbox,
    this.bridge,
    this.scribe,
    () => this.agentChannel as any,
    {
      admitRelayThread,
      validateSelection: async() => ({} as any),
      persistAttachments: async() => [],
      companionRequest: async() => undefined,
      registerMobileCard: async() => undefined,
    },
    this.log,
  );
  agentMessage?: (message: { type: string; data?: unknown }) => unknown;

  async initialize(): Promise<void> {
    runtime.db = this.db;
    await this.db.exec(`
      CREATE TABLE conversation_history (id text, thread_id text, channel_id text);
      CREATE TABLE claude_conversations (
        id text PRIMARY KEY, contractor_id text NOT NULL, title text NOT NULL, status text NOT NULL,
        last_message_at timestamptz NOT NULL, last_message_preview text NOT NULL, unread_count integer NOT NULL,
        created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL,
        relay_workspace_id text, relay_host_device_id text, deleted_at timestamptz
      );
      CREATE TABLE claude_messages (
        id text PRIMARY KEY, contractor_id text NOT NULL, conversation_id text NOT NULL, role text NOT NULL,
        content text NOT NULL, status text NOT NULL, routed_to text NOT NULL,
        created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL,
        deleted_at timestamptz, relay_history_pending jsonb
      );
    `);
  }

  async seedDesktopThread(threadId: string, channelId: string): Promise<void> {
    await this.db.query('INSERT INTO conversation_history (id, thread_id, channel_id) VALUES ($1, $1, $2)', [threadId, channelId]);
  }

  async sendFromMobile(threadId: string, messageId: string): Promise<void> {
    await this.handlers.handleChat({
      type: 'chat', conversationId: threadId, userMessageId: messageId,
      messages: [{ role: 'user', content: 'Continue this desktop thread from Mobile.' }],
    });
  }

  sentFrames(): unknown[] {
    return this.transport.send.mock.calls.map(([frame]) => frame);
  }

  async replyFromAgent(threadId: string, runId = 'mobile-message-1', outcome = 'accepted'): Promise<void> {
    await this.agentMessage?.({ type: 'assistant_message', data: { kind: 'streaming', thread_id: threadId, content: 'The agent resumed this thread.' } });
    await this.agentMessage?.({ type: 'transfer_data', data: { content: 'graph_execution_complete', thread_id: threadId } });
    await this.agentMessage?.({ type: 'relay_dispatch_complete', data: { thread_id: threadId, relayRunId: runId, outcome } });
  }

  async close(): Promise<void> {
    this.outbox.reset();
    await this.db.close();
    runtime.db = null;
  }
}

describe('Desktop relay continuation of existing local chat threads', () => {
  let fixture: RelayContinuationFixture;

  beforeEach(async() => {
    fixture = new RelayContinuationFixture();
    await fixture.initialize();
  });

  afterEach(async() => fixture.close());

  it('dispatches a desktop-created thread from Mobile and relays the agent reply back', async() => {
    // risk: irreversible side effects — a valid mobile continuation must reach the same agent thread, not be rejected or rerun.
    const threadId = 'thread_desktop_mobile';
    const messageId = 'mobile-message-1';
    await fixture.seedDesktopThread(threadId, 'sulla-desktop');
    await fixture.sendFromMobile(threadId, messageId);
    expect(fixture.sentFrames()).toContainEqual({
      type: 'ack', userMessageId: messageId, clientRunId: messageId,
      conversationId: threadId, deviceId: 'desktop-device-a',
    });
    expect(fixture.agentChannel.send).toHaveBeenCalledWith('mobile-relay', expect.objectContaining({
      type: 'user_message',
      data: expect.objectContaining({
        threadId,
        content: 'Continue this desktop thread from Mobile.',
        metadata: expect.objectContaining({ source: 'mobile-relay', conversationId: threadId }),
      }),
    }));

    await fixture.replyFromAgent(threadId);
    expect(fixture.sentFrames()).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'chunk', delta: 'The agent resumed this thread.' }),
      expect.objectContaining({ type: 'message', content: 'The agent resumed this thread.' }),
      expect.objectContaining({ type: 'done', content: 'The agent resumed this thread.', outcome: 'completed' }),
    ]));

    const stored = await fixture.db.query('SELECT id, content FROM claude_messages WHERE id = $1', [messageId]);
    expect(stored.rows).toEqual([{ id: messageId, content: 'Continue this desktop thread from Mobile.' }]);

    await fixture.sendFromMobile(threadId, messageId);
    expect(fixture.sentFrames()).toContainEqual(expect.objectContaining({ type: 'ack', duplicate: true, userMessageId: messageId }));
    expect(fixture.agentChannel.send).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a sub-agent-created thread', 'thread_subagent_mobile', 'codex-sol-worker'],
    ['a desktop thread synced from another device', 'thread_other_device_mobile', 'sulla-desktop'],
  ])('accepts %s from Mobile', async(_description, threadId, channelId) => {
    // risk: irreversible side effects — legitimate agent threads must remain addressable from the paired Mobile sender.
    await fixture.seedDesktopThread(threadId, channelId);
    await fixture.sendFromMobile(threadId, 'mobile-message-2');

    expect(fixture.sentFrames()).toContainEqual(expect.objectContaining({ type: 'ack', conversationId: threadId }));
    expect(fixture.agentChannel.send).toHaveBeenCalledWith('mobile-relay', expect.objectContaining({
      type: 'user_message', data: expect.objectContaining({ threadId }),
    }));
  });

  it('queues a mobile continuation until the current run settles instead of returning thread_busy', async() => {
    // risk: data loss — a cancel/replacement race must keep the new mobile turn until the running graph finishes.
    const threadId = 'thread_midrun_mobile';
    const priorRunId = 'mobile-message-running';
    const nextMessageId = 'mobile-message-queued';
    fixture.bridge.ensureBridged();
    fixture.outbox.registerRun(threadId, priorRunId);
    fixture.outbox.beginRun(threadId);
    fixture.handlers.handleCancel({ type: 'cancel', conversationId: threadId, clientRunId: priorRunId });
    expect(fixture.agentChannel.send).toHaveBeenCalledWith('mobile-relay', expect.objectContaining({
      type: 'stop_run', data: expect.objectContaining({ threadId, relayRunId: priorRunId }),
    }));

    let markWaiting!: () => void;
    const waitingForIdle = new Promise<void>(resolve => { markWaiting = resolve });
    const waitForIdle = fixture.outbox.waitForIdle.bind(fixture.outbox);
    vi.spyOn(fixture.outbox, 'waitForIdle').mockImplementation(thread => {
      markWaiting();
      return waitForIdle(thread);
    });

    const pending = fixture.sendFromMobile(threadId, nextMessageId);
    await waitingForIdle;

    expect(fixture.sentFrames()).toEqual([]);
    expect(fixture.agentChannel.send).not.toHaveBeenCalledWith('mobile-relay', expect.objectContaining({
      type: 'user_message', data: expect.objectContaining({ threadId, relayRunId: nextMessageId }),
    }));

    await fixture.replyFromAgent(threadId, priorRunId, 'stopped');
    await pending;

    expect(fixture.sentFrames()).toContainEqual(expect.objectContaining({
      type: 'ack', userMessageId: nextMessageId, clientRunId: nextMessageId, conversationId: threadId,
    }));
    expect(fixture.agentChannel.send).toHaveBeenCalledWith('mobile-relay', expect.objectContaining({
      type: 'user_message',
      data: expect.objectContaining({ threadId, relayRunId: nextMessageId }),
    }));
    expect(fixture.sentFrames()).not.toContainEqual(expect.objectContaining({ type: 'error', reason: 'thread_busy' }));

    await fixture.replyFromAgent(threadId, nextMessageId);
    expect(fixture.sentFrames()).toContainEqual(expect.objectContaining({
      type: 'done', userMessageId: nextMessageId, clientRunId: nextMessageId,
      content: 'The agent resumed this thread.', outcome: 'completed',
    }));
  });
});
