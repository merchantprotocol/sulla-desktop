// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DIAGNOSTIC_LOG_SEGMENTS_DIRECTORY, DiagnosticLogFileWriter } from '@pkg/utils/DiagnosticLogFileWriter';
import { FileConversationEventAppender } from '@pkg/agent/services/ConversationEventAppender';

describe('FileConversationEventAppender', () => {
  let logsDir: string;

  beforeEach(() => {
    logsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sulla-conversation-log-writer-'));
  });

  afterEach(() => { fs.rmSync(logsDir, { recursive: true, force: true }); });

  // risk: data retention — terminal close segments only the diagnostic `.log`; the protected event transcript remains append-only JSONL.
  it('segments the closed per-conversation diagnostic log without touching its transcript', () => {
    const diagnosticPath = path.join(logsDir, 'conv_thread-1.log');
    const transcriptPath = path.join(logsDir, 'conv_thread-1.jsonl');
    const appender = new FileConversationEventAppender(logsDir, filePath => new DiagnosticLogFileWriter(filePath, {
      now: () => Date.parse('2026-12-04T00:00:00.000Z'),
      segmentId: () => 'segment-fixed-001',
    }));

    appender.append(diagnosticPath, 'synthetic diagnostic\n');
    appender.append(transcriptPath, '{"synthetic":"transcript"}\n');
    appender.closeDiagnosticLog(diagnosticPath);

    const segmentPath = path.join(logsDir, DIAGNOSTIC_LOG_SEGMENTS_DIRECTORY, 'conv_thread-1', '2026-12-04T00-00-00-000Z-segment-fixed-001', 'conv_thread-1.log');
    expect(fs.readFileSync(segmentPath, 'utf8')).toBe('synthetic diagnostic\n');
    expect(fs.existsSync(diagnosticPath)).toBe(false);
    expect(fs.readFileSync(transcriptPath, 'utf8')).toBe('{"synthetic":"transcript"}\n');
  });
});
