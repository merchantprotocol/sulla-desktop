// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';

const stores = vi.hoisted(() => ({
  history: { getById: vi.fn(), getByThread: vi.fn() },
  thread: { loadThreadState: vi.fn() },
  postgres: { query: vi.fn() },
}));

vi.mock('@pkg/agent/database/models/ConversationHistoryModel', () => ({ ConversationHistoryModel: stores.history }));
vi.mock('@pkg/agent/database/models/ConversationThreadStore', () => ({ ConversationThreadStore: stores.thread }));
vi.mock('@pkg/agent/database/PostgresClient', () => ({ postgresClient: stores.postgres }));

import { SearchConversationsWorker } from '../../../tools/browser/search_conversations';

class TestSearchConversationsWorker extends SearchConversationsWorker {
  run(input: Record<string, unknown>) { return this._validatedCall(input); }
}

// risk: data accuracy and privacy — transcript steps preserve logged redactions, inputs and outputs in execution order.
it('renders Claude and Codex tool steps with bounded results while preserving redaction and ordering', async() => {
  const directory = await mkdtemp(path.join(tmpdir(), 'sulla-search-conversations-'));
  try {
    const logFile = path.join(directory, 'conversation.jsonl');
    const longResult = 'R'.repeat(450);
    await writeFile(logFile, [
      JSON.stringify({ type: 'message', role: 'assistant', content: 'Starting checks.' }),
      JSON.stringify({
        type: 'tool_call', toolName: 'Bash',
        args: { command: 'git status --short', token: '[REDACTED]' },
        result: { result: 'working tree clean' },
      }),
      JSON.stringify({
        type: 'tool_call', toolName: 'Read',
        args: { file_path: 'src/agent.ts' },
        result: { result: 'Found three lines.' },
      }),
      JSON.stringify({ type: 'message', role: 'assistant', content: 'Now running the Codex check.' }),
      JSON.stringify({
        type: 'tool_call', toolName: 'command_execution',
        args: { command: 'pnpm test --filter agent' },
        result: { result: longResult },
      }),
      JSON.stringify({ type: 'graph_completed', status: 'completed' }),
    ].join('\n') + '\n');

    stores.history.getById.mockResolvedValue({
      id: 'conversation-1', title: 'Agent transcript', thread_id: 'thread-1', log_file: logFile,
      status: 'completed', message_count: 4,
    });
    stores.thread.loadThreadState.mockResolvedValue(null);
    stores.postgres.query.mockRejectedValue(new Error('relay mirror unavailable'));

    const response = await new TestSearchConversationsWorker().run({ action: 'messages', id: 'conversation-1' });
    const transcript = response.responseString;

    expect(response.successBoolean).toBe(true);
    expect(transcript).toContain('git status --short');
    expect(transcript).toContain('working tree clean');
    expect(transcript).toContain('[REDACTED]');
    expect(transcript).toContain('Tool: Read · input: {"file_path":"src/agent.ts"} · result: Found three lines.');
    expect(transcript).toContain('Command: pnpm test --filter agent');
    expect(transcript).toContain(`result: ${ 'R'.repeat(250) }… [truncated]`);
    expect(transcript).not.toContain('R'.repeat(251));
    expect(transcript).not.toContain('[tool_call:');
    expect(transcript.indexOf('Starting checks.')).toBeLessThan(transcript.indexOf('git status --short'));
    expect(transcript.indexOf('git status --short')).toBeLessThan(transcript.indexOf('Tool: Read'));
    expect(transcript.indexOf('Tool: Read')).toBeLessThan(transcript.indexOf('Now running the Codex check.'));
    expect(transcript.indexOf('Now running the Codex check.')).toBeLessThan(transcript.indexOf('pnpm test --filter agent'));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

// risk: privacy — another agent reading this transcript must not receive credentials that the log kept in plain text.
it('redacts env-style tokens and credential fields in messages, commands, inputs and results', async() => {
  const directory = await mkdtemp(path.join(tmpdir(), 'sulla-search-conversations-'));
  const secret = 'Qz7wLm2RtY9pXv4KfN3s';
  try {
    const logFile = path.join(directory, 'conversation.jsonl');
    await writeFile(logFile, [
      JSON.stringify({ type: 'message', role: 'user', content: `Use DB_PASSWORD=${ secret } for the migration.` }),
      JSON.stringify({
        type: 'tool_call', toolName: 'Bash',
        args: { command: `export GITHUB_TOKEN=${ secret } && gh pr list`, env: { STRIPE_SECRET: secret } },
        result: { result: `{"access_token":"${ secret }","ok":true}` },
      }),
      JSON.stringify({ type: 'tool_call', toolName: 'http', args: { url: 'https://api.example.test', clientSecret: secret }, result: { error: `401 for client_secret=${ secret }` } }),
      JSON.stringify({ type: 'graph_completed', status: 'completed' }),
    ].join('\n') + '\n');

    stores.history.getById.mockResolvedValue({ id: 'conversation-2', title: 'Secrets', thread_id: 'thread-2', log_file: logFile, status: 'completed' });
    stores.thread.loadThreadState.mockResolvedValue(null);
    stores.postgres.query.mockRejectedValue(new Error('relay mirror unavailable'));

    const response = await new TestSearchConversationsWorker().run({ action: 'messages', id: 'conversation-2' });
    const transcript = response.responseString;

    expect(response.successBoolean).toBe(true);
    expect(transcript).not.toContain(secret);
    expect(transcript).toContain('DB_PASSWORD=[REDACTED]');
    expect(transcript).toContain('export GITHUB_TOKEN=[REDACTED] && gh pr list');
    expect(transcript).toContain('"STRIPE_SECRET":"[REDACTED]"');
    expect(transcript).toContain('"clientSecret":"[REDACTED]"');
    expect(transcript).toContain('client_secret=[REDACTED]');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
