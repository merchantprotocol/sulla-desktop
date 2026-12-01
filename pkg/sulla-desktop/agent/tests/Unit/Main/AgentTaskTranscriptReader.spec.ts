// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs, { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { AgentTaskTranscriptLogReader } from '@pkg/main/AgentTaskTranscriptLogReader';
import { AgentTaskTranscriptReader } from '@pkg/main/AgentTaskTranscriptReader';
import { AgentTaskTranscriptIpcController } from '@pkg/main/agentTaskTranscriptIpc';

const BASE = Date.UTC(2026, 0, 1);

/** Wraps fs so a test can see how many log bytes one page request actually read. */
class CountingFileSystem {
  bytesRead = 0;

  open = async(file: string, flags: string) => {
    const handle = await fs.open(file, flags);
    const counter = this;
    return {
      stat: () => handle.stat(),
      close: () => handle.close(),
      async read(buffer: Buffer, offset: number, length: number, position: number) {
        const result = await handle.read(buffer, offset, length, position);
        counter.bytesRead += result.bytesRead;
        return result;
      },
    };
  };

  realpath = (file: string) => fs.realpath(file);
}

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
      const page = await fixture.reader.page({ jobId: 'job-transcript-1', taskIndex: 0, before: cursor, limit: 200 });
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

    const page = await fixture.reader.page({ jobId: 'job-transcript-1', taskIndex: 0 });
    const tool = page.entries.find(entry => entry.kind === 'tool');
    expect(tool?.tool?.argsPreview).toContain('[REDACTED]');
    expect(tool?.tool?.hasMore).toBe(true);
    expect(page.notices.some(notice => notice.kind === 'truncated')).toBe(true);
    expect(JSON.stringify(page)).not.toContain('UNREDACTED_TASK_PROMPT_SHOULD_NOT_BE_READ');
    const payload = await fixture.reader.payload({ jobId: 'job-transcript-1', taskIndex: 0, entryId: tool!.id });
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

    const page = await fixture.reader.page({ jobId: 'job-transcript-1', taskIndex: 0 });
    const tool = page.entries.find(entry => entry.kind === 'tool')!;
    expect(tool.tool?.argsPreview).toContain('GITHUB_TOKEN=[REDACTED]');
    expect(tool.tool?.resultPreview).toContain('Authorization: Bearer [REDACTED]');
    expect(page.entries.find(entry => entry.kind === 'assistant')?.text).toContain('token=[REDACTED]');
    expect(page.entries.find(entry => entry.kind === 'checkin')?.text).toContain('password=[REDACTED]');
    expect(page.entries.find(entry => entry.kind === 'steer')?.text).toContain('Bearer [REDACTED]');

    const payload = await fixture.reader.payload({ jobId: 'job-transcript-1', taskIndex: 0, entryId: tool.id });
    expect(payload.args).toContain('GITHUB_TOKEN=[REDACTED]');
    expect(payload.result).toContain('Authorization: Bearer [REDACTED]');
    expect(JSON.stringify({ page, payload })).not.toContain(githubToken);
    expect(JSON.stringify({ page, payload })).not.toContain(anthropicToken);
  });

  it('scrubs every returned string and keeps raw identities out of paging cursors', async() => {
    // risk: privacy — metadata, saved history, ids, and the opaque cursor are all transcript IPC output.
    fixture = await TranscriptFixture.create();
    const token = `ghp_${ 'A'.repeat(36) }`;
    const jobId = `job-${ token }`;
    fixture.job.parentJobId = `parent-${ token }`;
    fixture.job.tasks[0].agentId = `agent-${ token }`;
    fixture.job.tasks[0].label = `Worker ${ token }`;
    fixture.job.tasks[0].finishedAt = `GITHUB_TOKEN=${ token }`;
    fixture.job.tasks[0].completion.output = `DB_PASSWORD=${ token }`;
    fixture.history.get.mockResolvedValue({
      checkins: [{ step: `Step ${ token }`, summary: `API_KEY=${ token }`, filesTouched: [`file-${ token }`], blockers: [], createdAt: BASE + 250 }],
      messages: [{ message: `Bearer ${ token }`, createdAt: BASE + 300 }],
    });
    await fixture.writeLines([{
      type: 'tool_call', ts: new Date(BASE + 500).toISOString(), toolName: `tool-${ token }`,
      args: { command: `echo ${ token }`, clientSecret: token }, result: { result: `Authorization: Bearer ${ token }` },
    }]);

    const newest = await fixture.reader.page({ jobId, taskIndex: 0, limit: 1 });
    expect(newest.olderCursor).toBeTruthy();
    const cursorText = Buffer.from(newest.olderCursor!, 'base64url').toString('utf8');
    expect(cursorText).not.toContain(jobId);
    expect(cursorText).not.toContain(token);

    const older = await fixture.reader.page({ jobId, taskIndex: 0, before: newest.olderCursor!, limit: 20 });
    const olderTool = older.entries.find(entry => entry.kind === 'tool');
    expect(olderTool).toBeTruthy();
    const payload = await fixture.reader.payload({ jobId, taskIndex: 0, entryId: olderTool!.id });
    expect(JSON.stringify({ newest, older, payload })).not.toContain(token);
    expect(newest.task.label).toContain('[REDACTED TOKEN]');
    expect(newest.task.parentJobId).toContain('[REDACTED TOKEN]');
    expect(payload.args).toContain('[REDACTED TOKEN]');
  });

  it('redacts a token before truncating when the token prefix straddles the preview boundary', async() => {
    // risk: privacy — truncating first can leave an unrecognizable prefix of a secret token.
    fixture = await TranscriptFixture.create();
    const token = `ghp_${ 'B'.repeat(36) }`;
    const previewBytes = 4 * 1024;
    const valueStart = JSON.stringify({ command: '' }, null, 2).indexOf('""') + 1;
    const tokenStart = previewBytes - 16;
    const command = `${ 'x'.repeat(tokenStart - valueStart - 1) } ${ token }`;
    await fixture.writeLines([{
      type: 'tool_call', ts: new Date(BASE).toISOString(), toolName: 'shell', args: { command }, result: 'ok',
    }]);

    const page = await fixture.reader.page({ jobId: 'job-transcript-1', taskIndex: 0 });
    const argsPreview = page.entries.find(entry => entry.kind === 'tool')?.tool?.argsPreview ?? '';
    expect(argsPreview).toContain('[REDACTED TOKEN]');
    expect(argsPreview).not.toContain('ghp_B');
    expect(argsPreview).not.toContain(token);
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
    const token = `ghp_${ 'C'.repeat(36) }`;
    const threadId = `worker-thread-${ token }`;

    const newest = await fixture.reader.page({ threadId, limit: 1 });
    expect(newest.task).toMatchObject({ status: 'unknown', live: false });
    expect(newest.task.threadId).toContain('[REDACTED TOKEN]');
    expect(JSON.stringify(newest)).not.toContain(token);
    expect(Buffer.from(newest.olderCursor!, 'base64url').toString('utf8')).not.toContain(token);
    expect(newest.entries).toHaveLength(1);
    expect(newest.entries[0].kind).toBe('tool');
    expect(newest.notices).toContainEqual({ kind: 'partial-log', text: 'Job record expired: check-ins and result are not available.' });
    const payload = await fixture.reader.payload({ threadId, entryId: newest.entries[0].id });
    expect(payload).toEqual({ args: '{\n  "path": "README.md"\n}', result: 'available' });

    const middle = await fixture.reader.page({ threadId, before: newest.olderCursor!, limit: 1 });
    const oldest = await fixture.reader.page({ threadId, before: middle.olderCursor!, limit: 1 });
    expect(JSON.stringify({ newest, middle, oldest, payload })).not.toContain(token);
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

    const livePage = await fixture.reader.page({ jobId: 'job-transcript-1', taskIndex: 0 });
    const liveTools = new Map(livePage.entries.filter(entry => entry.kind === 'tool').map(entry => [entry.tool?.callId, entry.tool]));
    expect(liveTools.get('pending')).toMatchObject({ status: 'running', durationMs: null });
    expect(liveTools.get('failed')).toMatchObject({ status: 'error', durationMs: null });
    expect(liveTools.get('timed')).toMatchObject({ status: 'ok', durationMs: 2000 });
    expect(liveTools.get('explicit-duration')).toMatchObject({ status: 'ok', durationMs: 123 });

    fixture.job.status = 'completed';
    fixture.job.tasks[0].status = 'completed';
    const finishedPage = await fixture.reader.page({ jobId: 'job-transcript-1', taskIndex: 0 });
    expect(finishedPage.entries.find(entry => entry.tool?.callId === 'pending')?.tool?.status).toBe('ok');
  });

  it('returns the complete records and an explicit notice for missing or half-written logs', async() => {
    // risk: data accuracy — a lost worker or interrupted append must not hide saved check-ins or throw.
    fixture = await TranscriptFixture.create();
    fixture.history.get.mockResolvedValue({
      checkins: [{ step: 'Saved', summary: 'One check-in survived', filesTouched: [], blockers: [], createdAt: BASE }],
      messages: [{ message: 'Steering survived', createdAt: BASE + 10 }],
    });
    const missing = await fixture.reader.page({ jobId: 'job-transcript-1', taskIndex: 0 });
    expect(missing.notices.some(notice => notice.kind === 'missing-log')).toBe(true);
    expect(missing.entries.map(entry => entry.kind)).toContain('checkin');
    expect(missing.entries.map(entry => entry.kind)).toContain('steer');

    await (await import('node:fs/promises')).mkdir(fixture.logsDirectory, { recursive: true });
    await writeFile(fixture.logFile, `${ JSON.stringify({ type: 'message', role: 'assistant', ts: new Date(BASE).toISOString(), content: 'complete' }) }\n{"type":"message","role":"assistant"`);
    const partial = await fixture.reader.page({ jobId: 'job-transcript-1', taskIndex: 0 });
    expect(partial.entries.some(entry => entry.text === 'complete')).toBe(true);
    expect(partial.notices.some(notice => notice.kind === 'partial-log')).toBe(true);
  });

  it('reads terminal metadata without changing the job or promoting/restarting the task', async() => {
    // risk: lifecycle integrity — merely opening a finished task must be observational only.
    fixture = await TranscriptFixture.create();
    await fixture.writeLines([]);
    const before = structuredClone(fixture.job);

    const page = await fixture.reader.page({ jobId: 'job-transcript-1', taskIndex: 0 });

    expect(page.task).toMatchObject({ status: 'completed', live: false, threadId: 'worker-thread' });
    expect(fixture.job).toEqual(before);
    expect(fixture.jobs.job).toHaveBeenCalledTimes(1);
  });

  it('reads a bounded number of bytes per page from a large log, tail and older pages alike', async() => {
    // risk: data accuracy / availability — a page must not rescan a multi-megabyte log in the main process.
    fixture = await TranscriptFixture.create();
    const lines = Array.from({ length: 4000 }, (_value, index) => ({
      type: 'message', role: index === 0 ? 'user' : 'assistant',
      ts: new Date(BASE + index * 1000).toISOString(),
      content: `step-${ index } ${ 'y'.repeat(2000) }`,
    }));
    fixture.job.tasks[0].returnedAt = BASE + 5_000_000;
    await fixture.writeLines(lines);
    const size = (await fs.stat(fixture.logFile)).size;
    expect(size).toBeGreaterThan(8_000_000);
    const counting = new CountingFileSystem();
    const reader = new AgentTaskTranscriptReader({
      jobs: fixture.jobs, traceHistory: fixture.history as any, conversations: fixture.conversations, logsDir: () => fixture!.logsDirectory,
    }, new AgentTaskTranscriptLogReader(() => fixture!.logsDirectory, counting));

    const newest = await reader.page({ jobId: 'job-transcript-1', taskIndex: 0, limit: 50 });
    expect(counting.bytesRead).toBeLessThan(400_000);
    expect(newest.entries.at(-1)?.kind).toBe('result');
    expect(newest.entries.slice(0, -1).map(entry => entry.text?.split(' ')[0])).toEqual(
      Array.from({ length: 49 }, (_value, index) => `step-${ 3951 + index }`));

    counting.bytesRead = 0;
    const older = await reader.page({ jobId: 'job-transcript-1', taskIndex: 0, limit: 50, before: newest.olderCursor! });
    expect(counting.bytesRead).toBeLessThan(400_000);
    expect(older.entries.map(entry => entry.text?.split(' ')[0])).toEqual(
      Array.from({ length: 50 }, (_value, index) => `step-${ 3901 + index }`));
    expect(older.entries.map(entry => entry.id).filter(id => newest.entries.some(entry => entry.id === id))).toEqual([]);
  });

  it('caps bytes read by a page and returns a truncated notice with an older cursor', async() => {
    // risk: availability — entry counts alone must not let one transcript page scan an entire large log.
    fixture = await TranscriptFixture.create();
    const lines = Array.from({ length: 1000 }, (_value, index) => ({
      type: 'message', role: index === 0 ? 'user' : 'assistant',
      ts: new Date(BASE + index * 1000).toISOString(), content: 'x'.repeat(2000),
    }));
    await fixture.writeLines(lines);
    const counting = new CountingFileSystem();
    const reader = new AgentTaskTranscriptReader({
      jobs: fixture.jobs, traceHistory: fixture.history as any, conversations: fixture.conversations, logsDir: () => fixture!.logsDirectory,
    }, new AgentTaskTranscriptLogReader(() => fixture!.logsDirectory, counting));

    const page = await reader.page({ jobId: 'job-transcript-1', taskIndex: 0, limit: 1000 });
    expect(counting.bytesRead).toBeLessThan(1_200_000);
    expect(page.notices.some(notice => notice.kind === 'truncated')).toBe(true);
    expect(page.olderCursor).not.toBeNull();
  });

  it('omits an oversized JSONL line and returns a truncated notice while keeping older entries', async() => {
    // risk: availability — a single hostile line must not be buffered into one unbounded main-process allocation.
    fixture = await TranscriptFixture.create();
    await fixture.writeLines([
      { type: 'message', role: 'user', ts: new Date(BASE).toISOString(), content: 'Older entry remains readable' },
      { type: 'message', role: 'assistant', ts: new Date(BASE + 1000).toISOString(), content: 'x'.repeat(400_000) },
    ]);
    const counting = new CountingFileSystem();
    const reader = new AgentTaskTranscriptReader({
      jobs: fixture.jobs, traceHistory: fixture.history as any, conversations: fixture.conversations, logsDir: () => fixture!.logsDirectory,
    }, new AgentTaskTranscriptLogReader(() => fixture!.logsDirectory, counting));

    const page = await reader.page({ jobId: 'job-transcript-1', taskIndex: 0, limit: 50 });
    expect(page.entries.some(entry => entry.text === 'Older entry remains readable')).toBe(true);
    expect(page.notices.some(notice => notice.kind === 'truncated')).toBe(true);
    expect(counting.bytesRead).toBeLessThan(600_000);
  });

  it('falls back to the retained log by threadId when the job row is pruned or unreadable, without throwing', async() => {
    // risk: data accuracy — a card that still holds jobId must open the retained log, not an IPC error.
    fixture = await TranscriptFixture.create();
    await fixture.writeLines([
      { type: 'message', role: 'user', ts: new Date(BASE).toISOString(), content: 'Brief kept on disk' },
      { type: 'message', role: 'assistant', ts: new Date(BASE + 10).toISOString(), content: 'Work kept on disk' },
    ]);
    fixture.jobs.job.mockResolvedValue(undefined);
    const pruned = await fixture.reader.page({ jobId: 'job-transcript-1', taskIndex: 0, threadId: 'worker-thread' });
    expect(pruned.entries.map(entry => entry.text)).toEqual(['Brief kept on disk', 'Work kept on disk']);
    expect(pruned.notices).toContainEqual({ kind: 'partial-log', text: 'Job record expired: check-ins and result are not available.' });
    expect(fixture.history.get).not.toHaveBeenCalled();

    fixture.jobs.job.mockRejectedValue(new Error('database unavailable'));
    const failing = await fixture.reader.page({ jobId: 'job-transcript-1', taskIndex: 0, threadId: 'worker-thread' });
    expect(failing.entries.map(entry => entry.text)).toEqual(['Brief kept on disk', 'Work kept on disk']);
    expect(failing.notices.some(notice => notice.text.includes('could not be read'))).toBe(true);

    const noThread = await fixture.reader.page({ jobId: 'job-transcript-1', taskIndex: 0 });
    expect(noThread.entries).toEqual([]);
    expect(noThread.notices.some(notice => notice.kind === 'missing-log')).toBe(true);
  });

  it('keeps check-in and steer ids stable when rows share a timestamp and come back in a different order', async() => {
    // risk: no duplicates — ids must not depend on array position, or cursors skip/duplicate entries.
    fixture = await TranscriptFixture.create();
    await fixture.writeLines([]);
    const first = { step: 'A', summary: 'first', filesTouched: [], blockers: [], createdAt: BASE + 100 };
    const second = { step: 'B', summary: 'second', filesTouched: [], blockers: [], createdAt: BASE + 100 };
    const steerA = { id: 'msg-1', message: 'go left', createdAt: BASE + 200 };
    const steerB = { id: 'msg-2', message: 'go right', createdAt: BASE + 200 };
    fixture.history.get.mockResolvedValueOnce({ checkins: [first, second], messages: [steerA, steerB] });
    const before = await fixture.reader.page({ jobId: 'job-transcript-1', taskIndex: 0 });
    fixture.history.get.mockResolvedValueOnce({ checkins: [second, first], messages: [steerB, steerA] });
    const after = await fixture.reader.page({ jobId: 'job-transcript-1', taskIndex: 0 });
    const idsByText = (page: typeof before) => Object.fromEntries(page.entries.map(entry => [entry.text, entry.id]));
    expect(idsByText(after)).toEqual(idsByText(before));
    expect(after.entries.map(entry => entry.id)).toEqual(before.entries.map(entry => entry.id));
    expect(new Set(before.entries.map(entry => entry.id)).size).toBe(before.entries.length);

    fixture.history.get.mockResolvedValue({ checkins: [first, second], messages: [steerA, steerB] });
    const pageOne = await fixture.reader.page({ jobId: 'job-transcript-1', taskIndex: 0, limit: 2 });
    fixture.history.get.mockResolvedValue({ checkins: [second, first], messages: [steerB, steerA] });
    const pageTwo = await fixture.reader.page({ jobId: 'job-transcript-1', taskIndex: 0, limit: 2, before: pageOne.olderCursor! });
    const pageThree = pageTwo.olderCursor ? await fixture.reader.page({ jobId: 'job-transcript-1', taskIndex: 0, limit: 2, before: pageTwo.olderCursor }) : { entries: [] };
    const all = [...pageThree.entries, ...pageTwo.entries, ...pageOne.entries].map(entry => entry.id);
    expect(all).toEqual(before.entries.map(entry => entry.id));
  });

  it('only returns a ts that parses as a date, and treats success:false and is_error as failed steps', async() => {
    // risk: privacy / data accuracy — the ts field skips the scrubber, and failed CLI steps must not show as ok.
    fixture = await TranscriptFixture.create();
    await fixture.writeLines([
      { type: 'message', role: 'assistant', ts: 'password=Qz7wLm2RtY9pXv4K', content: 'hostile ts' },
      { type: 'tool_call', ts: new Date(BASE + 1).toISOString(), toolCallId: 'soft-fail', toolName: 'Bash', args: {}, result: { success: false, output: 'exit 1' } },
      { type: 'tool_call', ts: new Date(BASE + 2).toISOString(), toolCallId: 'claude-error', toolName: 'Bash', args: {}, result: { is_error: true, content: 'denied' } },
      { type: 'tool_call', ts: BASE + 3, toolCallId: 'fine', toolName: 'Bash', args: {}, result: { success: true } },
    ]);
    const page = await fixture.reader.page({ jobId: 'job-transcript-1', taskIndex: 0 });
    expect(JSON.stringify(page)).not.toContain('Qz7wLm2RtY9pXv4K');
    expect(page.entries.find(entry => entry.text === 'hostile ts')?.ts).toBe('');
    const tools = new Map(page.entries.filter(entry => entry.tool).map(entry => [entry.tool!.callId, entry]));
    expect(tools.get('soft-fail')?.tool?.status).toBe('error');
    expect(tools.get('claude-error')?.tool?.status).toBe('error');
    expect(tools.get('fine')).toMatchObject({ ts: new Date(BASE + 3).toISOString(), tool: { status: 'ok' } });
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
    await handlers.get('agents:task-transcript')!(event, { jobId: 'pruned', taskIndex: 0, threadId: 'old-thread' });
    await handlers.get('agents:task-transcript-payload')!(event, { threadId: 'old-thread', entryId: 'log:00000000000000000001' });

    expect([...handlers.keys()]).toEqual(['agents:task-transcript', 'agents:task-transcript-payload']);
    expect(reader.page).toHaveBeenCalledWith({ jobId: 'job', taskIndex: 3, before: 'cursor', limit: 12 });
    expect(reader.payload).toHaveBeenCalledWith({ jobId: 'job', taskIndex: 3, entryId: 'log:00000000000000000001' });
    expect(reader.page).toHaveBeenCalledWith({ threadId: 'old-thread', before: undefined, limit: 20 });
    expect(reader.page).toHaveBeenCalledWith({ jobId: 'pruned', taskIndex: 0, threadId: 'old-thread', before: undefined, limit: undefined });
    expect(reader.payload).toHaveBeenCalledWith({ threadId: 'old-thread', entryId: 'log:00000000000000000001' });
    await expect(handlers.get('agents:task-transcript')!({ ...event, senderFrame: { url: 'https://evil.example' } }, { jobId: 'job', taskIndex: 0 }) as Promise<unknown>).rejects.toThrow('Only the Desktop application');
  });
});
