// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type {
  FilesAppChatEvent,
  FilesAppChatHistoryRequest,
  FilesAppChatHistoryResponse,
  FilesAppChatSendRequest,
  FilesAppChatSendResponse,
  FilesAppChatStopRequest,
  FilesAppChatStopResponse,
  FilesAppCloseSessionRequest,
  FilesAppCloseSessionResponse,
  FilesAppFileChangedEvent,
  FilesAppGrantRecord,
  FilesAppGrantRequest,
  FilesAppInspectRequest,
  FilesAppInspectResult,
  FilesAppIpcInvokeChannel,
  FilesAppIpcRendererEvent,
  FilesAppListRequest,
  FilesAppListResponse,
  FilesAppOpenSessionRequest,
  FilesAppReadRequest,
  FilesAppReadResponse,
  FilesAppResult,
  FilesAppRevokeRequest,
  FilesAppRevokeResponse,
  FilesAppSessionInfo,
  FilesAppSessionRevokedEvent,
  FilesAppWatchRequest,
  FilesAppWatchResponse,
  FilesAppWriteRequest,
  FilesAppWriteResponse,
} from '@pkg/shared/filesAppBridge';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';

export interface FilesAppIpcTransport {
  invoke(channel: string, ...args: unknown[]): Promise<unknown>;
  on(channel: string, listener: (event: unknown, ...args: unknown[]) => void): unknown;
  removeListener(channel: string, listener: (event: unknown, ...args: unknown[]) => void): unknown;
}

/**
 * Typed renderer IPC client for the Sulla Files App Bridge.
 * Fail-soft when Desktop IPC is unavailable (Sulla Cloud web builds or unit
 * harnesses without files-app:* handlers).
 */
export class FilesAppIpcClient {
  private readonly ipc: FilesAppIpcTransport | null;

  constructor(transport?: FilesAppIpcTransport | null) {
    const resolved = transport !== undefined
      ? transport
      : (ipcRenderer as unknown as FilesAppIpcTransport | null | undefined);
    this.ipc = resolved ?? null;
  }

  isAvailable(): boolean {
    return Boolean(
      this.ipc
      && typeof this.ipc.invoke === 'function'
      && typeof this.ipc.on === 'function'
      && typeof this.ipc.removeListener === 'function',
    );
  }

  inspect(fileId: string): Promise<FilesAppResult<FilesAppInspectResult>> {
    const request: FilesAppInspectRequest = { fileId };
    return this.invokeResult<FilesAppInspectResult>('files-app:inspect', request);
  }

  grant(request: FilesAppGrantRequest): Promise<FilesAppResult<FilesAppGrantRecord>> {
    return this.invokeResult<FilesAppGrantRecord>('files-app:grant', request);
  }

  deny(request: FilesAppGrantRequest): Promise<FilesAppResult<FilesAppGrantRecord>> {
    return this.invokeResult<FilesAppGrantRecord>('files-app:deny', request);
  }

  revoke(request: FilesAppRevokeRequest): Promise<FilesAppResult<FilesAppRevokeResponse>> {
    return this.invokeResult<FilesAppRevokeResponse>('files-app:revoke', request);
  }

  openSession(request: FilesAppOpenSessionRequest): Promise<FilesAppResult<FilesAppSessionInfo>> {
    return this.invokeResult<FilesAppSessionInfo>('files-app:open-session', request);
  }

  closeSession(request: FilesAppCloseSessionRequest): Promise<FilesAppResult<FilesAppCloseSessionResponse>> {
    return this.invokeResult<FilesAppCloseSessionResponse>('files-app:close-session', request);
  }

  filesRead(request: FilesAppReadRequest): Promise<FilesAppResult<FilesAppReadResponse>> {
    return this.invokeResult<FilesAppReadResponse>('files-app:files-read', request);
  }

  filesWrite(request: FilesAppWriteRequest): Promise<FilesAppResult<FilesAppWriteResponse>> {
    return this.invokeResult<FilesAppWriteResponse>('files-app:files-write', request);
  }

