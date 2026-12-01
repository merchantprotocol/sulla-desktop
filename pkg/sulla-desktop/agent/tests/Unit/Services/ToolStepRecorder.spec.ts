// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { expect, it } from 'vitest';

import { ClaudeToolEventTracker } from '../../../languagemodels/claudeToolEvents';
import { CodexToolEventEmitter } from '../../../languagemodels/codexToolEvents';
import { ProviderToolTranscript, ProviderToolTranscriptSink } from '../../../nodes/ProviderToolTranscript';
import { ToolStepRecorder } from '../../../services/ToolStepRecorder';
import { TurnTiming, type TurnTimingOutcome } from '../../../services/TurnTiming';

class TestClock {
  constructor(private value = 1_000) {}
  epochNow(): number { return this.value }
  now(): number { return this.value }
  advance(ms: number): void { this.value += ms }
}

class RecorderFixture {
  readonly clock = new TestClock();
  readonly log: string[] = [];
  readonly timing = new TurnTiming({
    clock: this.clock,
    perfLog: { log: line => this.log.push(line) },
    runId: 'run-safe-1', surface: 'chat', provider: 'codex', model: 'codex-fixture', threadId: 'thread-fixture', startedAtMs: 1_000,
  });
  readonly recorder = new ToolStepRecorder({
    runId: 'run-safe-1', provider: 'codex', clock: this.clock, timing: this.timing,
  });

  finish(outcome: TurnTimingOutcome = 'ok'): Record<string, any> {
    this.timing.finish(outcome);
    return JSON.parse(this.log[0].replace(/^\[TurnTiming\] /, ''));
  }
}

// risk: tool-step accuracy — provider start/completion pairs must use one safe label and the exact elapsed interval.
it('records Codex command_execution duration and success from item.started/item.completed', async() => {
  const fixture = new RecorderFixture();
  const codex = new CodexToolEventEmitter();
  const started = codex.started({ id: 'command-1', item_type: 'command_execution', command: '/usr/bin/git status --porcelain', cwd: '/private/workspace' })!;
  expect(fixture.recorder.startToolStep({
    toolRunId: started.toolUseId, toolName: started.toolName, args: started.input, source: 'codex_cli',
  })).toBe(true);
  fixture.clock.advance(23);
  let completed = false;
  codex.emit('item.completed', {
    id: 'command-1', item_type: 'command_execution', command: '/usr/bin/git status --porcelain', status: 'completed', exit_code: 0, aggregated_output: 'ok',
  }, event => { completed = fixture.recorder.finishToolStep(event.toolUseId, event.isError !== true) });

  expect(completed).toBe(true);
  const record = fixture.finish();
  expect(record.toolSteps).toEqual([
    { name: 'shell', source: 'codex_cli', startMs: 0, endMs: 23, durationMs: 23, ok: true },
  ]);
  expect(fixture.log[0]).not.toMatch(/\/usr\/bin\/git|private\/workspace|aggregated_output/);
});

// risk: failed command accuracy — non-zero Codex exit status must settle the correlated step as failed.
it('records failed Codex command_execution steps as ok=false', async() => {
  const fixture = new RecorderFixture();
  const codex = new CodexToolEventEmitter();
  const started = codex.started({ id: 'command-fail', item_type: 'command_execution', command: 'grep needle' })!;
  fixture.recorder.startToolStep({
    toolRunId: started.toolUseId, toolName: started.toolName, args: started.input, source: 'codex_cli',
  });
  fixture.clock.advance(8);
  codex.emit('item.completed', {
    id: 'command-fail', item_type: 'command_execution', status: 'failed', exit_code: 2, stderr: 'synthetic failure',
  }, event => fixture.recorder.finishToolStep(event.toolUseId, event.isError !== true));

  expect(fixture.finish().toolSteps[0]).toMatchObject({ name: 'grep', ok: false, durationMs: 8 });
  expect(fixture.log[0]).not.toContain('synthetic failure');
});

// risk: tool-step accuracy — Claude tool_use/tool_result correlation must produce the correct timing without retaining output.
it('records Claude Bash tool_use/tool_result timing without logging the command or result', async() => {
  const fixture = new RecorderFixture();
  let completed = false;
  const claude = new ClaudeToolEventTracker({
    onToolStarted: event => fixture.recorder.recordClaudeToolStart(event.toolUseId, event.toolName, event.input),
    onToolEvent: event => { completed = fixture.recorder.recordClaudeToolResult(event.toolUseId, event.isError === true) },
  }, () => fixture.clock.now());
  claude.noteStart('claude-id', 'Bash', { command: 'npx vitest run --token SYNTHETIC_SECRET_91', cwd: '/private/workspace' });
  fixture.clock.advance(31);
  claude.noteResult('claude-id', 'synthetic result body', false);

  expect(completed).toBe(true);
  expect(fixture.finish().toolSteps[0]).toMatchObject({ name: 'npx', source: 'claude_cli', durationMs: 31, ok: true });
  expect(fixture.log[0]).not.toMatch(/SYNTHETIC_SECRET_91|private\/workspace|synthetic result body/);
});

