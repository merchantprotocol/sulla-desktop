// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { webContents, type IpcMainInvokeEvent, type WebContents } from 'electron';

import { isAgentWindowSender } from '@pkg/window/agentWindowTrust';

import type { SullaFilesIpcRegistrar } from '../SullaFilesIpcSupport';
import type { FilesAppBridgeService } from './FilesAppBridgeService';

import type {
  FilesAppChatEvent,
  FilesAppChatHistoryRequest,
  FilesAppChatSendRequest,
  FilesAppChatStopRequest,
  FilesAppCloseSessionRequest,
  FilesAppFileChangedEvent,
  FilesAppGrantRequest,
  FilesAppInspectRequest,
  FilesAppIpcInvokeChannel,
  FilesAppIpcRendererEvent,
  FilesAppListRequest,
  FilesAppOpenSessionRequest,
  FilesAppReadRequest,
  FilesAppResult,
  FilesAppRevokeRequest,
  FilesAppSessionRevokedEvent,
  FilesAppWatchRequest,
  FilesAppWriteRequest,
} from '@pkg/shared/filesAppBridge';

export interface FilesAppIpcRegistrar extends SullaFilesIpcRegistrar {
  handleSensitive?(channel: string, listener: (event: IpcMainInvokeEvent, ...args: any[]) => Promise<unknown>): void;
}

export interface FilesAppIpcHandlersDependencies {
  isAgentWindow?:      (sender: WebContents) => boolean;
  resolveWebContents?: (id: number) => WebContents | null | undefined;
}

interface WatchedSenderEntry {
  detach: () => void;
}

/**
 * Registers the 14 app-only `files-app:*` IPC invoke handlers, enforces
 * trusted agent-window + main-frame `app:` origin checks on every call,
 * attaches ref-counted WebContents lifecycle teardown listeners, and forwards
 * bridge events strictly to the owning WebContents.
 */
export class FilesAppIpcHandlers {
  private readonly isAgentWindow: (sender: WebContents) => boolean;
  private readonly resolveWebContents: (id: number) => WebContents | null | undefined;
  private readonly watchedSenders = new Map<number, WatchedSenderEntry>();

  constructor(
    private readonly bridge: FilesAppBridgeService,
    deps: FilesAppIpcHandlersDependencies = {},
  ) {
    this.isAgentWindow = deps.isAgentWindow ?? isAgentWindowSender;
    this.resolveWebContents = deps.resolveWebContents ?? ((id) => webContents.fromId(id));

    this.bridge.setEventSink({
      onSessionRevoked: (ownerWebContentsId, event) => {
        this.handleSessionRevokedEvent(ownerWebContentsId, event);
      },
      onFileChanged: (ownerWebContentsId, event) => {
        this.sendToWebContents(ownerWebContentsId, 'files-app:file-changed', event);
      },
      onChatEvent: (ownerWebContentsId, event) => {
        this.sendToWebContents(ownerWebContentsId, 'files-app:chat-event', event);
      },
    });
  }

  register(registrar: FilesAppIpcRegistrar): void {
    this.registerChannel<FilesAppInspectRequest>(
      registrar,
      'files-app:inspect',
      (_event, request) => this.bridge.inspect(request),
    );
    this.registerChannel<FilesAppGrantRequest>(
      registrar,
      'files-app:grant',
      (_event, request) => this.bridge.grant(request),
    );
    this.registerChannel<FilesAppGrantRequest>(
      registrar,
      'files-app:deny',
      (_event, request) => this.bridge.deny(request),
    );
    this.registerChannel<FilesAppRevokeRequest>(
      registrar,
      'files-app:revoke',
      (_event, request) => this.bridge.revoke(request),
    );
    this.registerChannel<FilesAppOpenSessionRequest>(
      registrar,
      'files-app:open-session',
      async (event, request) => {
        const senderId = event.sender.id;
        const result = await this.bridge.openSession(request, senderId);

        if (result.ok) {
          if (event.sender.isDestroyed()) {
            this.bridge.closeSession({ sessionId: result.data.sessionId }, senderId);

            return {
              ok:    false,
              code:  'SESSION_EXPIRED',
              error: 'Owning window was closed while opening Files App session.',
            };
          }

          this.attachSenderLifecycle(event.sender);
        }

        return result;
      },
    );
    this.registerChannel<FilesAppCloseSessionRequest>(
      registrar,
      'files-app:close-session',
      (event, request) => {
        const result = this.bridge.closeSession(request, event.sender.id);

        this.pruneSenderLifecycleIfIdle(event.sender.id);

        return result;
      },
    );
    this.registerChannel<FilesAppReadRequest>(
      registrar,
      'files-app:files-read',
      (event, request) => this.bridge.readFile(request, event.sender.id),
    );
    this.registerChannel<FilesAppWriteRequest>(
      registrar,
      'files-app:files-write',
      (event, request) => this.bridge.writeFile(request, event.sender.id),
    );
    this.registerChannel<FilesAppListRequest>(
      registrar,
      'files-app:files-list',
      (event, request) => this.bridge.listFiles(request, event.sender.id),
    );
    this.registerChannel<FilesAppWatchRequest>(
      registrar,
      'files-app:files-watch-start',
      (event, request) => this.bridge.startWatch(request, event.sender.id),
    );
    this.registerChannel<FilesAppWatchRequest>(
      registrar,
      'files-app:files-watch-stop',
      (event, request) => this.bridge.stopWatch(request, event.sender.id),
    );
    this.registerChannel<FilesAppChatSendRequest>(
      registrar,
      'files-app:chat-send',
      (event, request) => this.bridge.sendChat(request, event.sender.id),
    );
    this.registerChannel<FilesAppChatStopRequest>(
      registrar,
      'files-app:chat-stop',
      (event, request) => this.bridge.stopChat(request, event.sender.id),
    );
    this.registerChannel<FilesAppChatHistoryRequest>(
      registrar,
      'files-app:chat-history',
      (event, request) => this.bridge.chatHistory(request, event.sender.id),
    );
  }

