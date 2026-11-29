// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ChatFileOpenReference } from '@pkg/pages/chat/components/files/ChatFileOpenAction';

import { ChatPaneAddress } from './ChatPaneAddress';
import type { ChatPaneFilesRecord, ChatPaneIpc } from './ChatPaneIpc';

export interface ChatPaneTabPorts {
  openFile(reference: ChatFileOpenReference): Promise<unknown> | unknown;
  openUrl(url: string): Promise<unknown> | unknown;
}

/**
 * "Open in tab" for the pane. Files are resolved by id at click time so the
 * tab gets the current version, never the version the pane happened to load.
 */
export class ChatPaneTabOpener {
  constructor(
    private readonly ipc: ChatPaneIpc,
    private readonly ports: ChatPaneTabPorts,
    private readonly address: ChatPaneAddress = new ChatPaneAddress(),
  ) {}

  async openFile(fileId: string): Promise<boolean> {
    let record: ChatPaneFilesRecord | null = null;
    try { record = await this.ipc.invoke('sulla-files:metadata', { fileId }) as ChatPaneFilesRecord } catch { record = null }
    if (!record || record.deleted_at || !record.collection_id || !record.path) return false;
    await this.ports.openFile({
      fileId,
      path:         record.path,
      collectionId: record.collection_id,
      ...(record.current_version_id ? { versionId: record.current_version_id } : {}),
    });
    return true;
  }

  async openUrl(url: string): Promise<boolean> {
    const normalized = this.address.normalize(url);
    if (!normalized) return false;
    await this.ports.openUrl(normalized);
    return true;
  }
}
