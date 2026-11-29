// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import { reactive } from 'vue';

interface DownloadIpc {
  invoke(channel: 'files-ui:download-file', input: { fileId: string; name: string; versionId?: string }): Promise<boolean>;
}

export interface ResolvedFileDownloadTarget { fileId: string; name: string; versionId?: string; }

/** One save dialog per action, including while a cited path is being resolved. */
export class FileDownloadAction {
  readonly state = reactive({ busy: false, error: '' });

  constructor(private readonly invoke: (name: string, versionId?: string) => Promise<boolean>) {}

  static forIpc(ipc: DownloadIpc, fileId: () => string | Promise<string>): FileDownloadAction {
    return new FileDownloadAction(async(name, versionId) => ipc.invoke('files-ui:download-file', {
      fileId: await fileId(), name, versionId,
    }));
  }

  /** Resolve authorization and display metadata together, while the action's single-flight lock is held. */
  static forResolvedIpc(ipc: DownloadIpc, target: () => Promise<ResolvedFileDownloadTarget>): FileDownloadAction {
    return new FileDownloadAction(async() => ipc.invoke('files-ui:download-file', await target()));
  }

  async download(name: string, versionId?: string): Promise<void> {
    if (this.state.busy) return;
    this.state.busy = true;
    this.state.error = '';
    try {
      await this.invoke(name, versionId); // false means the user cancelled the native dialog.
    } catch (cause) {
      // Keep actionable causes (e.g. an ambiguous citation) and fall back to generic text otherwise.
      this.state.error = cause instanceof Error && cause.message.trim()
        ? cause.message
        : `Couldn't download ${ name }. Check your connection or that the file still exists.`;
    } finally {
      this.state.busy = false;
    }
  }
}
