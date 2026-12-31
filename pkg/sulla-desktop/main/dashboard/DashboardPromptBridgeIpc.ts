// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { BrowserWindow, IpcMainInvokeEvent, WebContents } from 'electron';

import type { IpcController, IpcRegistrar } from '../ipc/IpcController';
import type { DashboardPromptBridgeGuard, DashboardPromptBridgeHostContext } from './DashboardPromptBridgeGuard';

export interface DashboardPromptBridgeIpcDependencies {
  /** True when the sender belongs to a trusted Desktop app window or isolated tab view. */
  isAppWindow(sender: WebContents): boolean;
  /** True when the sender is an agent-owned Files surface hidden from the user. */
  isHiddenSurface?(sender: WebContents): boolean;
  /** Resolve the owning shell BrowserWindow for either a tab WebContentsView or the shell itself. */
  resolveOwnerWindow(sender: WebContents): BrowserWindow | null;
  /** Attach a listener to all existing and future WebContents. */
  attachWebContents?(attach: (wc: WebContents) => void): void;
  /** Optional override for sending to the owner window's WebContents (defaults to owner.webContents.send). */
  sendToOwner?(owner: BrowserWindow, channel: string, payload: unknown): void;
  /** Optional logger for concise rejection warnings (never receives prompt text). */
  warn?(message: string): void;
}

export interface DashboardPromptBridgeResponse {
  ok: boolean;
  reason?: string;
}

/**
 * dashboard-action:* IPC controller for the gesture-gated HTML dashboard prompt bridge.
 * Accepts calls only from trusted Desktop app main frames (app:/file:).
 */
export class DashboardPromptBridgeIpc implements IpcController {
  private registered = false;

  constructor(
    private readonly ipc: IpcRegistrar,
    private readonly guard: DashboardPromptBridgeGuard,
    private readonly deps: DashboardPromptBridgeIpcDependencies,
  ) {}

  register(): void {
    if (this.registered) return;
    this.registered = true;

    this.deps.attachWebContents?.(wc => this.guard.attach(wc));

    this.ipc.handle('dashboard-action:mark-ready', (event: IpcMainInvokeEvent): void => {
      if (!this.isTrustedAppSender(event)) return;
      this.guard.markReady(event.sender);
    });

    this.ipc.handle(
      'dashboard-action:send-prompt',
      (event: IpcMainInvokeEvent, payload: unknown, rawHostContext?: unknown): DashboardPromptBridgeResponse => {
        if (this.isHiddenSurface(event.sender)) {
          this.logWarning('[DashboardPromptBridgeIpc] dashboard-action:send-prompt rejected: hidden-surface');
          return { ok: false, reason: 'hidden-surface' };
        }
        if (!this.isTrustedAppSender(event)) {
          this.logWarning('[DashboardPromptBridgeIpc] dashboard-action:send-prompt rejected: untrusted-sender');
          return { ok: false, reason: 'untrusted-sender' };
        }

        const owner = this.deps.resolveOwnerWindow(event.sender);
        if (!owner || owner.isDestroyed() || owner.webContents.isDestroyed()) {
          this.logWarning('[DashboardPromptBridgeIpc] dashboard-action:send-prompt rejected: no-owner-window');
          return { ok: false, reason: 'no-owner-window' };
        }

        const hostContext = this.normalizeHostContext(rawHostContext);
        const validated = this.guard.validateAndConsume(event.sender, payload, hostContext);
        if (!validated.ok) {
          this.logWarning(`[DashboardPromptBridgeIpc] dashboard-action:send-prompt rejected: ${ validated.reason }`);
          return { ok: false, reason: validated.reason };
        }

        const openTabRequest = {
          mode:              'chat' as const,
          initialPrompt:     validated.prompt,
          initialPromptMode: validated.mode,
        };

        if (this.deps.sendToOwner) {
          this.deps.sendToOwner(owner, 'internal-tab-view:open-workspace-tab', openTabRequest);
        } else {
          owner.webContents.send('internal-tab-view:open-workspace-tab', openTabRequest);
        }

        return { ok: true };
      },
    );
  }

  private normalizeHostContext(rawHostContext: unknown): DashboardPromptBridgeHostContext | undefined {
    if (!rawHostContext || typeof rawHostContext !== 'object' || Array.isArray(rawHostContext)) {
      return undefined;
    }
    const record = rawHostContext as Record<string, unknown>;
    return {
      userActivationActive: record.userActivationActive === true,
      iframeFocused:        record.iframeFocused === true,
    };
  }

  private logWarning(message: string): void {
    if (this.deps.warn) {
      this.deps.warn(message);
    } else {
      console.warn(message);
    }
  }

  private isTrustedAppSender(event: IpcMainInvokeEvent): boolean {
    const sender = event?.sender;
    if (!sender || this.isHiddenSurface(sender) || !this.deps.isAppWindow(sender)) return false;
    if (event.senderFrame !== sender.mainFrame) return false;
    const frameUrl = event.senderFrame?.url || '';
    return /^(app:|file:)/i.test(frameUrl);
  }

  private isHiddenSurface(sender: WebContents): boolean {
    return this.deps.isHiddenSurface?.(sender) === true;
  }
}
