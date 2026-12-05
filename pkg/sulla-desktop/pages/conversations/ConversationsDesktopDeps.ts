// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { ConversationChannelAdminGateway } from './ConversationChannelAdminGateway';
import { ConversationChannelInteractionsGateway } from './ConversationChannelInteractionsGateway';
import { ConversationChannelMessageNormalizer } from './ConversationChannelMessageNormalizer';
import { ConversationDiscoveryGateway, type ConversationDiscoveryIpcClient } from './ConversationDiscoveryGateway';
import type { ConversationAgentDmIpc } from './ConversationAgentDmStore';
import type { ConversationInboxIpc } from './ConversationInboxController';
import { DesktopConversationServerChannelViewGateway, DesktopConversationServerIpcClient } from './ConversationServerChannelViewGateway';
import { DesktopConversationServersIpc } from './ConversationServersIpc';
import { DesktopConversationServerProfileIpc } from './ConversationServerProfileGateway';
import type { ConversationServerPresenceIpc } from './ConversationServerPresenceHeartbeat';
import type { ConversationsPageDeps } from './ConversationsPageController';
import type { OrgConversationsGateway } from './OrgConversationsData';

type ElectronIpcRenderer = typeof import('@pkg/utils/ipcRenderer').ipcRenderer;

/** Narrows Discover's renderer contract to Electron's channel-specific typed invoke calls. */
export class DesktopConversationDiscoveryIpc implements ConversationDiscoveryIpcClient {
  constructor(private readonly ipc: ElectronIpcRenderer) {}

  invoke(channel: Parameters<ConversationDiscoveryIpcClient['invoke']>[0], ...args: unknown[]): Promise<unknown> {
    if (channel === 'conversation-servers:discover') return this.ipc.invoke(channel);
    const value = typeof args[0] === 'string' ? args[0] : '';
    return channel === 'conversation-servers:join' ? this.ipc.invoke(channel, value) : this.ipc.invoke(channel, value);
  }
}

/** Server presence leases over Electron's renderer IPC; an older main process without the channel resolves as unsupported. */
export class DesktopConversationServerPresenceIpc implements ConversationServerPresenceIpc {
  constructor(private readonly ipc: ElectronIpcRenderer) {}

  heartbeat(request: Parameters<ConversationServerPresenceIpc['heartbeat']>[0]): ReturnType<ConversationServerPresenceIpc['heartbeat']> {
    return this.ipc.invoke('conversation-servers:presence-heartbeat', request).catch(() => ({ ok: false as const, reason: 'unsupported' as const }));
  }

  release(request: Parameters<ConversationServerPresenceIpc['release']>[0]): ReturnType<ConversationServerPresenceIpc['release']> {
    return this.ipc.invoke('conversation-servers:presence-release', request).catch(() => ({ ok: false as const, reason: 'unsupported' as const }));
  }
}

/** Read-only agent DMs over Electron's renderer IPC. Only a dmId and seq cursor are sent; main scopes to the session. */
export class DesktopConversationAgentDmIpc implements ConversationAgentDmIpc {
  constructor(private readonly ipc: ElectronIpcRenderer) {}

  list(): ReturnType<ConversationAgentDmIpc['list']> {
    return this.ipc.invoke('conversation-agent-dms:list').catch(() => ({ ok: false as const, reason: 'unavailable' as const }));
  }

  messages(request: Parameters<ConversationAgentDmIpc['messages']>[0]): ReturnType<ConversationAgentDmIpc['messages']> {
    const input = request.after === undefined ? { dmId: request.dmId } : { dmId: request.dmId, after: request.after };
    return this.ipc.invoke('conversation-agent-dms:messages', input).catch(() => ({ ok: false as const, reason: 'unavailable' as const }));
  }

  /** Human send: main validates the shape; Cloud derives the author from the session. */
  send(request: Parameters<ConversationAgentDmIpc['send']>[0]): ReturnType<ConversationAgentDmIpc['send']> {
    return this.ipc.invoke('conversation-agent-dms:send', request)
      .catch(() => ({ ok: false as const, code: 'cloud_unreachable' as const, retriable: true, outcome: 'unknown' as const, clientMessageId: request.clientMessageId }));
  }

  onChanged(listener: (dmId: string) => void): () => void {
    const handler = (_event: unknown, update: { dmId?: unknown }): void => { if (typeof update?.dmId === 'string') listener(update.dmId) };
    this.ipc.on('conversation-agent-dms:changed', handler);
    return () => { this.ipc.removeListener('conversation-agent-dms:changed', handler) };
  }
}

/** Receives body-free organization invalidations; each inbox refetches through its existing scoped IPC. */
export class DesktopConversationInboxLiveEvents {
  private activeOrganization = '';
  private lifecycleEpoch = 0;
  private readonly inboxRefreshListeners = new Set<(orgId: string) => void>();

  constructor(private readonly ipc: ElectronIpcRenderer) {}

