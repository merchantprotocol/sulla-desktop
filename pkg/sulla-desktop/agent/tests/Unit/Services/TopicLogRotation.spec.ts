// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { readConversationLog } from '../../../../main/agentConversationLog';
import { TopicLog } from '../../../services/SullaLogger';
import { DIAGNOSTIC_LOG_SEGMENTS_DIRECTORY } from '../../../../utils/DiagnosticLogFileWriter';

describe('TopicLog diagnostic rotation', () => {
  const directories: string[] = [];
  let now = 1_000;

  afterEach(() => {
    now = 1_000;
    for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
  });

  it('rotates the agent diagnostic stream hourly while keeping the transcript reader path intact', async() => {
    // risk: agent diagnostics grow forever or rotation breaks durable chat/history readers
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sulla-topic-log-'));
    directories.push(directory);
    const transcript = path.join(directory, 'conv_thread-1.jsonl');
    fs.writeFileSync(transcript, `${ JSON.stringify({ ts: '2026-12-04T00:00:00.000Z', type: 'message', role: 'user', content: 'kept chat text' }) }\n`);
    const logger = new TopicLog('chat', directory, { maxBytes: 256, rotationIntervalMs: 60_000, now: () => now });

    logger.log('diagnostic before boundary');
    const activePath = path.join(directory, 'chat.log');
    const initialEntries = await readConversationLog(transcript, directory);
    now += 60_000;
    logger.log('diagnostic after boundary');
    const currentEntries = await readConversationLog(transcript, directory);

    const segmentRoot = path.join(directory, DIAGNOSTIC_LOG_SEGMENTS_DIRECTORY);
    const [segmentDirectory] = fs.readdirSync(path.join(segmentRoot, 'chat'));
    expect(segmentDirectory).toBeDefined();
    const closed = path.join(segmentRoot, 'chat', segmentDirectory!, 'chat.log');
    expect(fs.readFileSync(activePath, 'utf8')).toContain('diagnostic after boundary');
    expect(fs.existsSync(closed)).toBe(true);
    expect(fs.readFileSync(closed, 'utf8')).toContain('diagnostic before boundary');
    expect(initialEntries.entries).toHaveLength(1);
    expect(currentEntries.entries).toHaveLength(1);
    expect(currentEntries.entries[0].text).toBe('kept chat text');
  });

  it('rejects topic names that could escape the diagnostic directory', () => {
    // risk: a topic name turns a diagnostic writer into an arbitrary file writer
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sulla-topic-log-'));
    directories.push(directory);

    expect(() => new TopicLog('../protected', directory)).toThrow('Invalid diagnostic log topic');
    expect(fs.readdirSync(directory)).toEqual([]);
  });
});
