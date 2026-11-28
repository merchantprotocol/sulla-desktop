// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { expect, it } from 'vitest';

import { ClaudeToolEventTracker } from '../../../languagemodels/claudeToolEvents';
import { CodexToolEventEmitter } from '../../../languagemodels/codexToolEvents';
import { ProviderToolTranscript, ProviderToolTranscriptSink } from '../../../nodes/ProviderToolTranscript';
import { ToolStepRecorder, type ToolStepCallEvent, type ToolStepResultEvent } from '../../../services/ToolStepRecorder';
import { TurnTiming } from '../../../services/TurnTiming';

class TestClock {
  constructor(private value = 1_000) {}
  epochNow(): number { return this.value }
  now(): number { return this.value }
  advance(ms: number): void { this.value += ms }
}

class RecorderFixture {
  readonly clock = new TestClock();
  readonly log: string[] = [];
  readonly calls: ToolStepCallEvent[] = [];
  readonly results: ToolStepResultEvent[] = [];
  readonly timing = new TurnTiming({
    clock: this.clock,
    perfLog: { log: line => this.log.push(line) },
    runId: 'run-safe-1', surface: 'chat', provider: 'codex', model: 'codex-fixture', threadId: 'thread-fixture', startedAtMs: 1_000,
  });
  readonly recorder = new ToolStepRecorder({
    runId: 'run-safe-1', provider: 'codex', clock: this.clock, timing: this.timing,
    emitter: {
      emitCall: event => { this.calls.push(event); return true },
      emitResult: event => { this.results.push(event); return true },
    },
  });
}

// risk: tool-step accuracy — the Codex CLI command step must pair its start and completion exactly once.
it('records Codex command_execution duration and success from item.started/item.completed', async() => {
  const fixture = new RecorderFixture();
  const codex = new CodexToolEventEmitter();
  const started = codex.started({ id: 'command-1', item_type: 'command_execution', command: '/usr/bin/git status --porcelain', cwd: '/private/workspace' })!;
  await fixture.recorder.startToolStep({
    toolRunId: started.toolUseId, toolName: started.toolName, args: started.input, source: 'codex_cli', provider: 'codex', kind: 'provider',
  });
  fixture.clock.advance(23);
  let completed!: Promise<boolean>;
  codex.emit('item.completed', {
    id: 'command-1', item_type: 'command_execution', command: '/usr/bin/git status --porcelain', status: 'completed', exit_code: 0, aggregated_output: 'ok',
  }, event => { completed = fixture.recorder.finishToolStep(event.toolUseId, event.isError !== true, event.error, event.result) });
  await completed;

  expect(fixture.calls).toHaveLength(1);
  expect(fixture.calls[0]).toMatchObject({ phase: 'tool_call', toolName: 'command_execution', step: {
    runId: 'run-safe-1', provider: 'codex', source: 'codex_cli', safeLabel: 'shell', startedAt: 1_000,
  } });
  expect(fixture.results).toEqual([expect.objectContaining({ phase: 'tool_result', success: true, step: {
    stepId: fixture.calls[0].step.stepId, endedAt: 1_023, durationMs: 23, ok: true,
  } })]);
  fixture.timing.finish('ok');
  expect(JSON.parse(fixture.log[0].replace(/^\[TurnTiming\] /, '')).toolSteps).toEqual([
    { name: 'shell', source: 'codex_cli', startMs: 0, endMs: 23, durationMs: 23, ok: true },
  ]);
});

// risk: failed command accuracy — non-zero Codex exit status must settle the correlated step as failed.
it('records failed Codex command_execution steps as ok=false', async() => {
  const fixture = new RecorderFixture();
  const codex = new CodexToolEventEmitter();
  const started = codex.started({ id: 'command-fail', item_type: 'command_execution', command: 'grep needle' })!;
  await fixture.recorder.startToolStep({
    toolRunId: started.toolUseId, toolName: started.toolName, args: started.input, source: 'codex_cli', provider: 'codex', kind: 'provider',
  });
  fixture.clock.advance(8);
  let completed!: Promise<boolean>;
  codex.emit('item.completed', {
    id: 'command-fail', item_type: 'command_execution', status: 'failed', exit_code: 2, stderr: 'synthetic failure',
  }, event => { completed = fixture.recorder.finishToolStep(event.toolUseId, event.isError !== true, event.error, event.result) });
  await completed;

  expect(fixture.results[0]).toMatchObject({ success: false, step: { durationMs: 8, ok: false } });
  fixture.timing.finish('error');
  expect(JSON.parse(fixture.log[0].replace(/^\[TurnTiming\] /, '')).toolSteps[0]).toMatchObject({ name: 'grep', ok: false, durationMs: 8 });
});

