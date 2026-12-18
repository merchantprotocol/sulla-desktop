// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

const loadThreadStateMock = vi.fn();

vi.mock('@pkg/agent/nodes/ThreadStateStore', () => ({
  loadThreadState: (...args: unknown[]) => loadThreadStateMock(...args),
}));

import {
  FilesAppChatRelay,
  type FilesAppAgentLookupPort,
  type FilesAppChatHistoryPort,
  type FilesAppChatWsMessage,
  type FilesAppChatWsPort,
  type FilesAppSleepHoldPort,
} from '@pkg/main/filesApp/FilesAppChatRelay';
import { FilesAppRateLimiter } from '@pkg/main/filesApp/FilesAppRateLimiter';
import type { FilesAppSessionRecord } from '@pkg/main/filesApp/FilesAppSessionRegistry';
import {
  FILES_APP_MAX_CONTEXT_BYTES,
  type FilesAppChatEvent,
  type FilesAppChatMessage,
  type FilesAppManifest,
} from '@pkg/shared/filesAppBridge';

function makeManifest(overrides: Partial<FilesAppManifest> = {}): FilesAppManifest {
  return {
    version:      1,
    name:         'Goal Journal',
    description:  'Morning report and check-in funnel',
    entry:        'morning-report.html',
    pages:        ['checkin.html'],
    allowedPages: ['morning-report.html', 'checkin.html'],
    files:        {
      enabled:      true,
      read:         ['.json'],
      write:        ['.json'],
      maxFileBytes: 1024 * 1024,
    },
    chat: {
      enabled:           true,
      agentId:           'goal-coach',
      allowedThreadKeys: ['morning-report', 'checkin'],
      maxTurnsPerMinute: 4,
      maxMessageBytes:   128,
    },
    ...overrides,
  };
}

function makeSession(overrides: Partial<FilesAppSessionRecord> = {}): FilesAppSessionRecord {
  return {
    sessionId:          'sess_chat_1',
    ownerWebContentsId: 101,
    authorityId:        'acct_alpha',
    grantId:            'grant_goal_journal',
    collectionId:       'col_home',
    rootFolder:         'Projects/goal-journal',
    manifestSha256:     'a'.repeat(64),
    manifest:           makeManifest(),
    activePage:         'morning-report.html',
    resolvedFileId:     'file_morning',
    previewToken:       'tok_morning',
    nonce:              'b'.repeat(64),
    createdAt:          1_765_100_000_000,
    ...overrides,
  };
}

function makeHarness(overrides: {
  agentLookup?:  FilesAppAgentLookupPort;
  historyStore?: FilesAppChatHistoryPort;
  now?:          () => number;
} = {}) {
  const sent: { channel: string; payload: Record<string, unknown> }[] = [];
  let listener: ((msg: FilesAppChatWsMessage) => void) | null = null;
  const unsubscribed = vi.fn();
  const wsSendImpl = vi.fn(async (channel: string, payload: Record<string, unknown>) => {
    sent.push({ channel, payload });
  });

  const ws: FilesAppChatWsPort = {
    connect:   vi.fn(),
    send:      wsSendImpl,
    onMessage: vi.fn((_channel, handler) => {
      listener = handler;

      return () => {
        listener = null;
        unsubscribed();
      };
    }),
    isConnected: () => true,
  };

  const agentLookup: FilesAppAgentLookupPort = overrides.agentLookup ?? {
    findBySlug: vi.fn(async (slug: string) => (slug === 'goal-coach' ? { slug, enabled: true, status: 'active' } : null)),
  };

  const historyStore: FilesAppChatHistoryPort = overrides.historyStore ?? {
    loadThreadMessages: vi.fn(async () => []),
  };

  const acquiredHolds: string[] = [];
  const releasedHolds: string[] = [];
  const sleepHold: FilesAppSleepHoldPort = {
    acquire: vi.fn((id: string) => { acquiredHolds.push(id); }),
    release: vi.fn((id: string) => { releasedHolds.push(id); }),
  };

  let clockMs = 1_765_200_000_000;
  const now = overrides.now ?? (() => clockMs);
  const rateLimiter = new FilesAppRateLimiter(now);
  const relay = new FilesAppChatRelay({
    ws,
    agentLookup,
    historyStore,
    rateLimiter,
    sleepHold,
    now,
  });

  return {
    relay,
    ws,
    wsSendImpl,
    sent,
    agentLookup,
    historyStore,
    sleepHold,
    acquiredHolds,
    releasedHolds,
    rateLimiter,
    unsubscribed,
    advanceClock(ms: number) {
      clockMs += ms;
    },
    deliver(msg: FilesAppChatWsMessage) {
      listener?.(msg);
    },
  };
}