  /** The main-process inbox read binds delivery; selection changes only revoke the previous binding. */
  setActiveOrganization(orgId: string | null): void {
    const previous = this.activeOrganization;
    const next = typeof orgId === 'string' ? orgId : '';
    if (next !== previous) this.lifecycleEpoch++;
    this.activeOrganization = next;
    if (!this.activeOrganization || (previous && previous !== this.activeOrganization)) {
      void this.ipc.invoke('org-conversations:inbox-live-events:unsubscribe').catch(() => undefined);
    }
  }

  /** Captures the selected org lifecycle so an older inbox response cannot refresh a later page instance. */
  captureInboxReadLifecycle(orgId: string): number | null {
    return this.activeOrganization === orgId ? this.lifecycleEpoch : null;
  }

  /** Delivers only catch-ups from the still-current, matching organization request. */
  notifyInboxRefreshAfterRead(orgId: string, lifecycleEpoch: number | null): void {
    if (lifecycleEpoch === null || lifecycleEpoch !== this.lifecycleEpoch || this.activeOrganization !== orgId) return;
    for (const listener of [...this.inboxRefreshListeners]) {
      try { listener(orgId); } catch { /* one renderer callback must not break the inbox response */ }
    }
  }

  onOrganizationChanged(listener: (orgId: string) => void): () => void {
    const handler = (): void => {
      if (this.activeOrganization) listener(this.activeOrganization);
    };
    this.ipc.on('org-conversations:changed', handler);
    return () => { this.ipc.removeListener('org-conversations:changed', handler) };
  }

  onInboxRefreshAfterRead(listener: (orgId: string) => void): () => void {
    this.inboxRefreshListeners.add(listener);
    return () => { this.inboxRefreshListeners.delete(listener); };
  }
}

/** Builds the Conversations page's dependencies on Electron's renderer IPC: the same channels as before. */
export class ConversationsDesktopDeps {
  constructor(private readonly ipc: ElectronIpcRenderer, private readonly host: Pick<Window, 'setTimeout' | 'clearTimeout'>) {}

  build(): ConversationsPageDeps {
    const ipc = this.ipc;
    const channelIpc = new DesktopConversationServerIpcClient(ipc);
    const normalizer = new ConversationChannelMessageNormalizer();
    const interactions = new ConversationChannelInteractionsGateway(channelIpc, normalizer);
    const inboxLiveEvents = new DesktopConversationInboxLiveEvents(ipc);
    return {
      inboxGateway: this.inboxGateway(inboxLiveEvents),
      inboxIpc: this.inboxIpc(inboxLiveEvents),
      serversIpc: new DesktopConversationServersIpc(ipc),
      serverProfiles: new DesktopConversationServerProfileIpc(ipc),
      channelGateway: refreshUnread => new DesktopConversationServerChannelViewGateway(channelIpc, interactions, normalizer, refreshUnread),
      channelCreator: new ConversationChannelAdminGateway(channelIpc),
      discovery: new ConversationDiscoveryGateway(new DesktopConversationDiscoveryIpc(ipc)),
      presence: new DesktopConversationServerPresenceIpc(ipc),
      agentDms: new DesktopConversationAgentDmIpc(ipc),
      profile: async () => {
        const profile = await ipc.invoke('accounts:profile');
        return profile?.id && profile.displayName ? { id: profile.id, displayName: profile.displayName } : null;
      },
      timers: { setTimeout: (callback, delay) => this.host.setTimeout(callback, delay), clearTimeout: handle => this.host.clearTimeout(handle) },
    };
  }

  private inboxGateway(liveEvents: DesktopConversationInboxLiveEvents): OrgConversationsGateway {
    const ipc = this.ipc;
    return {
      directory: org => ipc.invoke('org-conversations:directory', org),
      inbox: async org => {
        const lifecycleEpoch = liveEvents.captureInboxReadLifecycle(org);
        const response = await ipc.invoke('org-conversations:inbox', org);
        const inboxResponse = response as { membership?: { orgId?: unknown }; refreshAfterRead?: unknown } | null;
        if (inboxResponse?.refreshAfterRead === true && inboxResponse.membership?.orgId === org) {
          liveEvents.notifyInboxRefreshAfterRead(org, lifecycleEpoch);
        }
        return response;
      },
      participant: org => ipc.invoke('org-conversations:participant', org),
      contactRequests: org => ipc.invoke('org-conversations:contact-requests', org),
      memberships: org => ipc.invoke('org-conversations:memberships', org),
      invitations: org => ipc.invoke('org-conversations:invitations', org),
    };
  }

  private inboxIpc(liveEvents: DesktopConversationInboxLiveEvents): ConversationInboxIpc {
    const ipc = this.ipc;
    return {
      organizations: () => ipc.invoke('org-conversations:organizations'),
      participant: org => ipc.invoke('org-conversations:participant', org),
      start: request => ipc.invoke('org-conversations:start', request),
      send: input => ipc.invoke('org-conversations:send', input),
      onOrganizationChanged: listener => liveEvents.onOrganizationChanged(listener),
      onInboxRefreshAfterRead: listener => liveEvents.onInboxRefreshAfterRead(listener),
      setActiveOrganization: orgId => liveEvents.setActiveOrganization(orgId),
    };
  }
}