// risk: provider timing integration — the existing transcript bridge and recorder must share the same run timing sink.
it('routes BaseNode-style provider transcript callbacks into TurnTiming', async() => {
  const fixture = new RecorderFixture();
  const transcript = new ProviderToolTranscript(new ProviderToolTranscriptSink(
    'run-safe-1',
    (toolRunId, toolName, input) => Promise.resolve(fixture.recorder.startToolStep({
      toolRunId, toolName, args: input, source: 'claude_cli',
      ...(toolName === 'Bash' && typeof (input as any)?.command === 'string' ? { command: (input as any).command } : {}),
    })),
    (toolRunId, success) => Promise.resolve(fixture.recorder.finishToolStep(toolRunId, success)),
    () => {}, () => {},
  ));

  transcript.started({ toolUseId: 'provider-call-1', toolName: 'Bash', input: { command: 'npx vitest run --token SYNTHETIC_SECRET_91' } });
  await new Promise(resolve => setTimeout(resolve, 0));
  fixture.clock.advance(19);
  transcript.finished({ toolUseId: 'provider-call-1', toolName: 'Bash', input: { command: 'npx vitest run --token SYNTHETIC_SECRET_91' }, result: 'synthetic result body' });
  await new Promise(resolve => setTimeout(resolve, 0));

  const record = fixture.finish();
  expect(record.toolSteps).toEqual([
    { name: 'npx', source: 'claude_cli', startMs: 0, endMs: 19, durationMs: 19, ok: true },
  ]);
  expect(fixture.log[0]).not.toMatch(/SYNTHETIC_SECRET_91|synthetic result body/);
});

// risk: provider failure accuracy — a provider error must settle the matching step as failed but never persist its text.
it('records a failed Claude tool_result without its error content', async() => {
  const fixture = new RecorderFixture();
  const claude = new ClaudeToolEventTracker({
    onToolStarted: event => fixture.recorder.recordClaudeToolStart(event.toolUseId, event.toolName, event.input),
    onToolEvent: event => fixture.recorder.recordClaudeToolResult(event.toolUseId, event.isError === true),
  }, () => fixture.clock.now());
  claude.noteStart('claude-failed', 'Read', { file_path: '/private/synthetic' });
  fixture.clock.advance(14);
  claude.noteResult('claude-failed', 'SYNTHETIC_FAILURE_TEXT', true);

  expect(fixture.finish('error').toolSteps[0]).toMatchObject({ name: 'Read', durationMs: 14, ok: false });
  expect(fixture.log[0]).not.toMatch(/SYNTHETIC_FAILURE_TEXT|private\/synthetic/);
});

// risk: command privacy — a Bash block without finalized input must not create a command-derived label.
it('labels a Claude Bash call with incomplete input as shell', () => {
  const fixture = new RecorderFixture();
  fixture.recorder.recordClaudeToolStart('claude-incomplete', 'Bash', {});
  expect(fixture.finish().toolSteps[0].name).toBe('shell');
});

// risk: MCP privacy — no server/tool identifier or argument/result content may enter the timing record.
it('records Codex MCP timing with only a safe tool label', async() => {
  const fixture = new RecorderFixture();
  await fixture.recorder.recordCodexItem('item.started', {
    id: 'container-item-7', item_type: 'mcp_tool_call', server: 'private-server-id', tool: 'files/search', arguments: { query: 'SYNTHETIC_PRIVATE_QUERY' },
  });
  fixture.clock.advance(12);
  await fixture.recorder.recordCodexItem('item.completed', {
    id: 'container-item-7', item_type: 'mcp_tool_call', result: { matches: ['SYNTHETIC_PRIVATE_RESULT'] },
  });

  const record = fixture.finish();
  expect(record.toolSteps).toEqual([
    { name: 'search', source: 'mcp', startMs: 0, endMs: 12, durationMs: 12, ok: true },
  ]);
  expect(fixture.log[0]).not.toMatch(/private-server-id|files\/search|SYNTHETIC_PRIVATE_QUERY|SYNTHETIC_PRIVATE_RESULT/);
});

