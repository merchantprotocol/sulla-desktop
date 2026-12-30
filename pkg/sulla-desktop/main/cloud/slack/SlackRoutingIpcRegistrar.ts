// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
import type { getIpcMainProxy } from '@pkg/main/ipcMain';
import type { SlackRoutingDeliveryObserver } from '@pkg/agent/channels/SlackRoutingDeliveryObserver';
import type { SlackWorkspaceChannelCatalog, SlackWorkspaceChannel, SlackWorkspaceUser, SlackEnabledAgent } from './SlackWorkspaceChannelCatalog';
import type { SlackWorkspaceRegistrar, SlackWorkspaceRegistrationStatus } from './SlackWorkspaceRegistrar';

type IpcMainProxy = ReturnType<typeof getIpcMainProxy>;

/** Registers read-only settings-panel helpers; editable settings continue through sulla-settings IPC. */
export class SlackRoutingIpcRegistrar {
  constructor(
    private readonly channels: Pick<SlackWorkspaceChannelCatalog, 'listChannels' | 'listUsers' | 'listAgents'>,
    private readonly events: Pick<SlackRoutingDeliveryObserver, 'list'>,
    private readonly workspaces: Pick<SlackWorkspaceRegistrar, 'status'>,
  ) {}

  register(ipcMainProxy: IpcMainProxy): void {
    ipcMainProxy.handle('slack-routing:list-channels', async(): Promise<SlackWorkspaceChannel[]> => this.channels.listChannels());
    ipcMainProxy.handle('slack-routing:list-users', async(): Promise<SlackWorkspaceUser[]> => this.channels.listUsers());
    ipcMainProxy.handle('slack-routing:list-agents', async(): Promise<SlackEnabledAgent[]> => this.channels.listAgents());
    ipcMainProxy.handle('slack-routing:recent-events', async() => this.events.list());
    ipcMainProxy.handle('slack-routing:status', async(): Promise<SlackWorkspaceRegistrationStatus> => this.workspaces.status());
  }
}
