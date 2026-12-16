// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { Writable } from 'node:stream';

export interface DiagnosticLogWriterPort {
  append(contents: string | Buffer): void;
  sync(): void;
  reopen(): void;
}

/** Writable facade shared by console loggers and child-process output pipes. */
export class DiagnosticLogWriteStream extends Writable {
  constructor(private readonly writer: DiagnosticLogWriterPort) {
    super({ decodeStrings: true });
  }

  _write(chunk: Buffer | string, encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    try {
      this.writer.append(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
    } catch {
      // Diagnostics must not interrupt the operation being logged.
    }
    callback();
  }

  sync(): void {
    this.writer.sync();
  }

  /** Re-open the underlying file on the next write (after rotation or factory reset). */
  reopen(): void {
    this.writer.reopen();
  }
}
