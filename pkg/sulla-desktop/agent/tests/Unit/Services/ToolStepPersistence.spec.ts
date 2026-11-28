// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { ref } from 'vue';

import '../../Support/TestHomeEnv';

import { createMessageDispatcher } from '../../../database/models/MessageDispatcher';
import { loadThreadStateWith, saveThreadStateWith, threadStateToRows, type Queryable } from '../../../database/models/ConversationThreadStore';
import { ToolExecutor, type ToolExecutorContext } from '../../../controllers/ToolExecutor';
import { TurnTiming } from '../../../services/TurnTiming';
import type { BaseThreadState } from '../../../nodes/Graph';
import type { ChatMessage } from '../../../database/registry/AgentPersonaRegistry';

class TestClock {
  constructor(private value = 5_000) {}
  epochNow(): number { return this.value }
  now(): number { return this.value }
  advance(ms: number): void { this.value += ms }
}

const schema = `
CREATE TABLE conversation_history (
  id TEXT PRIMARY KEY, thread_id TEXT, type TEXT NOT NULL, title TEXT, status TEXT DEFAULT 'active',
  message_count INTEGER DEFAULT 0, created_at TIMESTAMPTZ DEFAULT now(), last_active_at TIMESTAMPTZ DEFAULT now(),
  pinned BOOLEAN DEFAULT FALSE, hidden BOOLEAN NOT NULL DEFAULT FALSE, source TEXT, last_message_preview TEXT,
  deleted_at TIMESTAMPTZ, thread_state JSONB
);
CREATE TABLE conversation_messages (
  id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversation_history(id) ON DELETE CASCADE,
  seq BIGINT GENERATED ALWAYS AS IDENTITY, role TEXT NOT NULL, content TEXT, tool_calls JSONB, tool_call_id TEXT,
  tool_name TEXT, tool_result JSONB, model TEXT, status TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(), deleted_at TIMESTAMPTZ, kind TEXT, turn_id TEXT, position INTEGER, payload JSONB
);
`;

let pg: PGlite;
const db: Queryable = {
  query: async(text, params = []) => {
    const result = await pg.query(text, params);
    return { rows: result.rows as any[], rowCount: result.affectedRows ?? null };
  },
};

beforeAll(async() => { pg = new PGlite() }, 60_000);
afterAll(async() => { await pg?.close() });
beforeEach(async() => {
  await pg.exec('DROP TABLE IF EXISTS conversation_messages; DROP TABLE IF EXISTS conversation_history;');
  await pg.exec(schema);
});

// risk: durable tool history — step metadata must survive the real dispatcher, DB payload save, and reload path.
it('round-trips completed meta.step through MessageDispatcher and ConversationThreadStore', async() => {
  const clock = new TestClock();
  const turnLog: string[] = [];
  const timing = new TurnTiming({
    clock,
    perfLog: { log: line => turnLog.push(line) },
    runId: 'run-persisted', surface: 'chat', provider: 'codex', model: 'codex-fixture', threadId: 'thread-step-persist', startedAtMs: 5_000,
  });
  const messages = ref<ChatMessage[]>([]).value;
  const dispatcher = createMessageDispatcher();
  const dispatchContext = {
    messages,
    graphRunning: ref(false), waitingForUser: ref(false), stopReason: ref(null), currentActivity: ref(''),
    registry: {} as any,
    toolRunIdToMessageId: new Map<string, string>(), speakListeners: [],
    setThreadId() {}, getThreadId: () => 'thread-step-persist', handleTokenInfo() {}, removeAsset() {},
  } as any;
  const state = {
    metadata: { wsChannel: 'agent-fixture', threadId: 'thread-step-persist', runId: 'run-persisted', toolStepProvider: 'codex', turnTiming: timing },
    messages: [],
  } as unknown as BaseThreadState;
  const executor = new ToolExecutor({
    nodeId: 'node-fixture', nodeName: 'Fixture', currentNodeRunContext: null,
    wsChatMessage: async() => true, bumpStateVersion() {},
  } as ToolExecutorContext, undefined, clock);
  Object.defineProperty(executor, 'dispatchToWebSocket', {
    configurable: true,
    value: async(_channel: string, message: any) => {
      dispatcher.dispatch(dispatchContext, 'agent-fixture', 'thread-step-persist', message);
      return true;
    },
  });

  await executor.emitToolCallEvent(state, 'provider-step-1', 'command_execution', {
    command: '/usr/bin/git status --porcelain', cwd: '/private/synthetic-workspace',
  }, 'provider');
  const runningStep = (messages[0] as any).meta?.step;
  expect(runningStep).toMatchObject({ stepId: expect.any(String), runId: 'run-persisted', safeLabel: 'shell', startedAt: 5_000 });
  expect(runningStep).not.toHaveProperty('endedAt');
  clock.advance(42);
  await executor.emitToolResultEvent(state, 'provider-step-1', true, undefined, { stdout: 'clean' });

  const liveStep = (messages[0] as any).meta?.step;
  expect(messages).toHaveLength(1);
  expect(messages[0].kind).toBe('tool');
  expect(liveStep).toMatchObject({ provider: 'codex', source: 'codex_cli', safeLabel: 'shell', durationMs: 42, ok: true });
  expect(messages[0].toolCard?.label).toBe('shell');
  expect(messages[0].toolCard?.summary).toBe('shell');
  expect(`${ messages[0].toolCard?.label } ${ messages[0].toolCard?.summary }`).not.toMatch(/synthetic-workspace|git status/);
  const mappedRows = threadStateToRows('thread-step-persist', { thread: { id: 'thread-step-persist', messages } });
  expect(mappedRows[0].payload.meta.step).toEqual(liveStep);

  await db.query('BEGIN');
  try {
    await saveThreadStateWith(db, 'thread-step-persist', { thread: { id: 'thread-step-persist', messages } });
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
  const restored = await loadThreadStateWith(db, 'thread-step-persist');
  expect(restored?.thread.messages).toHaveLength(1);
  expect(restored?.thread.messages[0].meta.step).toEqual(liveStep);
  timing.finish('ok');
});
