// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

import { ChatStallTraceRecorder, type ChatStallTraceInput } from '../../../services/ChatStallTraceRecorder';
import type { ConversationEvent } from '../../../services/SullaLogger';

class CapturedTraceWriter {
  readonly events: Array<{ threadId: string; event: ConversationEvent }> = [];
  write = (threadId: string, event: ConversationEvent): boolean => {
    this.events.push({ threadId, event });
    return true;
  };
}

function fixture(now = 10_000) {
  const writer = new CapturedTraceWriter();
  const recorder = new ChatStallTraceRecorder(writer, () => now);
  return { writer, recorder };
}

const THREAD = 'thread_1700000000000_1';

describe('ChatStallTraceRecorder', () => {
  it('writes payload-free records, hashes untrusted IDs, and leaves provider acknowledgment unknown', () => {
    // risk: privacy — prompts, tool arguments/results, IDs, and provider bodies must never enter diagnostics raw.
    const { writer, recorder } = fixture();
    const input = {
      threadId: THREAD, clientRunId: 'user_send-1', runId: 'backend-run-1', callId: 'call-1',
      phase: 'result_queued', source: 'tool_result', toolLabel: 'CANARY_TOOL_LABEL', success: true,
      prompt: 'CANARY_PROMPT', args: 'CANARY_ARGS', result: 'CANARY_RESULT', stderr: 'CANARY_STDERR',
      providerBody: 'CANARY_BODY', token: 'CANARY_TOKEN', eventId: 'CANARY_EVENT_ID',
    } as ChatStallTraceInput & Record<string, unknown>;

    expect(recorder.record(input)).toBe('written');
    expect(writer.events).toHaveLength(1);
    const serialized = JSON.stringify(writer.events[0]);
    expect(serialized).not.toContain('CANARY_');
    expect(serialized).not.toContain('backend-run-1');
    expect(serialized).not.toContain('user_send-1');
    expect(serialized).not.toContain('call-1');
    expect(writer.events[0]?.event).toMatchObject({
      type: 'chat_stall_trace', schemaVersion: 1, phase: 'result_queued',
      cliReceipt: 'unknown', providerAck: 'unknown',
    });
    expect(writer.events[0]?.threadId).toBe(THREAD);
    expect(writer.events[0]?.event.threadId).toMatch(/^[a-f0-9]{64}$/);
    expect(writer.events[0]?.event.runId).toMatch(/^[a-f0-9]{64}$/);
    expect(writer.events[0]?.event.clientRunId).toMatch(/^[a-f0-9]{64}$/);
    expect(writer.events[0]?.event.callId).toMatch(/^[a-f0-9]{64}$/);
    expect(writer.events[0]?.event.eventId).toMatch(/^[a-f0-9]{64}$/);
  });

  it('records renderer events with unknown run IDs as explicit nulls', () => {
    // risk: diagnostics continuity — valid thread-level stall evidence is not dropped when run state is unavailable.
    const { writer, recorder } = fixture();
    expect(recorder.record({ threadId: THREAD, phase: 'stall_enter', indicator: 'bubble', transition: 'entered', at: 1_000 })).toBe('written');
    expect(writer.events[0]?.event).toMatchObject({ runId: null, clientRunId: null, phase: 'stall_enter' });
    expect(writer.events[0]?.event.threadId).toMatch(/^[a-f0-9]{64}$/);
  });

  it('deduplicates an indicator transition across renderer reloads and tabs', () => {
    // risk: data accuracy — remounting the same chat must not multiply one yellow episode.
    const { writer, recorder } = fixture();
    const event: ChatStallTraceInput = {
      threadId: THREAD, clientRunId: 'user_send-1', runId: 'backend-run-1',
      phase: 'stall_enter', indicator: 'bubble', transition: 'entered',
      source: 'timer', activitySource: 'tool_start', lastActivityAt: 4_000, quietMs: 60_000,
    };

    expect(recorder.record(event)).toBe('written');
    expect(recorder.record({ ...event })).toBe('duplicate');
    expect(writer.events).toHaveLength(1);
  });

  it('keeps reordered parallel calls correlated only by hashed run and call IDs', () => {
    // risk: data accuracy — parallel completions may arrive out of order without crossing calls.
    const { writer, recorder } = fixture();
    const base = { threadId: THREAD, runId: 'backend-run-1' };
    recorder.record({ ...base, callId: 'call-a', phase: 'tool_started', at: 1_000 });
    recorder.record({ ...base, callId: 'call-b', phase: 'tool_started', at: 1_001 });
    recorder.record({ ...base, callId: 'call-b', phase: 'result_queued', at: 1_002 });
    recorder.record({ ...base, callId: 'call-a', phase: 'result_queued', at: 1_003 });

    expect(writer.events.map(({ event }) => event.phase)).toEqual([
      'tool_started', 'tool_started', 'result_queued', 'result_queued',
    ]);
    expect(new Set(writer.events.map(({ event }) => event.callId)).size).toBe(2);
  });

  it('reserves bounded capacity for Stop and terminal rows after sampled activity reaches its cap', () => {
    // risk: availability — high-volume activity cannot starve Stop/terminal evidence.
    const { writer, recorder } = fixture();
    expect(recorder.record({ threadId: THREAD, runId: 'backend-run-1', phase: 'CANARY_SECRET' })).toBe('invalid');
    const ordinaryLimit = ChatStallTraceRecorder.maxRunEvents - ChatStallTraceRecorder.terminalEventReserve;
    for (let index = 0; index < ordinaryLimit; index++) {
      expect(recorder.record({ threadId: THREAD, runId: 'backend-run-1', phase: 'model_activity', at: 1_000 + index })).toBe('written');
    }
    expect(recorder.record({ threadId: THREAD, runId: 'backend-run-1', phase: 'model_activity', at: 2_000 })).toBe('capped');
    expect(recorder.record({ threadId: THREAD, runId: 'backend-run-1', phase: 'stop_snapshot', source: 'user_stop', at: 2_001 })).toBe('written');
    expect(writer.events.at(-1)?.event.phase).toBe('stop_snapshot');
    expect(recorder.record({ threadId: THREAD, runId: 'backend-run-1', phase: 'runtime_exec_exit', source: 'runtime_exec', status: 'failed', at: 2_002 })).toBe('written');
    expect(writer.events.at(-1)?.event.phase).toBe('runtime_exec_exit');
  });

  it('shows a delay during tool execution, then snapshots Stop before any result is queued', () => {
    // risk: diagnostics accuracy — a long-running tool is observable without pretending it completed.
    const { writer, recorder } = fixture(100_000);
    const base = { threadId: THREAD, runId: 'graph-run-delay', clientRunId: 'user-delay' };
    recorder.record({ ...base, phase: 'turn_started', at: 1_000 });
    recorder.record({ ...base, callId: 'tool-delay', phase: 'tool_started', source: 'tool_start', at: 2_000 });
    recorder.record({ ...base, callId: 'tool-delay', phase: 'stall_enter', indicator: 'bubble', transition: 'entered', source: 'timer', activitySource: 'tool_start', lastActivityAt: 2_000, quietMs: 60_000, at: 62_000 });
    recorder.record({ ...base, callId: 'tool-delay', phase: 'stop_snapshot', source: 'user_stop', activitySource: 'tool_start', lastActivityAt: 2_000, quietMs: 70_000, at: 72_000 });
    recorder.record({ ...base, phase: 'turn_stopped', status: 'stopped', source: 'backend_stop', lastActivityAt: 2_000, quietMs: 71_000, at: 73_000 });

    expect(writer.events.map(({ event }) => event.phase)).toEqual(['turn_started', 'tool_started', 'stall_enter', 'stop_snapshot', 'turn_stopped']);
    expect(writer.events.every(({ event }) => event.cliReceipt === 'unknown' && event.providerAck === 'unknown')).toBe(true);
  });

  it('separates executor completion, UI write, model queue, provider handoff, and later model activity', () => {
    // risk: diagnostics accuracy — WebSocket write/queue are not provider receipt or acknowledgment.
    const { writer, recorder } = fixture(100_000);
    const base = { threadId: THREAD, runId: 'graph-run-handoff', clientRunId: 'user-handoff', callId: 'tool-1' };
    recorder.record({ ...base, phase: 'executor_completed', success: true, status: 'completed', at: 10_000 });
    recorder.record({ ...base, phase: 'ui_result_sent', source: 'tool_result', success: true, at: 10_001 });
    recorder.record({ ...base, phase: 'result_queued', source: 'tool_result', success: true, at: 10_002 });
    recorder.record({ ...base, phase: 'provider_handoff_started', provider: 'claude-code', source: 'provider_stream', at: 10_003 });
    recorder.record({ threadId: THREAD, runId: 'graph-run-handoff', clientRunId: 'user-handoff', phase: 'model_activity', provider: 'claude-code', source: 'provider_stream', at: 10_004 });
    recorder.record({ ...base, phase: 'stop_snapshot', source: 'user_stop', activitySource: 'provider_stream', lastActivityAt: 10_004, quietMs: 90_000, at: 100_004 });
    recorder.record({ ...base, phase: 'turn_stopped', status: 'stopped', source: 'backend_stop', activitySource: 'provider_stream', lastActivityAt: 10_004, quietMs: 90_001, at: 100_005 });

    expect(writer.events.map(({ event }) => event.phase)).toEqual([
      'executor_completed', 'ui_result_sent', 'result_queued', 'provider_handoff_started', 'model_activity', 'stop_snapshot', 'turn_stopped',
    ]);
    expect(writer.events.every(({ event }) => event.cliReceipt === 'unknown' && event.providerAck === 'unknown')).toBe(true);
    expect(writer.events.at(-2)?.event).toMatchObject({ phase: 'stop_snapshot', source: 'user_stop', quietMs: 90_000, lastActivityAt: 10_004 });
    expect(writer.events.at(-1)?.event).toMatchObject({ phase: 'turn_stopped', source: 'backend_stop', quietMs: 90_001, lastActivityAt: 10_004 });
  });

  it('records a completed tool whose UI result write fails without converting it to provider receipt', () => {
    // risk: diagnostics accuracy — executor completion can happen when no UI result is sent.
    const { writer, recorder } = fixture();
    const base = { threadId: THREAD, runId: 'graph-run-send-fail', callId: 'tool-send-fail' };
    recorder.record({ ...base, phase: 'executor_completed', success: true, at: 1_000 });
    recorder.record({ ...base, phase: 'ui_result_not_sent', source: 'tool_result', success: true, at: 1_001 });
    recorder.record({ ...base, phase: 'result_queued', source: 'tool_result', success: true, at: 1_002 });
    expect(writer.events.map(({ event }) => event.phase)).toEqual(['executor_completed', 'ui_result_not_sent', 'result_queued']);
    expect(writer.events.every(({ event }) => event.cliReceipt === 'unknown' && event.providerAck === 'unknown')).toBe(true);
  });

  it('keeps explicit CLI receipt separate from absent call-bound provider acknowledgment', () => {
    // risk: diagnostics accuracy — a CLI-side receipt is not a provider acknowledgment.
    const { writer, recorder } = fixture();
    recorder.record({ threadId: THREAD, runId: 'graph-run-receipt', callId: 'call-1', phase: 'cli_receipt', source: 'cli_output', at: 1_000 });
    expect(writer.events[0]?.event).toMatchObject({ phase: 'cli_receipt', cliReceipt: 'observed', providerAck: 'unknown' });
  });

  it('records process exit and disconnect independently without treating either as receipt', () => {
    // risk: diagnostics accuracy — process termination is observable but does not prove result delivery.
    const { writer, recorder } = fixture();
    const base = { threadId: THREAD, runId: 'graph-run-exit' };
    recorder.record({ ...base, phase: 'process_started', provider: 'codex', source: 'unknown', status: 'started', at: 999 });
    recorder.record({ ...base, phase: 'process_exit', provider: 'codex', status: 'error', success: false, at: 1_000 });
    recorder.record({ ...base, phase: 'disconnected', provider: 'codex', status: 'disconnected', at: 1_001 });
    expect(writer.events.map(({ event }) => event.phase)).toEqual(['process_started', 'process_exit', 'disconnected']);
    expect(writer.events[0]?.event).toMatchObject({ source: 'unknown', status: 'started' });
    expect(writer.events.every(({ event }) => event.cliReceipt === 'unknown' && event.providerAck === 'unknown')).toBe(true);
  });

  it('records the local runtime exec wrapper separately from a remote provider process', () => {
    // risk: attribution — a local Sulla runtime wrapper spawn/exit must not claim Cursor/OpenCode provider process lifecycle.
    const { writer, recorder } = fixture();
    const base = { threadId: THREAD, runId: 'remote-run-1', provider: 'cursor' };
    recorder.record({ ...base, phase: 'runtime_exec_started', source: 'runtime_exec', status: 'started', at: 998 });
    recorder.record({ ...base, phase: 'runtime_exec_exit', source: 'runtime_exec', status: 'failed', success: false, at: 999 });

    expect(writer.events.map(({ event }) => event.phase)).toEqual(['runtime_exec_started', 'runtime_exec_exit']);
    expect(writer.events[0]?.event).toMatchObject({ source: 'runtime_exec', provider: 'cursor', status: 'started' });
    expect(writer.events[1]?.event).toMatchObject({ source: 'runtime_exec', provider: 'cursor', status: 'failed', success: false });
    expect(writer.events.every(({ event }) => event.cliReceipt === 'unknown' && event.providerAck === 'unknown')).toBe(true);
    expect(writer.events.some(({ event }) => event.phase === 'process_started' || event.phase === 'process_exit')).toBe(false);
    expect(recorder.record({ ...base, phase: 'runtime_exec_started', source: 'unknown', status: 'started', at: 1_000 })).toBe('invalid');
    expect(writer.events).toHaveLength(2);
  });

  it('isolates child thread rows and derives stable IDs across process instances', () => {
    // risk: tenant isolation — a child thread never receives its parent’s stall rows.
    const first = fixture();
    const second = fixture();
    const input = { threadId: THREAD, runId: 'graph-run-1', callId: 'call-1', phase: 'tool_started', at: 1_000 } as const;
    first.recorder.record(input);
    second.recorder.record(input);
    expect(second.writer.events[0]?.event.eventId).toBe(first.writer.events[0]?.event.eventId);
    expect(second.writer.events[0]?.event.runId).toBe(first.writer.events[0]?.event.runId);

    first.recorder.record({ ...input, threadId: 'thread_1700000000000_2' });
    expect(first.writer.events.at(-1)?.threadId).toBe('thread_1700000000000_2');
  });

  it('rejects noncanonical thread IDs before they can select a log path', () => {
    // risk: privacy — prompt text passed as a thread identifier cannot become a log filename.
    const { writer, recorder } = fixture();
    expect(recorder.record({ threadId: 'CANARY_PROMPT', runId: 'graph-run-1', phase: 'model_activity' })).toBe('invalid');
    expect(writer.events).toHaveLength(0);
  });
});
