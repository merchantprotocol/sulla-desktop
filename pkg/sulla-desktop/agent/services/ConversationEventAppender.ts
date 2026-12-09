// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { appendFileSync } from 'node:fs';
import path from 'node:path';
import { DiagnosticLogFileWriter } from '@pkg/utils/DiagnosticLogFileWriter';
import { resolveSullaLogsDir } from '../utils/sullaPaths';

export interface ConversationEventAppender {
  append(filePath: string, contents: string): void;
  closeDiagnosticLog?(filePath: string): void;
}

export class FileConversationEventAppender implements ConversationEventAppender {
  private readonly diagnosticWriters = new Map<string, DiagnosticLogFileWriter>();

  constructor(
    private readonly logsDir: string = resolveSullaLogsDir(),
    private readonly writerFactory: (filePath: string) => DiagnosticLogFileWriter = filePath => new DiagnosticLogFileWriter(filePath),
  ) {}

  append(filePath: string, contents: string): void {
    const resolved = path.resolve(filePath);
    if (this.isConversationDiagnosticPath(resolved)) {
      let writer = this.diagnosticWriters.get(resolved);
      if (!writer) {
        writer = this.writerFactory(resolved);
        this.diagnosticWriters.set(resolved, writer);
      }
      writer.append(contents);
      return;
    }
    // Transcript JSONL and history/index files keep their existing append path; only the
    // per-conversation diagnostic .log is segmented and retention eligible.
    appendFileSync(filePath, contents, 'utf-8');
  }

  closeDiagnosticLog(filePath: string): void {
    const resolved = path.resolve(filePath);
    const writer = this.diagnosticWriters.get(resolved);
    if (!writer) return;
    try {
      writer.closeSegment();
      this.diagnosticWriters.delete(resolved);
    } catch {
      // A close-time rotation failure leaves the active path in place and must not block a conversation result.
    }
  }

  private isConversationDiagnosticPath(filePath: string): boolean {
    if (path.dirname(filePath) !== path.resolve(this.logsDir)) return false;
    const basename = path.basename(filePath);
    return /^conv_[A-Za-z0-9._-]{1,200}\.log$/.test(basename)
      || /^[A-Za-z0-9._-]{1,100}_[A-Za-z0-9._-]{1,200}(?:-[a-f0-9]{16})?\.log$/.test(basename);
  }
}
