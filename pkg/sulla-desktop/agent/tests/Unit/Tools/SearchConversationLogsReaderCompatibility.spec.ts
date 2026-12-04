// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ConversationHistoryModel } from '@pkg/agent/database/models/ConversationHistoryModel';
import { SearchConversationLogsWorker } from '@pkg/agent/tools/meta/search_conversation_logs';
import { TopicLog } from '@pkg/agent/services/SullaLogger';
import { DIAGNOSTIC_LOG_SEGMENTS_DIRECTORY } from '@pkg/utils/DiagnosticLogFileWriter';

describe('conversation log reader compatibility with diagnostic rotation', () => {
  const directories: string[] = [];
  const priorHome = process.env.SULLA_HOME_DIR;

  afterEach(() => {
    if (priorHome === undefined) delete process.env.SULLA_HOME_DIR;
    else process.env.SULLA_HOME_DIR = priorHome;
    vi.restoreAllMocks();
    for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
  });

  it('keeps thread-scoped diagnostics readable and transcript/index records untouched', async() => {
    // risk: global diagnostic rotation hides per-conversation reader files or mutates protected history/index records
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sulla-conversation-log-reader-'));
    directories.push(home);
    process.env.SULLA_HOME_DIR = home;
    const logsDir = path.join(home, 'logs');
    fs.mkdirSync(logsDir);

    const threadId = 'thread-reader-42';
    const conversationDiagnostic = `agent_${ threadId }.log`;
    const transcript = `conv_${ threadId }.jsonl`;
    const conversationDiagnosticText = '[2026-12-04T00:00:00.000Z] [GRAPH_STARTED] agent=Sulla\n';
    const transcriptText = `${ JSON.stringify({ ts: '2026-12-04T00:00:00.000Z', type: 'message', role: 'user', content: 'durable transcript fixture' }) }\n`;
    const indexText = 'protected conversation index fixture\n';
    const indexJsonlText = `${ JSON.stringify({ id: threadId, status: 'active' }) }\n`;
    fs.writeFileSync(path.join(logsDir, conversationDiagnostic), conversationDiagnosticText);
    fs.writeFileSync(path.join(logsDir, transcript), transcriptText);
    fs.writeFileSync(path.join(logsDir, 'index.log'), indexText);
    fs.writeFileSync(path.join(logsDir, 'index.jsonl'), indexJsonlText);

    let now = 1_000;
    const globalDiagnostic = new TopicLog('chat', logsDir, { now: () => now, rotationIntervalMs: 100 });
    globalDiagnostic.log('global diagnostics before boundary');
    now += 100;
    globalDiagnostic.log('global diagnostics after boundary');

    vi.spyOn(ConversationHistoryModel, 'getFileAssociations').mockResolvedValue({ log_file: path.join(logsDir, conversationDiagnostic) });
    const response = await (new SearchConversationLogsWorker() as any)._validatedCall({ thread_id: threadId });

    expect(response.successBoolean).toBe(true);
    expect(response.responseString).toContain(`── ${ conversationDiagnostic } ──`);
    expect(response.responseString).toContain(`── ${ transcript } ──`);
    expect(response.responseString).toContain('durable transcript fixture');
    expect(response.responseString).not.toContain('index.log');
    expect(response.responseString).not.toContain('index.jsonl');
    expect(fs.readFileSync(path.join(logsDir, conversationDiagnostic), 'utf8')).toBe(conversationDiagnosticText);
    expect(fs.readFileSync(path.join(logsDir, transcript), 'utf8')).toBe(transcriptText);
    expect(fs.readFileSync(path.join(logsDir, 'index.log'), 'utf8')).toBe(indexText);
    expect(fs.readFileSync(path.join(logsDir, 'index.jsonl'), 'utf8')).toBe(indexJsonlText);

    const segmentDirectory = path.join(logsDir, DIAGNOSTIC_LOG_SEGMENTS_DIRECTORY, 'chat');
    expect(fs.readdirSync(segmentDirectory)).toHaveLength(1);
    expect(fs.readFileSync(path.join(logsDir, 'chat.log'), 'utf8')).toContain('global diagnostics after boundary');
  });
});
