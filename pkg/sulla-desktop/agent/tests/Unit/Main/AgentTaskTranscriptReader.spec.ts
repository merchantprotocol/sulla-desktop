// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { AgentTaskTranscriptReader } from '@pkg/main/AgentTaskTranscriptReader';
import { AgentTaskTranscriptIpcController } from '@pkg/main/agentTaskTranscriptIpc';

const BASE = Date.UTC(2026, 0, 1);

class TranscriptFixture {
  readonly directory: string;
  readonly logsDirectory: string;
  readonly logFile: string;
  readonly job: any;
  readonly history = { get: vi.fn() };
  readonly conversations = { getByThread: vi.fn() };
  readonly jobs: { job: ReturnType<typeof vi.fn> };
  readonly reader: AgentTaskTranscriptReader;

  private constructor(directory: string) {
    this.directory = directory;
    this.logsDirectory = path.join(directory, 'logs');
    this.logFile = path.join(this.logsDirectory, 'conv_worker-thread.jsonl');
    this.job = {
      jobId: 'job-transcript-1',
      status: 'completed',
      createdAt: BASE,
      finishedAt: BASE + 2000,
      taskCount: 1,
      results: [],
      parentThreadId: 'parent-thread',
      parentJobId: null,
      parentTaskIndex: null,
      tasks: [{
        agentId: 'codex-worker',
        label: 'Worker',
        prompt: 'UNREDACTED_TASK_PROMPT_SHOULD_NOT_BE_READ',
        status: 'completed',
        threadId: 'worker-thread',
        startedAt: BASE,
        returnedAt: BASE + 2000,
        finishedAt: BASE + 2000,
        summary: 'Returned result',
        completion: { label: 'Worker', status: 'completed', output: 'Returned result', threadId: 'worker-thread' },
      }],
    };
    this.jobs = { job: vi.fn(async() => this.job) };
    this.history.get.mockResolvedValue({
      checkins: [],
      messages: [],
    });
    this.conversations.getByThread.mockResolvedValue({ log_file: this.logFile });
    this.reader = new AgentTaskTranscriptReader({
      jobs: this.jobs,
      traceHistory: this.history as any,
      conversations: this.conversations,
      logsDir: () => this.logsDirectory,
    });
  }

  static async create(): Promise<TranscriptFixture> {
    return new TranscriptFixture(await mkdtemp(path.join(os.tmpdir(), 'sulla-agent-task-transcript-')));
  }

  async writeLines(lines: object[]): Promise<void> {
    await (await import('node:fs/promises')).mkdir(this.logsDirectory, { recursive: true });
    await writeFile(this.logFile, `${ lines.map(line => JSON.stringify(line)).join('\n') }\n`);
  }

  async dispose(): Promise<void> {
    await rm(this.directory, { recursive: true, force: true });
  }
}

