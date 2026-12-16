// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import path from 'node:path';

/**
 * Names training-log files with the same safe-id rule SullaLogger has always
 * used for conv_<id>.jsonl, so existing tooling recognizes the files.
 */
export class TrainingLogFileName {
  private static readonly unsafeCharacters = /[^a-zA-Z0-9._-]/g;
  private static readonly maxIdLength = 200;

  safeId(conversationId: string): string {
    return conversationId.replace(TrainingLogFileName.unsafeCharacters, '_').slice(0, TrainingLogFileName.maxIdLength);
  }

  fileName(conversationId: string): string {
    return `conv_${ this.safeId(conversationId) }.jsonl`;
  }

  /** Absolute file path inside directory, or null when directory is not an absolute path. */
  filePath(directory: string, conversationId: string): string | null {
    const trimmed = directory.trim();
    if (!trimmed || !path.isAbsolute(trimmed)) return null;
    return path.join(trimmed, this.fileName(conversationId));
  }
}
