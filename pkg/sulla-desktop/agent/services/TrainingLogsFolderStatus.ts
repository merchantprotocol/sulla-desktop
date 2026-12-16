// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs';
import path from 'node:path';

export type TrainingLogsFolderState = 'ok' | 'missing' | 'not_writable';

export interface TrainingLogsFolderReport {
  directory: string;
  isDefault: boolean;
  status:    TrainingLogsFolderState;
}

/** The two filesystem questions the check asks, injectable for tests. */
export interface TrainingLogsFolderProbe {
  isDirectory(target: string): Promise<boolean | undefined>;
  isWritable(target: string): Promise<boolean>;
}

/** Real filesystem probe. Read-only: it never creates anything. */
export class NodeTrainingLogsFolderProbe implements TrainingLogsFolderProbe {
  /** True for a folder, false for something else at that path, undefined when nothing is there. */
  async isDirectory(target: string): Promise<boolean | undefined> {
    try {
      return (await fs.promises.stat(target)).isDirectory();
    } catch {
      return undefined;
    }
  }

  async isWritable(target: string): Promise<boolean> {
    try {
      await fs.promises.access(target, fs.constants.W_OK | fs.constants.X_OK);

      return true;
    } catch {
      return false;
    }
  }
}

/**
 * Whether training logs can be saved to a folder: ok, missing or
 * not_writable. Never creates or changes the folder.
 *
 * A chosen folder must already exist. The default ~/sulla/logs is created by
 * Sulla when the first training log is written, so a missing default is ok as
 * long as the nearest existing parent folder can be written.
 */
export class TrainingLogsFolderStatus {
  constructor(private readonly probe: TrainingLogsFolderProbe = new NodeTrainingLogsFolderProbe()) {}

  async check(directory: string, isDefault: boolean): Promise<TrainingLogsFolderReport> {
    return { directory, isDefault, status: await this.status(directory, isDefault) };
  }

  private async status(directory: string, isDefault: boolean): Promise<TrainingLogsFolderState> {
    const kind = await this.probe.isDirectory(directory);

    if (kind === true) {
      return await this.probe.isWritable(directory) ? 'ok' : 'not_writable';
    }
    if (kind === false) {
      // A file sits where the folder should be.
      return 'not_writable';
    }
    if (!isDefault) {
      return 'missing';
    }

    return await this.nearestParentWritable(directory) ? 'ok' : 'not_writable';
  }

  private async nearestParentWritable(directory: string): Promise<boolean> {
    let cursor = path.dirname(directory);

    for (;;) {
      const kind = await this.probe.isDirectory(cursor);

      if (kind === true) {
        return this.probe.isWritable(cursor);
      }
      if (kind === false) {
        return false;
      }
      const parent = path.dirname(cursor);

      if (parent === cursor) {
        return false;
      }
      cursor = parent;
    }
  }
}