// risk: tool-step accuracy — Claude tool_use/tool_result correlation must record the same start and stop timestamps as the UI event.
it('records Claude Bash tool_use/tool_result timing with a safe executable label', async() => {
  const fixture = new RecorderFixture();
  let started!: Promise<boolean>;
  let completed!: Promise<boolean>;
  const claude = new ClaudeToolEventTracker({
    onToolStarted: event => { started = fixture.recorder.recordClaudeToolStart(event.toolUseId, event.toolName, event.input) },
    onToolEvent: event => { completed = fixture.recorder.recordClaudeToolResult(event.toolUseId, event.isError ? event.error : event.result, event.isError === true) },
  }, () => fixture.clock.now());
  claude.noteStart('claude-id', 'Bash', { command: 'npx vitest run --token synthetic-secret', cwd: '/private/workspace' });
  await started;
  fixture.clock.advance(31);
  claude.noteResult('claude-id', 'completed', false);
  await completed;

  expect(fixture.calls[0]).toMatchObject({ step: { provider: 'claude', source: 'claude_cli', safeLabel: 'npx' } });
  expect(fixture.results[0]).toMatchObject({ success: true, step: { durationMs: 31, ok: true } });
});

// risk: live provider delivery — the actual transcript bridge must emit one correlated step pair.
it('routes BaseNode-style provider transcript callbacks through the shared recorder', async() => {
  const fixture = new RecorderFixture();
  const transcript = new ProviderToolTranscript(new ProviderToolTranscriptSink(
    'run-safe-1',
    (toolRunId, toolName, input, kind) => fixture.recorder.startToolStep({
      toolRunId, toolName, args: input, kind, source: 'claude_cli', provider: 'claude',
      ...(toolName === 'Bash' && typeof (input as any)?.command === 'string' ? { command: (input as any).command } : {}),
    }),
    (toolRunId, success, error, result) => fixture.recorder.finishToolStep(toolRunId, success, error, result),
    () => {}, () => {},
  ));

  transcript.started({ toolUseId: 'provider-call-1', toolName: 'Bash', input: { command: 'npx vitest run --token SYNTHETIC_SECRET_91' } });
  await Promise.resolve();
  fixture.clock.advance(19);
  transcript.finished({ toolUseId: 'provider-call-1', toolName: 'Bash', input: { command: 'npx vitest run --token SYNTHETIC_SECRET_91' }, result: 'ok' });
  await new Promise(resolve => setTimeout(resolve, 0));

  expect(fixture.calls).toHaveLength(1);
  expect(fixture.results).toHaveLength(1);
  expect(fixture.calls[0].step).toMatchObject({ provider: 'claude', source: 'claude_cli', safeLabel: 'npx' });
  expect(fixture.results[0]).toMatchObject({ toolRunId: fixture.calls[0].toolRunId, step: { durationMs: 19, ok: true } });
});

// risk: provider failure accuracy — Claude's tool_result is_error must settle the matching step as failed.
it('records a failed Claude tool_result with ok=false', async() => {
  const fixture = new RecorderFixture();
  let started!: Promise<boolean>;
  let completed!: Promise<boolean>;
  const claude = new ClaudeToolEventTracker({
    onToolStarted: event => { started = fixture.recorder.recordClaudeToolStart(event.toolUseId, event.toolName, event.input) },
    onToolEvent: event => { completed = fixture.recorder.recordClaudeToolResult(event.toolUseId, event.isError ? event.error : event.result, event.isError === true) },
  }, () => fixture.clock.now());
  claude.noteStart('claude-failed', 'Read', { file_path: '/private/synthetic' });
  await started;
  fixture.clock.advance(14);
  claude.noteResult('claude-failed', 'synthetic tool error', true);
  await completed;

  expect(fixture.calls[0].step.safeLabel).toBe('Read');
  expect(fixture.results[0]).toMatchObject({ success: false, error: 'synthetic tool error', step: { durationMs: 14, ok: false } });
});

// risk: command privacy — a Bash block without finalized input must not leak the generic tool name or partial arguments.
it('labels a Claude Bash call with incomplete input as shell', async() => {
  const fixture = new RecorderFixture();
  await fixture.recorder.recordClaudeToolStart('claude-incomplete', 'Bash', {});
  expect(fixture.calls[0].step.safeLabel).toBe('shell');
  await fixture.recorder.recordClaudeToolResult('claude-incomplete', 'ok', false);
});

