// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type {
  FilesAppChatEvent,
  FilesAppErrorCode,
  FilesAppFileChangedEvent,
  FilesAppHandshakeMessage,
  FilesAppPortMethod,
  FilesAppPortPush,
  FilesAppPortRequest,
  FilesAppPortResponse,
  FilesAppResult,
  FilesAppSessionInfo,
  FilesAppSessionRevokedEvent,
} from '@pkg/shared/filesAppBridge';

import type { FilesAppIpcClient } from './FilesAppIpcClient';

export interface FilesAppHostBridgeCallbacks {
  onNavigate:            (page: string) => Promise<void>;
  onRevoked?:            (event: FilesAppSessionRevokedEvent) => void;
  onChatActivityChange?: (inFlight: boolean) => void;
  targetWindow?:         Window;
}

export interface FilesAppHostBridgeDetachOptions {
  closeRemoteSession?: boolean;
}

/**
 * Owns the trusted host half of the MessageChannel bridge for one active
 * sandboxed Files App iframe and its main-process session.
 */
export class FilesAppHostBridge {
  private readonly validPortMethods: ReadonlySet<FilesAppPortMethod> = new Set<FilesAppPortMethod>([
    'app.info',
    'app.navigate',
    'files.read',
    'files.write',
    'files.list',
    'files.watch.start',
    'files.watch.stop',
    'chat.send',
    'chat.stop',
    'chat.history',
  ]);
  private readonly validErrorCodes: ReadonlySet<FilesAppErrorCode> = new Set<FilesAppErrorCode>([
    'INVALID_REQUEST',
    'INVALID_MANIFEST',
    'FORBIDDEN',
    'NOT_GRANTED',
    'MANIFEST_CHANGED',
    'PATH_DENIED',
    'NOT_FOUND',
    'VERSION_CONFLICT',
    'TOO_LARGE',
    'RATE_LIMITED',
    'TURN_IN_FLIGHT',
    'AGENT_UNAVAILABLE',
    'SESSION_EXPIRED',
    'AUTHORITY_CHANGED',
    'INTERNAL_ERROR',
  ]);
  private connectionEpoch = 0;
  private activeSession: FilesAppSessionInfo | null = null;
  private activeFrame: HTMLIFrameElement | null = null;
  private activePort: MessagePort | null = null;
  private windowMessageListener: ((event: MessageEvent) => void) | null = null;
  private frameLoadListener: (() => void) | null = null;
  private ipcUnsubscribers: (() => void)[] = [];
  private readonly transferredSessionIds = new Set<string>();
  private readonly activeChatThreads = new Set<string>();
  private readonly targetWindow: Window | null;

  constructor(
    private readonly ipc: FilesAppIpcClient,
    private readonly callbacks: FilesAppHostBridgeCallbacks,
  ) {
    this.targetWindow = callbacks.targetWindow ?? (typeof window !== 'undefined' ? window : null);
  }

  get currentSessionId(): string | null {
    return this.activeSession?.sessionId ?? null;
  }

  hasTransferred(sessionId: string): boolean {
    return this.transferredSessionIds.has(sessionId);
  }