describe('FilesAppChatRelay', () => {
  // Story: Files App chat fails closed when the pinned agent is missing, disabled, archived, or tries to target the default sulla-desktop agent
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md & ACCEPTANCE.md (Story 4 fail-closed agent pinning)
  // Catches: silent fallback to default sulla-desktop agent or running turns against disabled/missing/archived agents
  it('fails closed on missing, disabled, archived, throwing, or forbidden sulla-desktop agents', async () => {
    const lookupFn = vi.fn(async (slug: string) => {
      if (slug === 'disabled-agent') return { slug, enabled: false, status: 'active' };
      if (slug === 'archived-agent') return { slug, enabled: true, status: 'archive' };
      if (slug === 'throwing-agent') throw new Error('db down');
      if (slug === 'goal-coach') return { slug, enabled: true, status: 'active' };

      return null;
    });
    const { relay, sent } = makeHarness({ agentLookup: { findBySlug: lookupFn } });

    await expect(relay.checkAgentAvailable(null)).resolves.toMatchObject({ ok: false, code: 'AGENT_UNAVAILABLE' });
    await expect(relay.checkAgentAvailable('')).resolves.toMatchObject({ ok: false, code: 'AGENT_UNAVAILABLE' });
    await expect(relay.checkAgentAvailable('sulla-desktop')).resolves.toMatchObject({ ok: false, code: 'AGENT_UNAVAILABLE' });
    await expect(relay.checkAgentAvailable('Bad/Slug')).resolves.toMatchObject({ ok: false, code: 'AGENT_UNAVAILABLE' });
    await expect(relay.checkAgentAvailable('missing-agent')).resolves.toMatchObject({ ok: false, code: 'AGENT_UNAVAILABLE' });
    await expect(relay.checkAgentAvailable('disabled-agent')).resolves.toMatchObject({ ok: false, code: 'AGENT_UNAVAILABLE' });
    await expect(relay.checkAgentAvailable('archived-agent')).resolves.toMatchObject({ ok: false, code: 'AGENT_UNAVAILABLE' });
    await expect(relay.checkAgentAvailable('throwing-agent')).resolves.toMatchObject({ ok: false, code: 'AGENT_UNAVAILABLE' });
    await expect(relay.checkAgentAvailable('goal-coach')).resolves.toEqual({ ok: true, agentId: 'goal-coach' });

    // Sending with a session pinned to sulla-desktop never dispatches a WS frame.
    const defaultAgentSession = makeSession({
      manifest: makeManifest({
        chat: {
          enabled:           true,
          agentId:           'sulla-desktop',
          allowedThreadKeys: ['checkin'],
          maxTurnsPerMinute: 4,
          maxMessageBytes:   128,
        },
      }),
    });
    const sendRes = await relay.send(defaultAgentSession, { threadKey: 'checkin', text: 'hi' }, () => undefined);

    expect(sendRes).toMatchObject({ ok: false, code: 'AGENT_UNAVAILABLE' });
    expect(sent).toHaveLength(0);
  });

  // Story: Live chat streams deltas and final messages strictly within a main-process scoped threadId and releases locks + sleep holds on completion
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md & ACCEPTANCE.md (Story 4 streaming & thread isolation)
  // Catches: cross-thread frame leakage, protocol tag leakage, double turns while in flight, or leaked sleep holds after completion
  it('scopes threadIds in main process, filters inbound WS frames, streams lifecycle events, and releases sleep holds', async () => {
    const h = makeHarness();
    const session = makeSession();
    const events: FilesAppChatEvent[] = [];

    // Rejects disallowed thread keys, invalid syntax, empty text, oversized text, and oversized/non-object context.
    await expect(h.relay.send(session, { threadKey: 'evil-thread', text: 'hi' }, () => undefined)).resolves.toMatchObject({ ok: false, code: 'FORBIDDEN' });
    await expect(h.relay.send(session, { threadKey: '../bad', text: 'hi' }, () => undefined)).resolves.toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
    await expect(h.relay.send(session, { threadKey: 'checkin', text: '   ' }, () => undefined)).resolves.toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
    await expect(h.relay.send(session, { threadKey: 'checkin', text: 'a'.repeat(129) }, () => undefined)).resolves.toMatchObject({ ok: false, code: 'TOO_LARGE' });
    await expect(h.relay.send(session, { threadKey: 'checkin', text: 'ok', context: ['bad'] as unknown as Record<string, unknown> }, () => undefined)).resolves.toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
    await expect(h.relay.send(session, { threadKey: 'checkin', text: 'ok', context: { big: 'x'.repeat(FILES_APP_MAX_CONTEXT_BYTES) } }, () => undefined)).resolves.toMatchObject({ ok: false, code: 'TOO_LARGE' });

    const sentRes = await h.relay.send(
      session,
      { threadKey: 'checkin', text: 'Morning answers', context: { stage: 2 } },
      (ev) => events.push(ev),
    );

    expect(sentRes.ok).toBe(true);
    if (!sentRes.ok) return;
    const expectedThreadId = 'files-app:grant_goal_journal:checkin';

    expect(sentRes.data.threadId).toBe(expectedThreadId);
    expect(h.acquiredHolds).toEqual([`files-app:${ expectedThreadId }`]);
    expect(h.sent[0]).toMatchObject({
      channel: 'sulla-desktop',
      payload: {
        type: 'user_message',
        data: {
          threadId: expectedThreadId,
          metadata: {
            origin:   'files-app',
            source:   'files-app',
            threadId: expectedThreadId,
            agentId:  'goal-coach',
          },
        },
      },
    });
    expect(String((h.sent[0].payload.data as any).content)).toContain('[Files App Context]');
    expect(String((h.sent[0].payload.data as any).content)).toContain('"stage":2');

    // Second concurrent send on the same thread is blocked by TURN_IN_FLIGHT.
    const dup = await h.relay.send(session, { threadKey: 'checkin', text: 'double click' }, () => undefined);

    expect(dup).toMatchObject({ ok: false, code: 'TURN_IN_FLIGHT' });

    // Inbound frames from non-files-app threads, other files-app threads, or disallowed message types are strictly ignored.
    h.deliver({ type: 'inline_file_reference', data: { thread_id: expectedThreadId, path: 'secret.md' } });
    h.deliver({ type: 'remote_a2a_card', data: { thread_id: expectedThreadId } });
    h.deliver({ type: 'assistant_message', data: { thread_id: 'main-chat-thread', kind: 'streaming', content: 'LEAK' } });
    h.deliver({ type: 'assistant_message', data: { thread_id: 'files-app:other_grant:checkin', kind: 'streaming', content: 'OTHER' } });
    h.deliver({ type: 'assistant_message', data: { thread_id: expectedThreadId, kind: 'tool', content: 'raw tool' } });
    h.deliver({ type: 'assistant_message', data: { thread_id: expectedThreadId, kind: 'system', content: 'sys' } });
    h.deliver({ type: 'assistant_message', data: { thread_id: expectedThreadId, kind: 'inline_file_reference', content: 'ref' } });
    h.deliver({ type: 'assistant_message', data: { thread_id: expectedThreadId, kind: 'remote_a2a_card', content: 'card' } });
    expect(events).toHaveLength(0);

    // Tool progress emits status events without leaking raw args/output.
    h.deliver({ type: 'progress', data: { thread_id: expectedThreadId, phase: 'tool_call', toolRunId: 'tr1', toolName: 'files_read' } });
    h.deliver({ type: 'progress', data: { thread_id: expectedThreadId, phase: 'tool_result', toolRunId: 'tr1', success: true } });

    // Streaming strips protocol tags and deduplicates identical chunks, then streaming_complete commits final assistant message.
    h.deliver({ type: 'assistant_message', data: { thread_id: expectedThreadId, kind: 'streaming', content: 'Cut the fluff.<AGENT_CONTINUE><STATUS_REPORT>x</STATUS_REPORT></AGENT_CONTINUE>' } });
    h.deliver({ type: 'assistant_message', data: { thread_id: expectedThreadId, kind: 'streaming', content: 'Cut the fluff.' } });
    h.deliver({ type: 'assistant_message', data: { thread_id: expectedThreadId, kind: 'streaming_complete' } });
    h.deliver({ type: 'transfer_data', data: { thread_id: expectedThreadId, content: 'graph_execution_complete' } });

    expect(events.map((e) => ({ kind: e.kind, content: e.content }))).toEqual([
      { kind: 'status', content: 'Running files_read…' },
      { kind: 'status', content: 'files_read completed' },
      { kind: 'delta', content: 'Cut the fluff.' },
      { kind: 'message', content: 'Cut the fluff.' },
      { kind: 'done', content: 'Cut the fluff.' },
    ]);
    expect(h.releasedHolds).toEqual([`files-app:${ expectedThreadId }`]);
    expect(h.rateLimiter.isChatTurnInFlight(session.grantId, 'checkin')).toBe(false);
  });

  // Story: Interactive tool approvals and questions are rejected in Files App chat with immediate stop_run so the agent cannot trap or escalate privileges
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md & ACCEPTANCE.md (Story 4 tool_approval/tool_question rejection)
  // Catches: Files App chat sessions hanging on interactive approval prompts or failing to abort the run
  it('rejects tool_approval and tool_question frames by dispatching stop_run, releasing turn locks, and emitting FORBIDDEN', async () => {
    for (const blockedKind of ['tool_approval', 'tool_question'] as const) {
      const h = makeHarness();
      const session = makeSession();
      const events: FilesAppChatEvent[] = [];

      const res = await h.relay.send(session, { threadKey: 'checkin', text: 'do risky thing' }, (ev) => events.push(ev));

      expect(res.ok).toBe(true);
      const threadId = 'files-app:grant_goal_journal:checkin';

      h.deliver({
        type: 'assistant_message',
        data: { thread_id: threadId, kind: blockedKind, content: 'Approve?' },
      });

      expect(h.sent.at(-1)).toMatchObject({
        channel: 'sulla-desktop',
        payload: { type: 'stop_run', data: { threadId } },
      });
      expect(events).toEqual([
        expect.objectContaining({
          sessionId: session.sessionId,
          threadKey: 'checkin',
          kind:      'error',
          code:      'FORBIDDEN',
        }),
      ]);
      expect(h.releasedHolds).toContain(`files-app:${ threadId }`);
      expect(h.rateLimiter.isChatTurnInFlight(session.grantId, 'checkin')).toBe(false);
    }
  });

  // Story: Jonathon can stop an active pushback turn immediately (and session abort or graph_execution_aborted releases all holds)
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md & ACCEPTANCE.md (Story 4 stop & abort lifecycle)
  // Catches: stop() failing to send stop_run, leaving turn lock stuck, or leaking sleep holds on abort or ws.send failure
  it('handles stop(), graph_execution_aborted, ws.send errors, and abortSessionTurns cleanly', async () => {
    const h = makeHarness();
    const session = makeSession();
    const events: FilesAppChatEvent[] = [];

    // 1. Explicit stop() dispatches stop_run, releases turn lock + sleep hold, and emits a 'stopped' event (MUST-5).
    const firstTurn = await h.relay.send(session, { threadKey: 'checkin', text: 'pushback' }, (ev) => events.push(ev));

    expect(firstTurn.ok).toBe(true);
    if (!firstTurn.ok) return;
    const stopRes = h.relay.stop(session, 'checkin');

    expect(stopRes).toEqual({ ok: true, data: { stopped: true } });
    expect(h.sent.at(-1)).toMatchObject({
      payload: { type: 'stop_run', data: { threadId: 'files-app:grant_goal_journal:checkin' } },
    });
    expect(h.rateLimiter.isChatTurnInFlight(session.grantId, 'checkin')).toBe(false);
    expect(h.releasedHolds).toContain('files-app:files-app:grant_goal_journal:checkin');
    expect(events.at(-1)).toEqual({
      sessionId: session.sessionId,
      threadKey: 'checkin',
      kind:      'stopped',
      turnId:    firstTurn.data.turnId,
      timestamp: expect.any(Number),
    });

    // 2. graph_execution_aborted emits stopped and releases hold.
    await h.relay.send(session, { threadKey: 'morning-report', text: 'go' }, (ev) => events.push(ev));
    h.deliver({
      type: 'transfer_data',
      data: { threadId: 'files-app:grant_goal_journal:morning-report', content: 'graph_execution_aborted' },
    });
    expect(events.at(-1)).toMatchObject({ threadKey: 'morning-report', kind: 'stopped' });
    expect(h.rateLimiter.isChatTurnInFlight(session.grantId, 'morning-report')).toBe(false);

    // 3. ws.send failure releases turn lock + sleep hold and returns INTERNAL_ERROR.
    h.wsSendImpl.mockRejectedValueOnce(new Error('socket closed'));
    const failedSend = await h.relay.send(session, { threadKey: 'checkin', text: 'retry' }, () => undefined);

    expect(failedSend).toMatchObject({ ok: false, code: 'INTERNAL_ERROR', error: 'socket closed' });
    expect(h.rateLimiter.isChatTurnInFlight(session.grantId, 'checkin')).toBe(false);

    // 4. abortSessionTurns aborts only turns belonging to the revoked session.
    const otherSession = makeSession({ sessionId: 'sess_chat_2', grantId: 'grant_other' });

    await h.relay.send(session, { threadKey: 'checkin', text: 'turn A' }, () => undefined);
    await h.relay.send(otherSession, { threadKey: 'checkin', text: 'turn B' }, () => undefined);
    h.relay.abortSessionTurns(session.sessionId);

    expect(h.rateLimiter.isChatTurnInFlight(session.grantId, 'checkin')).toBe(false);
    expect(h.rateLimiter.isChatTurnInFlight(otherSession.grantId, 'checkin')).toBe(true);

    // 5. dispose() aborts remaining turns, unsubscribes WS, and rejects future sends with SESSION_EXPIRED.
    h.relay.dispose();
    expect(h.unsubscribed).toHaveBeenCalledTimes(1);
    expect(h.rateLimiter.isChatTurnInFlight(otherSession.grantId, 'checkin')).toBe(false);
    await expect(h.relay.send(session, { threadKey: 'checkin', text: 'after dispose' }, () => undefined)).resolves.toMatchObject({
      ok:   false,
      code: 'SESSION_EXPIRED',
    });
  });

  // Story: Reloading a Goal Journal page shows deduplicated persisted + live conversation history without protocol tags
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md & ACCEPTANCE.md (Story 4 history merge & dedup)
  // Catches: duplicate messages when persisted history overlaps live buffer, leaked protocol tags, or unbounded history limits
  it('merges and deduplicates persisted history with live turns and strips protocol tags', async () => {
    let clockMs = 1_765_200_000_000;
    const persisted: FilesAppChatMessage[] = [
      { id: 'm1', role: 'user', content: 'Old message', createdAt: clockMs - 60_000 },
      { id: 'm2', role: 'assistant', content: 'Old reply<AGENT_DONE>done</AGENT_DONE>', createdAt: clockMs - 55_000 },
      // Same role + content within 15s dedup window of live user message below.
      { id: 'm3', role: 'user', content: 'Current turn', createdAt: clockMs + 1_000 },
    ];
    const loadThreadMessages = vi.fn(async () => persisted);
    const h = makeHarness({
      historyStore: { loadThreadMessages },
      now:          () => clockMs,
    });
    const session = makeSession();

    await h.relay.send(session, { threadKey: 'checkin', text: 'Current turn' }, () => undefined);
    clockMs += 2_000;
    h.deliver({
      type: 'assistant_message',
      data: { thread_id: 'files-app:grant_goal_journal:checkin', kind: 'text', content: 'Fresh live reply' },
    });

    const hist = await h.relay.history(session, 'checkin', 50);

    expect(hist.ok).toBe(true);
    if (!hist.ok) return;
    expect(hist.data.threadId).toBe('files-app:grant_goal_journal:checkin');
    expect(hist.data.messages.map((m) => ({ role: m.role, content: m.content }))).toEqual([
      { role: 'user', content: 'Old message' },
      { role: 'assistant', content: 'Old reply' },
      { role: 'user', content: 'Current turn' },
      { role: 'assistant', content: 'Fresh live reply' },
    ]);

    // Limit is respected and clamped to [1, 200].
    const limited = await h.relay.history(session, 'checkin', 2);

    expect(limited.ok && limited.data.messages).toHaveLength(2);
    expect(limited.ok && limited.data.messages.map((m) => m.content)).toEqual(['Current turn', 'Fresh live reply']);

    // History store failure falls back gracefully to live buffer instead of failing the page.
    loadThreadMessages.mockRejectedValueOnce(new Error('db offline'));
    const fallback = await h.relay.history(session, 'checkin', 10);

    expect(fallback.ok).toBe(true);
    expect(fallback.ok && fallback.data.messages.map((m) => m.content)).toEqual(['Current turn', 'Fresh live reply']);
  });

  // Story: Revoking a session while checkAgentAvailable() is awaiting lookup aborts send() before acquiring locks, sleep holds, or sending WS frames
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md & ACCEPTANCE.md (Story 2 & 4 async revocation race, MUST-4)
  // Catches: chat turns dispatching after a grant/session was revoked mid-flight during async agent lookup
  it('aborts send() cleanly without acquiring turn locks, sleep holds, or calling ws.send when session becomes inactive during checkAgentAvailable()', async () => {
    let resolveLookup!: (value: { slug: string; enabled: boolean; status: string } | null) => void;
    const findBySlug = vi.fn(() => new Promise<{ slug: string; enabled: boolean; status: string } | null>((resolve) => {
      resolveLookup = resolve;
    }));
    const h = makeHarness({ agentLookup: { findBySlug } });
    const session = makeSession();
    let active = true;

    const sendPromise = h.relay.send(
      session,
      { threadKey: 'checkin', text: 'race test' },
      () => undefined,
      () => active,
    );

    // Wait for findBySlug to be invoked, then simulate session revocation while awaiting agent lookup.
    await Promise.resolve();
    expect(findBySlug).toHaveBeenCalledWith('goal-coach');
    active = false;
    resolveLookup({ slug: 'goal-coach', enabled: true, status: 'active' });

    await expect(sendPromise).resolves.toMatchObject({
      ok:   false,
      code: 'SESSION_EXPIRED',
    });
    expect(h.rateLimiter.isChatTurnInFlight(session.grantId, 'checkin')).toBe(false);
    expect(h.acquiredHolds).toHaveLength(0);
    expect(h.sent).toHaveLength(0);
  });

  // Story: Persisted user messages strip the injected `[Files App Context]` suffix so history stays clean and deduplicates against live turns, and grant/global buffer clears purge cached turns
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md & ACCEPTANCE.md (Story 4 clean history & buffer clearing, SHOULD-1)
  // Catches: raw JSON context blocks leaking into chat history, duplicate user turns when context is attached, or stale live buffers surviving revoke/clear
  it('strips [Files App Context] suffixes in both DefaultChatHistoryPort and sanitizeMessages, deduplicates live turns, and supports clearGrantBuffers/clearAllBuffers', async () => {
    let clockMs = 1_765_200_000_000;
    const session = makeSession();
    const otherGrantSession = makeSession({ sessionId: 'sess_chat_other', grantId: 'grant_other_app' });

    // 1. DefaultChatHistoryPort strips `\n\n[Files App Context]\n...` on user messages (string & text-block arrays) while leaving assistant text intact.
    loadThreadStateMock.mockResolvedValueOnce({
      messages: [
        {
          id:        'persisted_user_str',
          role:      'user',
          content:   'Morning answers\n\n[Files App Context]\n{"stage":2,"goal":"ship"}',
          timestamp: clockMs + 500,
        },
        {
          id:        'persisted_user_blocks',
          role:      'user',
          content:   [{ type: 'text', text: 'Follow up\n\n[Files App Context]\n{"step":3}' }],
          timestamp: clockMs + 1_000,
        },
        {
          id:        'persisted_assistant',
          role:      'assistant',
          content:   'Keep going.\n\n[Files App Context]\nLiteral note from coach',
          timestamp: clockMs + 1_500,
        },
      ],
    });

    const defaultHistoryRelay = new FilesAppChatRelay({
      ws:          makeHarness().ws,
      agentLookup: { findBySlug: vi.fn(async () => ({ slug: 'goal-coach', enabled: true, status: 'active' })) },
      rateLimiter: new FilesAppRateLimiter(() => clockMs),
      sleepHold:   { acquire: vi.fn(), release: vi.fn() },
      now:         () => clockMs,
    });

    // Send live user turn with context (recorded in live buffer as "Morning answers").
    await defaultHistoryRelay.send(
      session,
      { threadKey: 'checkin', text: 'Morning answers', context: { stage: 2, goal: 'ship' } },
      () => undefined,
    );

    const defaultHist = await defaultHistoryRelay.history(session, 'checkin', 50);

    expect(defaultHist.ok).toBe(true);
    if (!defaultHist.ok) return;
    // "Morning answers" is stripped and deduplicated against the live buffer entry (appears once, not twice).
    expect(defaultHist.data.messages.map((m) => ({ role: m.role, content: m.content }))).toEqual([
      { role: 'user', content: 'Morning answers' },
      { role: 'user', content: 'Follow up' },
      { role: 'assistant', content: 'Keep going.\n\n[Files App Context]\nLiteral note from coach' },
    ]);

    // 2. Custom historyStore returning raw context suffix is also stripped by sanitizeMessages and deduplicated against live buffer.
    const rawPersisted: FilesAppChatMessage[] = [
      {
        id:        'raw_u1',
        role:      'user',
        content:   'Check in now\n\n[Files App Context]\n{"day":4}',
        createdAt: clockMs + 200,
      },
    ];
    const h = makeHarness({
      historyStore: {
        loadThreadMessages: vi.fn(async () => rawPersisted),
      },
      now: () => clockMs,
    });

    await h.relay.send(session, { threadKey: 'checkin', text: 'Check in now', context: { day: 4 } }, () => undefined);
    await h.relay.send(otherGrantSession, { threadKey: 'checkin', text: 'Other grant msg' }, () => undefined);

    const sanitizedHist = await h.relay.history(session, 'checkin', 50);

    expect(sanitizedHist.ok && sanitizedHist.data.messages.map((m) => m.content)).toEqual(['Check in now']);

    // 3. clearGrantBuffers clears only the target grant's live buffers while preserving other grants; clearAllBuffers clears everything.
    (h.historyStore.loadThreadMessages as ReturnType<typeof vi.fn>).mockResolvedValue([]);
    h.relay.clearGrantBuffers(session.grantId);

    const afterGrantClear = await h.relay.history(session, 'checkin', 50);
    const otherStillPresent = await h.relay.history(otherGrantSession, 'checkin', 50);

    expect(afterGrantClear.ok && afterGrantClear.data.messages).toEqual([]);
    expect(otherStillPresent.ok && otherStillPresent.data.messages.map((m) => m.content)).toEqual(['Other grant msg']);

    h.relay.clearAllBuffers();
    const afterAllClear = await h.relay.history(otherGrantSession, 'checkin', 50);

    expect(afterAllClear.ok && afterAllClear.data.messages).toEqual([]);
  });
});
