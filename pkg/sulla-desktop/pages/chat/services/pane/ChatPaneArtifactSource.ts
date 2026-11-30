// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ChatArtifactChangedEvent, ChatArtifactRecord } from '@pkg/shared/chatArtifacts';
import type { Artifact } from '@pkg/pages/chat/models/Artifact';
import { asArtifactId } from '@pkg/pages/chat/types/chat';

import type { ChatPaneIpc } from './ChatPaneIpc';

export type ChatPaneArtifactView =
  | { status: 'ready'; artifact: Artifact; record: ChatArtifactRecord }
  | { status: 'notice'; message: string };

/** Loads one chat artifact through the existing chat-artifacts IPC and follows its updates. */
export class ChatPaneArtifactSource {
  constructor(private readonly ipc: ChatPaneIpc) {}

  async load(threadId: string, artifactId: string): Promise<ChatPaneArtifactView> {
    try {
      const record = await this.ipc.invoke('chat-artifacts:get', { threadId, idOrName: artifactId }) as ChatArtifactRecord | null;
      return this.view(record);
    } catch {
      return { status: 'notice', message: 'This artifact no longer exists or isn’t available to this chat.' };
    }
  }

  /** Calls `onChange` for updates to this exact artifact in this exact chat. */
  watch(threadId: string, artifactId: string, onChange: (view: ChatPaneArtifactView) => void): () => void {
    const handler = (_event: unknown, change: ChatArtifactChangedEvent): void => {
      if (change?.threadId !== threadId || change.artifact?.id !== artifactId) return;
      onChange(this.view(change.artifact));
    };
    this.ipc.on('chat-artifacts:changed', handler);
    return () => { this.ipc.removeListener('chat-artifacts:changed', handler) };
  }

  view(record: ChatArtifactRecord | null | undefined): ChatPaneArtifactView {
    if (!record || record.isDeleted) return { status: 'notice', message: 'This artifact no longer exists or isn’t available to this chat.' };
    return { status: 'ready', artifact: this.map(record), record };
  }

  /** Same projection the chat uses for persistent artifacts, so existing renderers apply unchanged. */
  map(record: ChatArtifactRecord): Artifact {
    let payload: Artifact['payload'];
    if (record.kind === 'markdown') payload = { markdown: record.content };
    else if (record.kind === 'html') payload = { html: record.content };
    else {
      payload = {
        path:     record.path || record.name,
        language: record.language || 'text',
        lines:    record.content.split('\n').map((line, index) => ({ n: index + 1, text: this.escapeHtml(line), op: 'context' as const })),
      };
    }
    return {
      id:                      asArtifactId(record.id),
      kind:                    record.kind,
      name:                    record.name,
      status:                  record.status,
      createdAt:               Date.parse(record.createdAt),
      updatedAt:               Date.parse(record.updatedAt),
      persistent:              true,
      threadId:                record.threadId,
      version:                 record.version,
      filesFileId:             record.filesFileId,
      filesVersionId:          record.filesVersionId,
      filesPath:               record.filesPath,
      filesRegistrationStatus: record.filesRegistrationStatus,
      filesRegistrationError:  record.filesRegistrationError,
      payload,
    };
  }

  private escapeHtml(value: string): string {
    return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#039;');
  }
}
