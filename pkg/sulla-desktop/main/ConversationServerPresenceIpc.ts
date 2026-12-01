// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { ConversationServerPresenceClient } from './ConversationServerPresenceClient';
import type { IpcController, IpcRegistrar } from './ipc/IpcController';

type PresenceClient = Pick<ConversationServerPresenceClient, 'heartbeat' | 'release'>;

/** Renderer bridge for server presence leases. The client validates ids and never throws. */
export class ConversationServerPresenceIpcController implements IpcController {
  constructor(
    private readonly ipc: IpcRegistrar,
    private readonly presence: PresenceClient = new ConversationServerPresenceClient(),
  ) {}

  register(): void {
    this.ipc.handle('conversation-servers:presence-heartbeat', (_event, input: unknown) => {
      const { serverId, leaseId } = this.fields(input);
      return this.presence.heartbeat(serverId, leaseId);
    });
    this.ipc.handle('conversation-servers:presence-release', (_event, input: unknown) => {
      const { serverId, leaseId } = this.fields(input);
      return this.presence.release(serverId, leaseId);
    });
  }

  private fields(input: unknown): { serverId: unknown; leaseId: unknown } {
    const value = input && typeof input === 'object' ? input as Record<string, unknown> : {};
    return { serverId: value.serverId, leaseId: value.leaseId };
  }
}