// risk: aborted provider safety — a killed process must close open timing spans as failed.
it('closes outstanding steps as failed when the run is aborted', () => {
  const controller = new AbortController();
  const clock = new TestClock();
  const log: string[] = [];
  const timing = new TurnTiming({
    clock, perfLog: { log: line => log.push(line) }, runId: 'run-aborted', surface: 'chat',
    provider: 'claude', model: 'claude-fixture', threadId: 'thread-aborted', startedAtMs: 1_000,
  });
  const recorder = new ToolStepRecorder({
    runId: 'run-aborted', provider: 'claude', clock, signal: controller.signal, timing,
  });
  recorder.startReasoningSpan('claude-thinking-open');
  recorder.recordClaudeToolStart('tool-open', 'Bash', { command: 'git status' });
  clock.advance(17);
  controller.abort();
  timing.finish('aborted');

  const record = JSON.parse(log[0].replace(/^\[TurnTiming\] /, ''));
  expect(record.toolSteps[0]).toMatchObject({ name: 'git', durationMs: 17, ok: false });
  expect(record.reasoningMs).toBe(17);
});

// risk: reasoning attribution and fail-open timing — reasoning adds elapsed time without persisting its text/id, and a failed observer sink never aborts the tool callback.
it('aggregates exposed Claude and Codex reasoning spans into the turn record', async() => {
  const fixture = new RecorderFixture();
  fixture.recorder.startReasoningSpan('claude-thinking-private-id');
  fixture.clock.advance(24);
  fixture.recorder.finishReasoningSpan('claude-thinking-private-id');
  await fixture.recorder.recordCodexItem('item.started', { id: 'codex-reasoning-private-id', item_type: 'reasoning' });
  fixture.clock.advance(11);
  await fixture.recorder.recordCodexItem('item.completed', { id: 'codex-reasoning-private-id', item_type: 'reasoning' });

  const record = fixture.finish();
  expect(record.reasoningMs).toBe(35);
  expect(fixture.log[0]).not.toMatch(/private-id/);

  const failingTiming = {
    beginToolStep() { throw new Error('synthetic telemetry failure') },
    endToolStep() { throw new Error('synthetic telemetry failure') },
    addReasoning() { throw new Error('synthetic telemetry failure') },
  };
  const failOpenRecorder = new ToolStepRecorder({
    runId: 'run-observer-fail-open', provider: 'claude', clock: fixture.clock, timing: failingTiming,
  });
  expect(failOpenRecorder.startToolStep({ toolRunId: 'still-runs', toolName: 'Read', args: { file_path: '/private/path' }, source: 'claude_cli' })).toBe(true);
  fixture.clock.advance(5);
  expect(failOpenRecorder.finishToolStep('still-runs', true)).toBe(true);
  failOpenRecorder.startReasoningSpan('still-counts');
  fixture.clock.advance(3);
  expect(failOpenRecorder.finishReasoningSpan('still-counts')).toBe(3);
});

// risk: sensitive command/path leakage — timing records and activity labels contain only conservative safe labels.
it('keeps commands, arguments, fake secrets and paths out of TurnTiming logs', () => {
  const fixture = new RecorderFixture();
  const command = '/usr/bin/git -C /private/synthetic-workspace status --token SYNTHETIC_SECRET_91';
  const ambiguous = 'TOKEN=SYNTHETIC_SECRET_91 /private/bin/npx test --path /private/synthetic-workspace';
  expect(ToolStepRecorder.safeLabelForCommand(command)).toBe('shell');
  expect(ToolStepRecorder.safeLabelForCommand(ambiguous)).toBe('shell');

  fixture.recorder.recordClaudeToolStart('safe-cli', 'Bash', { command, cwd: '/private/synthetic-workspace' });
  fixture.recorder.recordClaudeToolResult('safe-cli', false);
  const record = fixture.finish();
  expect(record.toolSteps[0].name).toBe('shell');
  expect(fixture.log[0]).not.toMatch(/SYNTHETIC_SECRET_91|synthetic-workspace|--token|--path/);
});

it('keeps an attached recorder out of thread state copies (structured clone and JSON checkpoints)', () => {
  // risk: data integrity — a recorder holds a clock function; cloning state with it failed every agent turn ("could not be cloned").
  const metadata: Record<string, unknown> = { runId: 'run-1', options: {} };
  const recorder = new ToolStepRecorder({ runId: 'run-1', provider: 'codex', clock: { now: () => Date.now() } }).attachTo(metadata);

  expect(() => structuredClone({ metadata })).not.toThrow();
  expect(JSON.parse(JSON.stringify(metadata))).toEqual({ runId: 'run-1', options: {} });
  expect(ToolStepRecorder.attachedTo(metadata, 'run-1', 'codex')).toBe(recorder);
  expect(ToolStepRecorder.attachedTo(metadata, 'run-2', 'codex')).toBeNull();
  expect(ToolStepRecorder.attachedTo(metadata, 'run-1', 'claude')).toBeNull();
});
