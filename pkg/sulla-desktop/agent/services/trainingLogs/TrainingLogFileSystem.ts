// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { constants } from 'node:fs';
import { access, appendFile, mkdir, stat } from 'node:fs/promises';

/**
 * The only file operations the training-log export performs, all asynchronous.
 * Nothing here deletes, truncates or rotates a file.
 */
export interface TrainingLogFileSystem {
  /** Append text to a file inside an existing folder. Rejects when the folder is missing or not writable. */
  append(filePath: string, text: string): Promise<void>;
  /** Resolve when directory exists and is writable; reject with the reason otherwise. */
  checkWritableDirectory(directory: string): Promise<void>;
  /** Create directory and its parents. Used only for the built-in default folder. */
  createDirectory(directory: string): Promise<void>;
}

export class NodeTrainingLogFileSystem implements TrainingLogFileSystem {
  async append(filePath: string, text: string): Promise<void> {
    // appendFile creates the file but never its folder, so a missing or
    // unplugged folder fails here instead of being recreated elsewhere.
    await appendFile(filePath, text, { encoding: 'utf-8', flag: 'a' });
  }

  async checkWritableDirectory(directory: string): Promise<void> {
    const info = await stat(directory);

    if (!info.isDirectory()) throw new Error(`${ directory } is not a folder`);
    await access(directory, constants.W_OK);
  }

  async createDirectory(directory: string): Promise<void> {
    await mkdir(directory, { recursive: true });
  }
}
