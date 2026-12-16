// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createHash } from 'node:crypto';

/** Content hash ids for prompt snapshots. Same prompt content always gets the same id. */
export class PromptSnapshotHasher {
  static readonly idPrefix = 'ps_';
  private static readonly hexLength = 24;

  /** Hash of the ordered parts. Each part is length-prefixed so different splits never collide. */
  digest(parts: readonly string[]): string {
    const hash = createHash('sha256');
    for (const part of parts) {
      hash.update(`${ part.length }:`);
      hash.update(part);
    }
    return hash.digest('hex').slice(0, PromptSnapshotHasher.hexLength);
  }

  snapshotId(systemJson: string | undefined, toolsJson: string | undefined, messageJson: readonly string[]): string {
    return PromptSnapshotHasher.idPrefix + this.digest([
      systemJson === undefined ? '~' : `s${ systemJson }`,
      toolsJson === undefined ? '~' : `t${ toolsJson }`,
      ...messageJson,
    ]);
  }
}
