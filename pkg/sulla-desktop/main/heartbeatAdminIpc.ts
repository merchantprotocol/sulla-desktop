// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ActiveChatHeartbeatView, ChatHeartbeatStopReason } from '@pkg/shared/chatHeartbeat';

import type { IpcController, IpcRegistrar } from './ipc/IpcController';

/** The slice of ChatHeartbeatAdminService (`chatHeartbeatProvider.admin()`) Live Agents needs. */
export interface HeartbeatAdminPort {
  listActive(): Promise<ActiveChatHeartbeatView[]>;
  turnOff(threadId: string, reason: ChatHeartbeatStopReason): Promise<unknown>;
  /** Fires on any heartbeat change in any chat; returns an unsubscribe. */
  onChange(listener: () => void): () => void;
}

export type HeartbeatAdminListResult = { success: true; heartbeats: ActiveChatHeartbeatView[] } | { success: false; error: string };
export type HeartbeatAdminTurnOffResult = { success: true } | { success: false; error: string };

/** Live Agents' cross-chat heartbeat list and one-click turn-off. */
export class HeartbeatAdminIpcController implements IpcController {
  static readonly STOP_REASON: ChatHeartbeatStopReason = 'turned_off_live_agents';

  static readonly CHANGED_CHANNEL = 'heartbeats-admin:changed';

  constructor(private readonly ipc: IpcRegistrar, private readonly portFactory: () => HeartbeatAdminPort,
    private readonly broadcast: (channel: string) => void) {}

  register(): void {
    this.portFactory().onChange(() => this.broadcast(HeartbeatAdminIpcController.CHANGED_CHANNEL));
    this.ipc.handle('heartbeats-admin:list', () => this.list());
    this.ipc.handle('heartbeats-admin:turn-off', (_event, input: { threadId?: unknown } | undefined) => this.turnOff(input));
  }

  async list(): Promise<HeartbeatAdminListResult> {
    try {
      return { success: true, heartbeats: await this.portFactory().listActive() };
    } catch (error) {
      return { success: false, error: `Couldn't list heartbeats: ${ this.message(error) }` };
    }
  }

  async turnOff(input: { threadId?: unknown } | undefined): Promise<HeartbeatAdminTurnOffResult> {
    const threadId = typeof input?.threadId === 'string' ? input.threadId.trim() : '';
    if (!threadId) return { success: false, error: 'threadId is required' };
    try {
      await this.portFactory().turnOff(threadId, HeartbeatAdminIpcController.STOP_REASON);
      return { success: true };
    } catch (error) {
      return { success: false, error: `Couldn't turn off the heartbeat: ${ this.message(error) }` };
    }
  }

  private message(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }
}