  filesList(request: FilesAppListRequest): Promise<FilesAppResult<FilesAppListResponse>> {
    return this.invokeResult<FilesAppListResponse>('files-app:files-list', request);
  }

  filesWatchStart(request: FilesAppWatchRequest): Promise<FilesAppResult<FilesAppWatchResponse>> {
    return this.invokeResult<FilesAppWatchResponse>('files-app:files-watch-start', request);
  }

  filesWatchStop(request: FilesAppWatchRequest): Promise<FilesAppResult<FilesAppWatchResponse>> {
    return this.invokeResult<FilesAppWatchResponse>('files-app:files-watch-stop', request);
  }

  chatSend(request: FilesAppChatSendRequest): Promise<FilesAppResult<FilesAppChatSendResponse>> {
    return this.invokeResult<FilesAppChatSendResponse>('files-app:chat-send', request);
  }

  chatStop(request: FilesAppChatStopRequest): Promise<FilesAppResult<FilesAppChatStopResponse>> {
    return this.invokeResult<FilesAppChatStopResponse>('files-app:chat-stop', request);
  }

  chatHistory(request: FilesAppChatHistoryRequest): Promise<FilesAppResult<FilesAppChatHistoryResponse>> {
    return this.invokeResult<FilesAppChatHistoryResponse>('files-app:chat-history', request);
  }

  onChatEvent(sessionId: string, listener: (event: FilesAppChatEvent) => void): () => void {
    return this.subscribe<FilesAppChatEvent>('files-app:chat-event', sessionId, listener);
  }

  onFileChanged(sessionId: string, listener: (event: FilesAppFileChangedEvent) => void): () => void {
    return this.subscribe<FilesAppFileChangedEvent>('files-app:file-changed', sessionId, listener);
  }

  onSessionRevoked(sessionId: string, listener: (event: FilesAppSessionRevokedEvent) => void): () => void {
    return this.subscribe<FilesAppSessionRevokedEvent>('files-app:session-revoked', sessionId, listener);
  }

  private async invokeResult<T>(channel: FilesAppIpcInvokeChannel, request: unknown): Promise<FilesAppResult<T>> {
    if (!this.isAvailable()) {
      return {
        ok:    false,
        code:  'INTERNAL_ERROR',
        error: 'Files App IPC is unavailable.',
      };
    }
    try {
      const response = await this.ipc!.invoke(channel, request);
      if (this.isFilesAppResult<T>(response)) {
        return response;
      }
      return {
        ok:    false,
        code:  'INTERNAL_ERROR',
        error: `Unexpected response from ${ channel }.`,
      };
    } catch (cause) {
      return {
        ok:    false,
        code:  'INTERNAL_ERROR',
        error: cause instanceof Error ? cause.message : String(cause),
      };
    }
  }

  private subscribe<T extends { sessionId: string }>(
    channel: FilesAppIpcRendererEvent,
    sessionId: string,
    listener: (event: T) => void,
  ): () => void {
    if (!this.isAvailable() || !sessionId) {
      return () => undefined;
    }
    const ipc = this.ipc!;
    let active = true;
    const handler = (_ipcEvent: unknown, payload: unknown): void => {
      if (!active || !payload || typeof payload !== 'object') return;
      const typed = payload as T;
      if (typed.sessionId !== sessionId) return;
      listener(typed);
    };
    try {
      ipc.on(channel, handler);
    } catch {
      return () => undefined;
    }
    return () => {
      if (!active) return;
      active = false;
      try {
        ipc.removeListener(channel, handler);
      } catch {
        // Ignore teardown failures on already-disposed transports.
      }
    };
  }

  private isFilesAppResult<T>(value: unknown): value is FilesAppResult<T> {
    if (!value || typeof value !== 'object') return false;
    const candidate = value as Record<string, unknown>;
    if (candidate.ok === true) return 'data' in candidate;
    return candidate.ok === false && typeof candidate.code === 'string' && typeof candidate.error === 'string';
  }
}