  /**
   * Attaches handshake and IPC push listeners for a granted session.
   * Must be called BEFORE setting `frame.src = session.previewUrl` so the
   * window message listener is active before the guest iframe runs.
   */
  attach(frame: HTMLIFrameElement, session: FilesAppSessionInfo): void {
    this.connectionEpoch += 1;
    const epoch = this.connectionEpoch;
    this.cleanupLocalResources();

    this.activeFrame = frame;
    this.activeSession = session;

    const expectedOrigin = this.resolveOrigin(session.previewUrl);
    let handshakeComplete = this.transferredSessionIds.has(session.sessionId);
    let pingSent = false;

    const onWindowMessage = (event: MessageEvent): void => {
      if (epoch !== this.connectionEpoch || handshakeComplete) return;
      if (!frame.contentWindow || event.source !== frame.contentWindow) return;
      if (!this.isOriginAllowed(event.origin, expectedOrigin)) return;
      if (!this.isMatchingHello(event.data, session.nonce)) return;
      if (this.transferredSessionIds.has(session.sessionId)) return;

      this.transferredSessionIds.add(session.sessionId);
      handshakeComplete = true;
      this.removeWindowListener();
      this.removeFrameLoadListener();

      const channel = new MessageChannel();
      this.activePort = channel.port1;
      channel.port1.onmessage = (portEvent: MessageEvent) => {
        void this.handlePortMessage(epoch, session, channel.port1, portEvent.data);
      };
      if (typeof channel.port1.start === 'function') {
        channel.port1.start();
      }

      const handoff: FilesAppHandshakeMessage = {
        type:      'sulla-app-port',
        nonce:     session.nonce,
        sessionId: session.sessionId,
      };
      try {
        frame.contentWindow.postMessage(handoff, '*', [channel.port2]);
      } catch {
        this.closeActivePort();
      }
    };

    const onFrameLoad = (): void => {
      if (epoch !== this.connectionEpoch || handshakeComplete || pingSent) return;
      if (!frame.contentWindow) return;
      pingSent = true;
      const ping: FilesAppHandshakeMessage = {
        type: 'sulla-app-ping',
      };
      try {
        frame.contentWindow.postMessage(ping, '*');
      } catch {
        // Ignore frames that detached before load completed.
      }
    };

    if (!handshakeComplete) {
      if (this.targetWindow) {
        this.windowMessageListener = onWindowMessage;
        this.targetWindow.addEventListener('message', onWindowMessage);
      }
      this.frameLoadListener = onFrameLoad;
      frame.addEventListener('load', onFrameLoad);
    }

    const unsubscribeChat = this.ipc.onChatEvent(session.sessionId, (event: FilesAppChatEvent) => {
      if (epoch !== this.connectionEpoch) return;
      if (event.kind === 'done' || event.kind === 'stopped' || event.kind === 'error') {
        this.markChatIdle(event.threadKey);
      }
      this.postPush(epoch, { event: 'chat-event', payload: event });
    });

    const unsubscribeFile = this.ipc.onFileChanged(session.sessionId, (event: FilesAppFileChangedEvent) => {
      if (epoch !== this.connectionEpoch) return;
      this.postPush(epoch, { event: 'file-changed', payload: event });
    });

    const unsubscribeRevoked = this.ipc.onSessionRevoked(session.sessionId, (event: FilesAppSessionRevokedEvent) => {
      if (epoch !== this.connectionEpoch) return;
      this.postPush(epoch, { event: 'session-revoked', payload: event });
      this.connectionEpoch += 1;
      this.cleanupLocalResources();
      this.callbacks.onRevoked?.(event);
    });

    this.ipcUnsubscribers = [unsubscribeChat, unsubscribeFile, unsubscribeRevoked];
  }

  async detach(options?: FilesAppHostBridgeDetachOptions): Promise<void> {
    this.connectionEpoch += 1;
    const sessionToClose = this.activeSession;
    this.cleanupLocalResources();
    if (options?.closeRemoteSession !== false && sessionToClose) {
      await this.ipc.closeSession({ sessionId: sessionToClose.sessionId });
    }
  }

  async stopActiveChats(): Promise<void> {
    const session = this.activeSession;
    if (!session || this.activeChatThreads.size === 0) return;
    const threadKeys = [...this.activeChatThreads];
    this.clearChatActivity();
    await Promise.all(
      threadKeys.map(threadKey => this.ipc.chatStop({ sessionId: session.sessionId, threadKey })),
    );
  }

  private async handlePortMessage(
    epoch: number,
    session: FilesAppSessionInfo,
    port: MessagePort,
    raw: unknown,
  ): Promise<void> {
    if (epoch !== this.connectionEpoch || this.activePort !== port) return;
    if (!raw || typeof raw !== 'object') return;

    const candidate = raw as Partial<FilesAppPortRequest>;
    if (typeof candidate.id !== 'string' || !candidate.id) return;

    const method = candidate.method;
    if (typeof method !== 'string' || !this.validPortMethods.has(method as FilesAppPortMethod)) {
      this.postResponse(epoch, port, candidate.id, {
        ok:    false,
        code:  'INVALID_REQUEST',
        error: 'Unknown bridge method.',
      });
      return;
    }

    const params = candidate.params && typeof candidate.params === 'object' && !Array.isArray(candidate.params)
      ? candidate.params as Record<string, unknown>
      : {};

    const result = await this.dispatchMethod(epoch, session, method as FilesAppPortMethod, params);
    this.postResponse(epoch, port, candidate.id, result);
  }

