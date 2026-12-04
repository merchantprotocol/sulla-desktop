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
import { DIAGNOSTIC_LOG_ROTATION_INTERVAL_MS, DIAGNOSTIC_LOG_SEGMENTS_DIRECTORY } from '../../../../utils/DiagnosticLogFileWriter';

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
    // Fit the session banner and both entries so only the injected clock triggers rotation.
    const logger = new TopicLog('chat', directory, { maxBytes: 512, now: () => now });
    const segmentRoot = path.join(directory, DIAGNOSTIC_LOG_SEGMENTS_DIRECTORY);

    logger.log('diagnostic before boundary');
    const activePath = path.join(directory, 'chat.log');
    const initialEntries = await readConversationLog(transcript, directory);
    now += DIAGNOSTIC_LOG_ROTATION_INTERVAL_MS - 1;
    logger.log('diagnostic just before boundary');
    expect(fs.existsSync(segmentRoot)).toBe(false);
    expect(fs.readFileSync(activePath, 'utf8')).toContain('diagnostic before boundary');
    now += 1;
    logger.log('diagnostic after boundary');
    const currentEntries = await readConversationLog(transcript, directory);

    const [segmentDirectory] = fs.readdirSync(path.join(segmentRoot, 'chat'));
    expect(segmentDirectory).toBeDefined();
    const closed = path.join(segmentRoot, 'chat', segmentDirectory!, 'chat.log');
    expect(fs.readFileSync(activePath, 'utf8')).toContain('diagnostic after boundary');
    expect(fs.existsSync(closed)).toBe(true);
    const history = fs.readFileSync(closed, 'utf8');
    expect(history).toContain('diagnostic before boundary');
    expect(history).toContain('diagnostic just before boundary');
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
