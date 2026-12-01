// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { InlinePdfDocumentLoader } from '@pkg/pages/chat/components/files/inlinePdfPreviewController';

import type { ChatPaneFilesRecord, ChatPaneIpc } from './ChatPaneIpc';

export interface ChatPaneFileDocument {
  fileId:        string;
  name:          string;
  path:          string;
  mime:          string;
  size:          number;
  versionId:     string;
  collectionId?: string;
  updatedAt?:    string;
}

export type ChatPaneFileBody =
  | { kind: 'html'; source: string; assetBaseUrl?: string }
  | { kind: 'image'; bytes: Uint8Array; mimeType: string }
  | { kind: 'pdf'; bytes: Uint8Array; loader?: InlinePdfDocumentLoader }
  | { kind: 'media'; mediaType: 'audio' | 'video'; source: string }
  | { kind: 'text'; textKind: 'markdown' | 'code' | 'csv'; content: string; truncated: boolean };

export type ChatPaneFileNoticeReason = 'deleted' | 'forbidden' | 'offline' | 'unsupported' | 'too-large' | 'empty' | 'error';

export type ChatPaneFileView =
  | { status: 'ready'; document: ChatPaneFileDocument; body: ChatPaneFileBody }
  | { status: 'notice'; reason: ChatPaneFileNoticeReason; message: string; document?: ChatPaneFileDocument; canOpenInTab: boolean }
  | { status: 'cancelled' };

/** A loaded view plus the cleanup for any short-lived capability it holds. */
export interface ChatPaneFileLoad {
  view:    ChatPaneFileView;
  release: () => void;
}

export type ChatPanePdfLoaderFactory = () => Promise<InlinePdfDocumentLoader | undefined>;

/**
 * Reads a Files document for the pane through the Files service only
 * (`sulla-files:preview-read`, the same authorized path inline cards use).
 * Never reads file:// copies.
 */
export class ChatPaneFileLoader {
  constructor(
    private readonly ipc: ChatPaneIpc,
    private readonly pdfLoaderFactory: ChatPanePdfLoaderFactory,
  ) {}

  async load(fileId: string, requestId: string): Promise<ChatPaneFileLoad> {
    let grantToken = '';
    const release = (): void => {
      const token = grantToken;
      grantToken = '';
      if (token) void this.ipc.invoke('files:preview:revoke', { token }).catch(() => undefined);
    };
    try {
      const [result, record] = await Promise.all([
        this.ipc.invoke('sulla-files:preview-read', { fileId, requestId }),
        this.metadata(fileId),
      ]);
      const view = await this.toView(result, record, token => { grantToken = token });
      return { view, release };
    } catch (error) {
      release();
      return { view: { status: 'notice', reason: 'error', message: this.errorMessage(error), canOpenInTab: false }, release: () => undefined };
    }
  }

  cancel(requestId: string): void {
    void this.ipc.invoke('sulla-files:preview-read-cancel', { requestId }).catch(() => undefined);
  }

  private async toView(result: any, record: ChatPaneFilesRecord | null, keepGrant: (token: string) => void): Promise<ChatPaneFileView> {
    const state = result?.state;
    if (state === 'cancelled') return { status: 'cancelled' };
    if (state === 'offline') return { status: 'notice', reason: 'offline', message: 'Files is offline. The preview will return when Files reconnects.', canOpenInTab: false };
    if (state === 'unavailable') return { status: 'notice', reason: 'forbidden', message: 'This file isn’t available to this chat. It may have been moved, or you may not have access.', canOpenInTab: false };

    const document = this.document(result?.document, record);
    if (!document) return { status: 'notice', reason: 'error', message: 'The preview could not be loaded.', canOpenInTab: false };
    if (state === 'deleted') return { status: 'notice', reason: 'deleted', message: 'This file was deleted or moved out of Files.', document, canOpenInTab: false };
    if (state === 'unsupported') return { status: 'notice', reason: 'unsupported', message: 'This file type can’t be previewed here. Open it in a tab to view it.', document, canOpenInTab: true };
    if (state === 'too-large' || state === 'metadata-only') return { status: 'notice', reason: 'too-large', message: 'This file is too large to preview here. Open it in a tab for the full file.', document, canOpenInTab: true };
    if (state !== 'ready') return { status: 'notice', reason: 'error', message: 'The preview could not be loaded.', document, canOpenInTab: true };

    // Media stays behind the Files media URL, so its preview content is always empty; trust the size.
    const media = result.kind === 'audio' || result.kind === 'video';
    if (document.size === 0 || (!media && this.isEmptyContent(result.content))) {
      return { status: 'notice', reason: 'empty', message: 'This file is empty.', document, canOpenInTab: true };
    }
    const body = await this.body(result, document, keepGrant);
    return { status: 'ready', document, body };
  }