  private async dispatchMethod(
    epoch: number,
    session: FilesAppSessionInfo,
    method: FilesAppPortMethod,
    params: Record<string, unknown>,
  ): Promise<FilesAppResult<unknown>> {
    switch (method) {
      case 'app.info':
        return {
          ok:   true,
          data: {
            appName:      session.manifest.name,
            rootFolder:   session.rootFolder,
            activePage:   session.activePage,
            allowedPages: [...session.allowedPages],
            filesEnabled: session.manifest.files.enabled,
            chatEnabled:  session.manifest.chat.enabled,
            agentId:      session.manifest.chat.agentId,
          },
        };

      case 'app.navigate': {
        const page = typeof params.page === 'string' ? params.page.trim() : '';
        if (!page) {
          return { ok: false, code: 'INVALID_REQUEST', error: 'Navigation target page is required.' };
        }
        try {
          await this.callbacks.onNavigate(page);
          return { ok: true, data: { navigated: true } };
        } catch (cause) {
          return {
            ok:    false,
            code:  this.extractNavigationErrorCode(cause),
            error: cause instanceof Error ? cause.message : String(cause),
          };
        }
      }

      case 'files.read': {
        if (typeof params.path !== 'string') {
          return { ok: false, code: 'INVALID_REQUEST', error: 'File path must be a string.' };
        }
        return this.ipc.filesRead({ sessionId: session.sessionId, path: params.path });
      }

      case 'files.write': {
        if (typeof params.path !== 'string' || typeof params.content !== 'string') {
          return { ok: false, code: 'INVALID_REQUEST', error: 'File path and content must be strings.' };
        }
        const expectedVersionId = params.expectedVersionId === null || params.expectedVersionId === undefined
          ? null
          : typeof params.expectedVersionId === 'string'
            ? params.expectedVersionId
            : undefined;
        if (expectedVersionId === undefined) {
          return { ok: false, code: 'INVALID_REQUEST', error: 'expectedVersionId must be a string or null.' };
        }
        return this.ipc.filesWrite({
          sessionId: session.sessionId,
          path:      params.path,
          content:   params.content,
          expectedVersionId,
        });
      }

      case 'files.list': {
        if (params.subpath !== undefined && typeof params.subpath !== 'string') {
          return { ok: false, code: 'INVALID_REQUEST', error: 'subpath must be a string.' };
        }
        return this.ipc.filesList({
          sessionId: session.sessionId,
          ...(typeof params.subpath === 'string' ? { subpath: params.subpath } : {}),
        });
      }

      case 'files.watch.start':
        return this.ipc.filesWatchStart({ sessionId: session.sessionId });

      case 'files.watch.stop':
        return this.ipc.filesWatchStop({ sessionId: session.sessionId });

      case 'chat.send': {
        if (typeof params.threadKey !== 'string' || typeof params.text !== 'string') {
          return { ok: false, code: 'INVALID_REQUEST', error: 'threadKey and text must be strings.' };
        }
        const context = params.context && typeof params.context === 'object' && !Array.isArray(params.context)
          ? params.context as Record<string, unknown>
          : undefined;
        const response = await this.ipc.chatSend({
          sessionId: session.sessionId,
          threadKey: params.threadKey,
          text:      params.text,
          ...(context ? { context } : {}),
        });
        if (response.ok && epoch === this.connectionEpoch) {
          this.markChatBusy(params.threadKey);
        }
        return response;
      }

      case 'chat.stop': {
        if (typeof params.threadKey !== 'string') {
          return { ok: false, code: 'INVALID_REQUEST', error: 'threadKey must be a string.' };
        }
        const response = await this.ipc.chatStop({
          sessionId: session.sessionId,
          threadKey: params.threadKey,
        });
        if (response.ok && epoch === this.connectionEpoch) {
          this.markChatIdle(params.threadKey);
        }
        return response;
      }

      case 'chat.history': {
        if (typeof params.threadKey !== 'string') {
          return { ok: false, code: 'INVALID_REQUEST', error: 'threadKey must be a string.' };
        }
        const limit = typeof params.limit === 'number' && Number.isFinite(params.limit)
          ? params.limit
          : undefined;
        return this.ipc.chatHistory({
          sessionId: session.sessionId,
          threadKey: params.threadKey,
          ...(limit !== undefined ? { limit } : {}),
        });
      }
    }
  }