describe('AgentTaskTranscriptReader', () => {
  let fixture: TranscriptFixture | undefined;
  afterEach(async() => fixture?.dispose());

  it('pages the complete mixed timeline oldest-to-newest without duplicate ids', async() => {
    // risk: data accuracy — old logs over 1,000 entries must remain reachable across cursor pages.
    fixture = await TranscriptFixture.create();
    const lines = Array.from({ length: 1004 }, (_value, index) => ({
      type: 'message', role: index === 0 ? 'user' : 'assistant',
      ts: new Date(BASE + index * 1000).toISOString(),
      content: index === 0 ? `message-${ index } ${ 'b'.repeat(2500) }` : `message-${ index } ${ 'x'.repeat(4200) }`,
    }));
    fixture.job.finishedAt = BASE + 2_000_000;
    fixture.job.tasks[0].returnedAt = BASE + 2_000_000;
    fixture.job.tasks[0].finishedAt = BASE + 2_000_000;
    await fixture.writeLines(lines);
    fixture.history.get.mockResolvedValue({
      checkins: [{ step: 'Check in', summary: 'Halfway', filesTouched: ['file.ts'], blockers: [], createdAt: BASE + 500_500 }],
      messages: [{ message: 'Continue the task', createdAt: BASE + 700_500 }],
    });

    const pages = [];
    let cursor: string | undefined;
    do {
      const page = await fixture.reader.page('job-transcript-1', 0, cursor, 200);
      pages.push(page);
      cursor = page.olderCursor ?? undefined;
      expect(pages.length).toBeLessThan(10);
    } while (cursor);

    const entries = pages.reverse().flatMap(page => page.entries);
    expect(entries).toHaveLength(1007);
    expect(new Set(entries.map(entry => entry.id)).size).toBe(entries.length);
    expect(entries[0].kind).toBe('brief');
    expect(entries[0].text?.length).toBeGreaterThan(2000);
    expect(entries.some(entry => entry.kind === 'checkin' && entry.text?.includes('Halfway'))).toBe(true);
    expect(entries.some(entry => entry.kind === 'steer' && entry.text === 'Continue the task')).toBe(true);
    expect(entries.at(-2)?.text).toContain('x'.repeat(4000));
    expect(entries.at(-1)).toMatchObject({ kind: 'result', text: 'Returned result' });
    expect(entries.map(entry => Date.parse(entry.ts))).toEqual([...entries.map(entry => Date.parse(entry.ts))].sort((a, b) => a - b));
  });

  it('preserves redacted tool values in previews and full payloads without reading the task prompt', async() => {
    // risk: privacy — transcript expansion must not recover unredacted tool values from another store.
    fixture = await TranscriptFixture.create();
    await fixture.writeLines([{
      type: 'tool_call',
      ts: new Date(BASE).toISOString(),
      toolName: 'vault_set_credential',
      toolCallId: 'tool-call-1',
      args: { token: '[REDACTED]', note: 'safe', padding: 'x'.repeat(150_000) },
      result: 'Saved',
    }]);

    const page = await fixture.reader.page('job-transcript-1', 0);
    const tool = page.entries.find(entry => entry.kind === 'tool');
    expect(tool?.tool?.argsPreview).toContain('[REDACTED]');
    expect(tool?.tool?.hasMore).toBe(true);
    expect(page.notices.some(notice => notice.kind === 'truncated')).toBe(true);
    expect(JSON.stringify(page)).not.toContain('UNREDACTED_TASK_PROMPT_SHOULD_NOT_BE_READ');
    const payload = await fixture.reader.payload('job-transcript-1', 0, tool!.id);
    expect(payload?.args).toContain('[REDACTED]');
    expect(payload?.args.length).toBeGreaterThan(150_000);
    expect(payload?.args).not.toContain('UNREDACTED');
    expect(payload?.result).toBe('Saved');
  });

  it('scrubs secrets in commands, results, and saved task text before preview or payload', async() => {
    // risk: privacy — legacy conversation logs are not secret-scrubbed at write time.
    fixture = await TranscriptFixture.create();
    const githubToken = `ghp_${ 'a'.repeat(36) }`;
    const anthropicToken = `sk-ant-${ 'b'.repeat(36) }`;
    await fixture.writeLines([
      { type: 'message', role: 'user', ts: new Date(BASE).toISOString(), content: 'Start task' },
      { type: 'message', role: 'assistant', ts: new Date(BASE + 500).toISOString(), content: `token=${ githubToken }` },
      {
        type: 'tool_call', ts: new Date(BASE + 1000).toISOString(), toolName: 'shell', toolCallId: 'tool-secret',
        args: { command: `export GITHUB_TOKEN=${ githubToken }`, note: '[REDACTED]' },
        result: `Authorization: Bearer ${ anthropicToken }`,
      },
    ]);
    fixture.history.get.mockResolvedValue({
      checkins: [{ step: 'Stored', summary: `password=${ githubToken }`, filesTouched: [], blockers: [], createdAt: BASE + 1500 }],
      messages: [{ message: `Bearer ${ anthropicToken }`, createdAt: BASE + 1600 }],
    });

    const page = await fixture.reader.page('job-transcript-1', 0);
    const tool = page.entries.find(entry => entry.kind === 'tool')!;
    expect(tool.tool?.argsPreview).toContain('[REDACTED TOKEN]');
    expect(tool.tool?.argsPreview).toContain('[REDACTED]');
    expect(tool.tool?.resultPreview).toContain('Authorization: [REDACTED]');
    expect(page.entries.find(entry => entry.kind === 'assistant')?.text).toContain('token=[REDACTED]');
    expect(page.entries.find(entry => entry.kind === 'checkin')?.text).toContain('password=[REDACTED]');
    expect(page.entries.find(entry => entry.kind === 'steer')?.text).toContain('Bearer [REDACTED]');

    const payload = await fixture.reader.payload('job-transcript-1', 0, tool.id);
    expect(payload.args).toContain('[REDACTED TOKEN]');
    expect(payload.args).toContain('[REDACTED]');
    expect(payload.result).toContain('Authorization: [REDACTED]');
    expect(JSON.stringify({ page, payload })).not.toContain(githubToken);
    expect(JSON.stringify({ page, payload })).not.toContain(anthropicToken);
  });

  it('reads a retained log by threadId when its job row has expired, including older pages and tool payloads', async() => {
    // risk: data accuracy — pruning a job must not make its retained conversation inaccessible.
    fixture = await TranscriptFixture.create();
    await fixture.writeLines([
      { type: 'message', role: 'user', ts: new Date(BASE).toISOString(), content: 'Original brief' },
      { type: 'message', role: 'assistant', ts: new Date(BASE + 500).toISOString(), content: 'Assistant response' },
      { type: 'tool_call', ts: new Date(BASE + 1000).toISOString(), toolName: 'read_file', args: { path: 'README.md' }, result: 'available' },
    ]);
    fixture.jobs.job.mockResolvedValue(undefined);

    const newest = await fixture.reader.page({ threadId: 'worker-thread', limit: 1 });
    expect(newest.task).toMatchObject({ status: 'unknown', live: false, threadId: 'worker-thread' });
    expect(newest.entries).toHaveLength(1);
    expect(newest.entries[0].kind).toBe('tool');
    expect(newest.notices).toContainEqual({ kind: 'partial-log', text: 'Job record expired: check-ins and result are not available.' });
    const payload = await fixture.reader.payload({ threadId: 'worker-thread', entryId: newest.entries[0].id });
    expect(payload).toEqual({ args: '{\n  "path": "README.md"\n}', result: 'available' });

    const middle = await fixture.reader.page({ threadId: 'worker-thread', before: newest.olderCursor!, limit: 1 });
    const oldest = await fixture.reader.page({ threadId: 'worker-thread', before: middle.olderCursor!, limit: 1 });
    expect(middle.entries[0].text).toBe('Assistant response');
    expect(oldest.entries[0].kind).toBe('brief');
    expect(new Set([...newest.entries, ...middle.entries, ...oldest.entries].map(entry => entry.id)).size).toBe(3);
    expect(fixture.jobs.job).not.toHaveBeenCalled();
  });

  it('derives tool status from persisted results and task liveness, with optional duration fields', async() => {
    // risk: data accuracy — unfinished, failed, and completed tool calls must not be conflated.
    fixture = await TranscriptFixture.create();
    fixture.job.status = 'running';
    fixture.job.tasks[0].status = 'running';
    await fixture.writeLines([
      { type: 'tool_call', ts: new Date(BASE + 1000).toISOString(), toolCallId: 'pending', toolName: 'Bash', args: {} },
      { type: 'tool_call', ts: new Date(BASE + 2000).toISOString(), toolCallId: 'failed', toolName: 'Bash', args: {}, result: { error: 'command failed' } },
      { type: 'tool_call', ts: new Date(BASE + 6000).toISOString(), startedAt: new Date(BASE + 4000).toISOString(), toolCallId: 'timed', toolName: 'Bash', args: {}, result: 'done' },
      { type: 'tool_call', ts: new Date(BASE + 7000).toISOString(), toolCallId: 'explicit-duration', toolName: 'Bash', args: {}, durationMs: 123, result: 'done' },
    ]);

    const livePage = await fixture.reader.page('job-transcript-1', 0);
    const liveTools = new Map(livePage.entries.filter(entry => entry.kind === 'tool').map(entry => [entry.tool?.callId, entry.tool]));
    expect(liveTools.get('pending')).toMatchObject({ status: 'running', durationMs: null });
    expect(liveTools.get('failed')).toMatchObject({ status: 'error', durationMs: null });
    expect(liveTools.get('timed')).toMatchObject({ status: 'ok', durationMs: 2000 });
    expect(liveTools.get('explicit-duration')).toMatchObject({ status: 'ok', durationMs: 123 });

    fixture.job.status = 'completed';
    fixture.job.tasks[0].status = 'completed';
    const finishedPage = await fixture.reader.page('job-transcript-1', 0);
    expect(finishedPage.entries.find(entry => entry.tool?.callId === 'pending')?.tool?.status).toBe('ok');
  });

  it('returns the complete records and an explicit notice for missing or half-written logs', async() => {
    // risk: data accuracy — a lost worker or interrupted append must not hide saved check-ins or throw.
    fixture = await TranscriptFixture.create();
    fixture.history.get.mockResolvedValue({
      checkins: [{ step: 'Saved', summary: 'One check-in survived', filesTouched: [], blockers: [], createdAt: BASE }],
      messages: [{ message: 'Steering survived', createdAt: BASE + 10 }],
    });
    const missing = await fixture.reader.page('job-transcript-1', 0);
    expect(missing.notices.some(notice => notice.kind === 'missing-log')).toBe(true);
    expect(missing.entries.map(entry => entry.kind)).toContain('checkin');
    expect(missing.entries.map(entry => entry.kind)).toContain('steer');

    await (await import('node:fs/promises')).mkdir(fixture.logsDirectory, { recursive: true });
    await writeFile(fixture.logFile, `${ JSON.stringify({ type: 'message', role: 'assistant', ts: new Date(BASE).toISOString(), content: 'complete' }) }\n{"type":"message","role":"assistant"`);
    const partial = await fixture.reader.page('job-transcript-1', 0);
    expect(partial.entries.some(entry => entry.text === 'complete')).toBe(true);
    expect(partial.notices.some(notice => notice.kind === 'partial-log')).toBe(true);
  });

  it('reads terminal metadata without changing the job or promoting/restarting the task', async() => {
    // risk: lifecycle integrity — merely opening a finished task must be observational only.
    fixture = await TranscriptFixture.create();
    await fixture.writeLines([]);
    const before = structuredClone(fixture.job);

    const page = await fixture.reader.page('job-transcript-1', 0);

    expect(page.task).toMatchObject({ status: 'completed', live: false, threadId: 'worker-thread' });
    expect(fixture.job).toEqual(before);
    expect(fixture.jobs.job).toHaveBeenCalledTimes(1);
  });

  it('registers the shared page and payload invoke channels and delegates them read-only', async() => {
    // risk: permissions — only the main application frame can inspect a task transcript.
    const handlers = new Map<string, (...args: any[]) => unknown>();
    const ipc = { handle: (channel: string, listener: (...args: any[]) => unknown) => handlers.set(channel, listener) };
    const reader = { page: vi.fn(async() => ({ task: {} as any, entries: [], olderCursor: null, notices: [] })), payload: vi.fn(async() => ({ args: '[REDACTED]', result: '' })) };
    const sender = { mainFrame: { url: 'file:///app/index.html' } };
    const event = { sender, senderFrame: sender.mainFrame };
    new AgentTaskTranscriptIpcController(ipc as any, reader, { isAppWindow: () => true }).register();

    await handlers.get('agents:task-transcript')!(event, { jobId: 'job', taskIndex: 3, before: 'cursor', limit: 12 });
    await handlers.get('agents:task-transcript-payload')!(event, { jobId: 'job', taskIndex: 3, entryId: 'log:00000000000000000001' });
    await handlers.get('agents:task-transcript')!(event, { threadId: 'old-thread', limit: 20 });
    await handlers.get('agents:task-transcript-payload')!(event, { threadId: 'old-thread', entryId: 'log:00000000000000000001' });

    expect([...handlers.keys()]).toEqual(['agents:task-transcript', 'agents:task-transcript-payload']);
    expect(reader.page).toHaveBeenCalledWith('job', 3, 'cursor', 12);
    expect(reader.payload).toHaveBeenCalledWith('job', 3, 'log:00000000000000000001');
    expect(reader.page).toHaveBeenCalledWith({ threadId: 'old-thread', limit: 20 });
    expect(reader.payload).toHaveBeenCalledWith({ threadId: 'old-thread', entryId: 'log:00000000000000000001' });
    await expect(handlers.get('agents:task-transcript')!({ ...event, senderFrame: { url: 'https://evil.example' } }, { jobId: 'job', taskIndex: 0 }) as Promise<unknown>).rejects.toThrow('Only the Desktop application');
  });
});