  private async body(result: any, document: ChatPaneFileDocument, keepGrant: (token: string) => void): Promise<ChatPaneFileBody> {
    const kind = result.kind;
    if (kind === 'html') return { kind: 'html', source: this.text(result.content), assetBaseUrl: await this.htmlAssetBase(document, keepGrant) };
    if (kind === 'image') return { kind: 'image', bytes: this.bytes(result.content), mimeType: document.mime };
    if (kind === 'pdf') return { kind: 'pdf', bytes: this.bytes(result.content), loader: await this.pdfLoader() };
    if (kind === 'audio' || kind === 'video') {
      const source = await this.ipc.invoke('files-ui:media-url', { fileId: document.fileId, ...(document.versionId ? { versionId: document.versionId } : {}) });
      if (typeof source !== 'string' || !source.startsWith('sulla-files-media://content/')) throw new Error('The media preview source is unavailable.');
      return { kind: 'media', mediaType: kind, source };
    }
    const textKind = kind === 'markdown' || kind === 'code' || kind === 'csv' ? kind : 'code';
    return { kind: 'text', textKind, content: this.text(result.content), truncated: !!result.truncated };
  }

  private async htmlAssetBase(document: ChatPaneFileDocument, keepGrant: (token: string) => void): Promise<string | undefined> {
    if (!document.collectionId) return undefined;
    try {
      const grant = await this.ipc.invoke('files:preview:open', { collectionId: document.collectionId, fileId: document.fileId }) as { token?: string; url?: string };
      if (!grant?.token || !grant.url) return undefined;
      keepGrant(grant.token);
      return grant.url;
    } catch {
      // The HTML stays useful without relative assets when the capability can't be created.
      return undefined;
    }
  }

  private async pdfLoader(): Promise<InlinePdfDocumentLoader | undefined> {
    try { return await this.pdfLoaderFactory() } catch { return undefined }
  }

  private async metadata(fileId: string): Promise<ChatPaneFilesRecord | null> {
    try { return await this.ipc.invoke('sulla-files:metadata', { fileId }) as ChatPaneFilesRecord } catch { return null }
  }

  private document(value: any, record: ChatPaneFilesRecord | null): ChatPaneFileDocument | null {
    if (!value || typeof value.id !== 'string') return null;
    return {
      fileId:    value.id,
      name:      String(value.name || value.path || value.id),
      path:      String(value.path || ''),
      mime:      String(value.mime || 'application/octet-stream'),
      size:      typeof value.size === 'number' ? value.size : -1,
      versionId: String(value.currentVersionId || record?.current_version_id || ''),
      ...(record?.collection_id ? { collectionId: record.collection_id } : {}),
      ...(record?.updated_at ? { updatedAt: record.updated_at } : {}),
    };
  }

  private isEmptyContent(content: unknown): boolean {
    if (typeof content === 'string') return content.length === 0;
    return this.bytes(content).length === 0;
  }

  private bytes(value: unknown): Uint8Array {
    if (value instanceof Uint8Array) return value;
    if (Array.isArray(value)) return Uint8Array.from(value);
    if (value && typeof value === 'object' && Array.isArray((value as { data?: unknown }).data)) return Uint8Array.from((value as { data: number[] }).data);
    return new Uint8Array();
  }

  private text(value: unknown): string {
    return typeof value === 'string' ? value : new TextDecoder().decode(this.bytes(value));
  }

  private errorMessage(error: unknown): string {
    const message = error instanceof Error ? error.message : '';
    return message && message.length < 200 ? `The preview could not be loaded. ${ message }` : 'The preview could not be loaded.';
  }
}
