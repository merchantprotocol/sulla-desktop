// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs';
import path from 'node:path';

import paths from '@pkg/utils/paths';

import type { SullaFilesRootRegistry } from './sullaFilesRootRegistry';
import type { SullaFilesWatcher } from './sullaFilesWatcher';

/** Ensures Capture Studio's source directory is one stable, non-removable Files root. */
export class BuiltInRecordingsRootRegistrar {
  private readonly recordingsPath: string;

  constructor(
    private readonly registry: Pick<SullaFilesRootRegistry, 'persistBuiltInRecordingsRoot'>,
    private readonly watcher: Pick<SullaFilesWatcher, 'isReadyForSync' | 'enrollRoot'>,
    recordingsPath = path.join(paths.sullaHome, 'captures'),
    private readonly createDirectory: (directory: string) => Promise<unknown> = directory => fs.promises.mkdir(directory, { recursive: true, mode: 0o700 }),
  ) {
    this.recordingsPath = recordingsPath;
  }

  async register(): Promise<void> {
    await this.createDirectory(this.recordingsPath);
    const root = await this.registry.persistBuiltInRecordingsRoot(this.recordingsPath);
    // Before Files unlock, the watcher will enroll all stored roots as part of
    // unlockService(). When already unlocked, enroll this root immediately.
    if (this.watcher.isReadyForSync()) await this.watcher.enrollRoot(root);
  }
}
