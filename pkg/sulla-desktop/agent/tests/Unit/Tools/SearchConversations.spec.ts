// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';

const stores = vi.hoisted(() => ({
  history: { getById: vi.fn(), getByThread: vi.fn(), search: vi.fn(), getRecent: vi.fn() },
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

// risk: privacy — messages from the primary desktop thread store must be scrubbed before transcript truncation.
it('scrubs messages loaded from ConversationThreadStore', async() => {
  const secret = `ghp_${ 'D'.repeat(36) }`;
  stores.history.getById.mockResolvedValue({ id: 'thread-store-conversation', title: 'Safe title', status: 'completed' });
  stores.thread.loadThreadState.mockResolvedValue({ thread: { messages: [
    { role: 'user', content: `Stored message ${ secret }` },
  ] } });
  stores.postgres.query.mockClear();

  const response = await new TestSearchConversationsWorker().run({ action: 'messages', id: 'thread-store-conversation' });

  expect(response.successBoolean).toBe(true);
  expect(response.responseString).not.toContain(secret);
  expect(response.responseString).toContain('[REDACTED TOKEN]');
  expect(stores.postgres.query).not.toHaveBeenCalled();
});

// risk: privacy — the relay mirror is a distinct plaintext source and must use the same scrubber.
it('scrubs messages loaded from the relay mirror', async() => {
  const secret = `ghp_${ 'E'.repeat(36) }`;
  stores.history.getById.mockResolvedValue({ id: 'relay-conversation', title: 'Safe title', status: 'completed' });
  stores.thread.loadThreadState.mockResolvedValue({ thread: { messages: [] } });
  stores.postgres.query.mockResolvedValue([{ role: 'user', content: `Relay message API_KEY=${ secret }` }]);

  const response = await new TestSearchConversationsWorker().run({ action: 'messages', id: 'relay-conversation' });

  expect(response.successBoolean).toBe(true);
  expect(response.responseString).not.toContain(secret);
  expect(response.responseString).toContain('API_KEY=[REDACTED]');
});

// risk: privacy — conversation titles are metadata returned alongside the sanitized transcript.
it('scrubs the conversation title in the transcript header', async() => {
  const secret = `ghp_${ 'F'.repeat(36) }`;
  stores.history.getById.mockResolvedValue({ id: 'title-conversation', title: `Title ${ secret }`, status: 'completed' });
  stores.thread.loadThreadState.mockResolvedValue({ thread: { messages: [{ role: 'user', content: 'A safe message' }] } });

  const response = await new TestSearchConversationsWorker().run({ action: 'messages', id: 'title-conversation' });

  expect(response.responseString).not.toContain(secret);
  expect(response.responseString).toContain('Title [REDACTED TOKEN]');
});

// risk: privacy — a preview cap must not expose a partial secret prefix that no longer matches the token rule.
it('scrubs a token before per-message truncation when it straddles the character boundary', async() => {
  const secret = `ghp_${ 'G'.repeat(36) }`;
  const content = `${ 'x'.repeat(583) } ${ secret }`;
  stores.history.getById.mockResolvedValue({ id: 'boundary-conversation', title: 'Safe title', status: 'completed' });
  stores.thread.loadThreadState.mockResolvedValue({ thread: { messages: [{ role: 'user', content }] } });

  const response = await new TestSearchConversationsWorker().run({ action: 'messages', id: 'boundary-conversation' });

  expect(response.responseString).not.toContain(secret);
  expect(response.responseString).not.toContain('ghp_G');
  expect(response.responseString).toContain('[REDACTED TOKEN]');
});

// risk: privacy — search/recent/get results contain titles, urls, summaries, ids and file metadata too.
it('scrubs metadata from search, recent and get action responses', async() => {
  const secret = `ghp_${ 'H'.repeat(36) }`;
  const record = {
    id: `id-${ secret }`, thread_id: `thread-${ secret }`, type: 'chat', title: `Title ${ secret }`,
    status: `DB_PASSWORD=${ secret }`, url: `https://example.test/?api_key=${ secret }`,
    summary: `API_KEY=${ secret }`, log_file: `/tmp/${ secret }`,
    created_at: new Date('2026-01-01T00:00:00Z'), last_active_at: new Date('2026-01-02T00:00:00Z'), message_count: 2,
  };
  stores.history.search.mockResolvedValue([record]);
  stores.history.getRecent.mockResolvedValue([record]);
  stores.history.getById.mockResolvedValue(record);

  const search = await new TestSearchConversationsWorker().run({ action: 'search', query: 'chat' });
  const recent = await new TestSearchConversationsWorker().run({ action: 'recent' });
  const get = await new TestSearchConversationsWorker().run({ action: 'get', id: 'lookup-id' });

  expect(JSON.stringify([search, recent, get])).not.toContain(secret);
  expect(search.responseString).toContain('[REDACTED TOKEN]');
  expect(get.responseString).toContain('Log File: /tmp/[REDACTED TOKEN]');
});
