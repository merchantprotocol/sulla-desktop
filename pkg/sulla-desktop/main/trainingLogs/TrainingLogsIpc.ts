// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BrowserWindow, dialog } from 'electron';

import { TrainingLogsFolderStatus, type TrainingLogsFolderReport } from '@pkg/agent/services/TrainingLogsFolderStatus';
import { trainingLogsPreference, type TrainingLogsPreference } from '@pkg/agent/services/TrainingLogsPreference';
import type { MainProcessIpcContext, MainProcessIpcStep } from '@pkg/main/startup/MainProcessIpcContext';

/** The native folder picker, injectable for tests. */
export interface TrainingLogsFolderPicker {
  pick(sender: Electron.WebContents | undefined): Promise<string | undefined>;
}

export class ElectronTrainingLogsFolderPicker implements TrainingLogsFolderPicker {
  async pick(sender: Electron.WebContents | undefined): Promise<string | undefined> {
    const owner = sender ? BrowserWindow.fromWebContents(sender) ?? undefined : undefined;
    const options: Electron.OpenDialogOptions = {
      title:      'Choose a folder for training logs',
      properties: ['openDirectory', 'createDirectory'],
    };
    const picked = owner ? await dialog.showOpenDialog(owner, options) : await dialog.showOpenDialog(options);

    return picked.canceled ? undefined : picked.filePaths[0];
  }
}

/**
 * Preferences endpoints for the Training logs folder row. The choice itself is
 * saved through the normal settings path (application.trainingLogs.directory),
 * so it persists and reaches TrainingLogsPreference live like every setting.
 */
export class TrainingLogsIpc implements MainProcessIpcStep {
  readonly name = 'training-logs';

  constructor(
    private readonly preference: TrainingLogsPreference = trainingLogsPreference,
    private readonly folderStatus: TrainingLogsFolderStatus = new TrainingLogsFolderStatus(),
    private readonly picker: TrainingLogsFolderPicker = new ElectronTrainingLogsFolderPicker(),
  ) {}

  async register(context: MainProcessIpcContext): Promise<void> {
    context.ipc.handle('training-logs:choose-folder', (event?: { sender?: Electron.WebContents }) => this.picker.pick(event?.sender));
    context.ipc.handle('training-logs:folder-status', (_event: unknown, rawDirectory?: string) => this.folderReport(rawDirectory));
  }

  /** Checks the folder the screen shows (or the saved one when none is passed). */
  folderReport(rawDirectory?: string): Promise<TrainingLogsFolderReport> {
    const directory = rawDirectory === undefined ? this.preference.directory() : this.preference.resolveDirectory(rawDirectory);

    return this.folderStatus.check(directory, this.preference.isDefaultDirectory(directory));
  }
}