  private postResponse(epoch: number, port: MessagePort, id: string, result: FilesAppResult<unknown>): void {
    if (epoch !== this.connectionEpoch || this.activePort !== port) return;
    const message: FilesAppPortResponse = { id, result };
    try {
      port.postMessage(message);
    } catch {
      // Ignore posting to a port that closed while an async request was in flight.
    }
  }

  private postPush(epoch: number, message: FilesAppPortPush): void {
    if (epoch !== this.connectionEpoch || !this.activePort) return;
    try {
      this.activePort.postMessage(message);
    } catch {
      // Ignore posting to a closed port.
    }
  }

  private markChatBusy(threadKey: string): void {
    const wasBusy = this.activeChatThreads.size > 0;
    this.activeChatThreads.add(threadKey);
    if (!wasBusy) {
      this.callbacks.onChatActivityChange?.(true);
    }
  }

  private markChatIdle(threadKey: string): void {
    if (!this.activeChatThreads.delete(threadKey)) return;
    if (this.activeChatThreads.size === 0) {
      this.callbacks.onChatActivityChange?.(false);
    }
  }

  private clearChatActivity(): void {
    if (this.activeChatThreads.size === 0) return;
    this.activeChatThreads.clear();
    this.callbacks.onChatActivityChange?.(false);
  }

  private cleanupLocalResources(): void {
    this.removeWindowListener();
    this.removeFrameLoadListener();
    this.clearIpcListeners();
    this.closeActivePort();
    this.activeSession = null;
    this.activeFrame = null;
    this.clearChatActivity();
  }

  private removeWindowListener(): void {
    if (this.windowMessageListener && this.targetWindow) {
      this.targetWindow.removeEventListener('message', this.windowMessageListener);
    }
    this.windowMessageListener = null;
  }

  private removeFrameLoadListener(): void {
    if (this.frameLoadListener && this.activeFrame) {
      this.activeFrame.removeEventListener('load', this.frameLoadListener);
    }
    this.frameLoadListener = null;
  }

  private clearIpcListeners(): void {
    const list = this.ipcUnsubscribers.splice(0);
    for (const unsubscribe of list) {
      unsubscribe();
    }
  }

  private closeActivePort(): void {
    if (!this.activePort) return;
    const port = this.activePort;
    this.activePort = null;
    port.onmessage = null;
    try {
      port.close();
    } catch {
      // Ignore double-close.
    }
  }

  private resolveOrigin(previewUrl: string): string | null {
    try {
      return new URL(previewUrl).origin;
    } catch {
      return null;
    }
  }

  private isOriginAllowed(eventOrigin: string, expectedOrigin: string | null): boolean {
    if (eventOrigin === 'null') return true;
    return Boolean(expectedOrigin && expectedOrigin !== 'null' && eventOrigin === expectedOrigin);
  }

  private isMatchingHello(data: unknown, expectedNonce: string): boolean {
    if (!data || typeof data !== 'object') return false;
    const message = data as { type?: unknown; nonce?: unknown };
    return message.type === 'sulla-app-hello'
      && typeof message.nonce === 'string'
      && message.nonce === expectedNonce;
  }

  private extractNavigationErrorCode(cause: unknown): FilesAppErrorCode {
    if (cause && typeof cause === 'object') {
      const candidate = (cause as { code?: unknown }).code;

      if (typeof candidate === 'string' && this.validErrorCodes.has(candidate as FilesAppErrorCode)) {
        return candidate as FilesAppErrorCode;
      }
    }

    return 'INVALID_REQUEST';
  }
}