// risk: container subagent visibility — its real Codex item path must emit the same paired progress rows.
it('routes container Codex item events through the recorder and emits start plus completion', async() => {
  const fixture = new RecorderFixture();
  await fixture.recorder.recordCodexItem('item.started', {
    call_id: 'container-item-7', item_type: 'mcp_tool_call', server: 'sulla', tool: 'files/search', arguments: { query: '/private/synthetic-secret' },
  });
  fixture.clock.advance(12);
  await fixture.recorder.recordCodexItem('item.completed', {
    call_id: 'container-item-7', item_type: 'mcp_tool_call', result: { matches: [] },
  });

  expect(fixture.calls[0].toolRunId).toContain('-container-item-7');
  expect(fixture.results[0]).toMatchObject({ toolRunId: fixture.calls[0].toolRunId, success: true, step: { durationMs: 12, ok: true } });
  expect(fixture.calls[0]).toMatchObject({ step: { provider: 'codex', source: 'mcp', safeLabel: 'sulla files/search' } });
  expect(ToolStepRecorder.safeLabelForCodexItem({ server: 'sulla', tool: 'files/search' }, 'mcp_tool_call')).toBe(fixture.calls[0].step.safeLabel);

  const parallelContainer = new RecorderFixture();
  await parallelContainer.recorder.recordCodexItem('item.started', { call_id: 'container-item-7', item_type: 'mcp_tool_call', server: 'sulla', tool: 'files/search' });
  expect(parallelContainer.calls[0].toolRunId).not.toBe(fixture.calls[0].toolRunId);
});

// risk: incomplete provider input — a shell step without executable data must remain a safe generic label.
it('labels Codex command_execution without command data as shell', async() => {
  const fixture = new RecorderFixture();
  await fixture.recorder.recordCodexItem('item.started', { id: 'missing-command', item_type: 'command_execution' });
  expect(fixture.calls[0].step.safeLabel).toBe('shell');
  await fixture.recorder.recordCodexItem('item.completed', { id: 'missing-command', item_type: 'command_execution', status: 'completed' });
});

// risk: aborted command safety — a process killed without tool_result must not leave a running row.
it('closes outstanding steps as failed when the run is aborted', async() => {
  const controller = new AbortController();
  const clock = new TestClock();
  let result!: ToolStepResultEvent;
  let reasoningMs = 0;
  let resultArrived!: () => void;
  const received = new Promise<void>(resolve => { resultArrived = resolve });
  const recorder = new ToolStepRecorder({
    runId: 'run-aborted', provider: 'claude', clock, signal: controller.signal,
    timing: { beginToolStep() {}, endToolStep() {}, addReasoning: ms => { reasoningMs += ms } },
    emitter: {
      emitCall: () => true,
      emitResult: event => { result = event; resultArrived(); return true },
    },
  });
  recorder.startReasoningSpan('claude-thinking-open');
  await recorder.recordClaudeToolStart('tool-open', 'Bash', { command: 'git status' });
  clock.advance(17);
  controller.abort();
  await received;

  expect(result).toMatchObject({ success: false, error: 'interrupted', step: { durationMs: 17, ok: false } });
  expect(reasoningMs).toBe(17);
});

// risk: reasoning attribution — provider thinking spans must contribute elapsed time without storing their text.
it('aggregates exposed Claude and Codex reasoning spans into the turn record', async() => {
  const fixture = new RecorderFixture();
  fixture.recorder.startReasoningSpan('claude-thinking-0');
  fixture.clock.advance(24);
  fixture.recorder.finishReasoningSpan('claude-thinking-0');
  await fixture.recorder.recordCodexItem('item.started', { id: 'codex-reasoning-1', item_type: 'reasoning' });
  fixture.clock.advance(11);
  await fixture.recorder.recordCodexItem('item.completed', { id: 'codex-reasoning-1', item_type: 'reasoning' });
  fixture.timing.finish('ok');

  const record = JSON.parse(fixture.log[0].replace(/^\[TurnTiming\] /, ''));
  expect(record.reasoningMs).toBe(35);
  expect(fixture.log[0]).not.toContain('claude-thinking');
});

// risk: sensitive command/path leakage — only shared safe labels may reach activity text, step labels, or perf records.
it('keeps commands, arguments, fake secrets and paths out of safe activity labels and TurnTiming logs', async() => {
  const fixture = new RecorderFixture();
  const command = '/usr/bin/git -C /private/synthetic-workspace status --token SYNTHETIC_SECRET_91';
  const ambiguous = 'TOKEN=SYNTHETIC_SECRET_91 /private/bin/npx test --path /private/synthetic-workspace';
  const activity = `Using ${ ToolStepRecorder.safeLabelForCommand(command) }`;
  expect(activity).toBe('Using shell');
  expect(ToolStepRecorder.safeLabelForCommand(ambiguous)).toBe('shell');

  await fixture.recorder.recordClaudeToolStart('safe-cli', 'Bash', { command, cwd: '/private/synthetic-workspace' });
  fixture.clock.advance(5);
  await fixture.recorder.recordClaudeToolResult('safe-cli', 'ok', false);
  fixture.timing.finish('ok');
  const line = fixture.log[0];
  expect(fixture.calls[0].step.safeLabel).toBe('shell');
  expect(`${ activity } ${ fixture.calls[0].step.safeLabel } ${ line }`).not.toMatch(/SYNTHETIC_SECRET_91|synthetic-workspace|--token|--path/);
});