  dispose(): void {
    for (const entry of this.watchedSenders.values()) {
      entry.detach();
    }

    this.watchedSenders.clear();
  }

  private registerChannel<TRequest>(
    registrar: FilesAppIpcRegistrar,
    channel: FilesAppIpcInvokeChannel,
    handler: (event: IpcMainInvokeEvent, request: TRequest) => Promise<FilesAppResult<unknown>> | FilesAppResult<unknown>,
  ): void {
    const wrapped = async (event: IpcMainInvokeEvent, request: TRequest): Promise<FilesAppResult<unknown>> => {
      if (!this.isTrustedSender(event)) {
        return {
          ok:    false,
          code:  'FORBIDDEN',
          error: 'Files App bridge IPC is restricted to trusted Sulla app windows.',
        };
      }

      try {
        return await handler(event, request);
      } catch (error: unknown) {
        return {
          ok:    false,
          code:  'INTERNAL_ERROR',
          error: error instanceof Error && error.message ? error.message : 'Unexpected Files App IPC error.',
        };
      }
    };

    if (typeof registrar.handleSensitive === 'function') {
      registrar.handleSensitive(channel, wrapped);
    } else {
      registrar.handle(channel, wrapped);
    }
  }

  private isTrustedSender(event: IpcMainInvokeEvent): boolean {
    try {
      const sender = event?.sender;

      if (!sender || !this.isAgentWindow(sender)) {
        return false;
      }

      if (!event.senderFrame || event.senderFrame !== sender.mainFrame) {
        return false;
      }

      const frameUrl = event.senderFrame.url;

      if (!frameUrl) {
        return false;
      }

      return new URL(frameUrl).protocol === 'app:';
    } catch {
      return false;
    }
  }

  private attachSenderLifecycle(sender: WebContents): void {
    const senderId = sender.id;

    if (this.watchedSenders.has(senderId)) {
      return;
    }

    const onTeardown = () => {
      this.detachSenderLifecycle(senderId);
      this.bridge.teardownWebContents(senderId, 'closed');
    };

    sender.on('destroyed', onTeardown);
    sender.on('render-process-gone', onTeardown);
    sender.on('did-navigate', onTeardown);

    this.watchedSenders.set(senderId, {
      detach: () => {
        try {
          sender.removeListener('destroyed', onTeardown);
          sender.removeListener('render-process-gone', onTeardown);
          sender.removeListener('did-navigate', onTeardown);
        } catch {
          // Sender may already be destroyed.
        }
      },
    });
  }

  private pruneSenderLifecycleIfIdle(senderId: number): void {
    if (this.bridge.countSessionsForWebContents(senderId) === 0) {
      this.detachSenderLifecycle(senderId);
    }
  }

  private detachSenderLifecycle(senderId: number): void {
    const entry = this.watchedSenders.get(senderId);

    if (!entry) {
      return;
    }

    this.watchedSenders.delete(senderId);
    entry.detach();
  }

  private handleSessionRevokedEvent(ownerWebContentsId: number, event: FilesAppSessionRevokedEvent): void {
    this.sendToWebContents(ownerWebContentsId, 'files-app:session-revoked', event);
    this.pruneSenderLifecycleIfIdle(ownerWebContentsId);
  }

  private sendToWebContents(
    ownerWebContentsId: number,
    channel: FilesAppIpcRendererEvent,
    payload: FilesAppChatEvent | FilesAppFileChangedEvent | FilesAppSessionRevokedEvent,
  ): void {
    try {
      const target = this.resolveWebContents(ownerWebContentsId);

      if (!target || target.isDestroyed()) {
        return;
      }

      target.send(channel, payload);
    } catch {
      // Target WebContents may have been destroyed mid-send.
    }
  }
}
