// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

// Spec-only fixture for the wired Conversations page specs: a fake Electron main process.

const ME = 'user-me';
const orgServer = { id: 'org-srv', name: 'Acme HQ', visibility: 'organization', orgId: 'org-1', ownerUserId: ME, notificationDefault: 'all' };
const publicServer = { id: 'pub-srv', name: 'Makers', visibility: 'public', ownerUserId: 'someone-else', notificationDefault: 'all' };
// A public server the viewer owns, where Cloud still reports joined:false, lists no members and refuses the read.
const ownedPublicServer = { id: 'own-srv', name: 'Community', visibility: 'public', ownerUserId: ME, notificationDefault: 'all', joined: false };
// Listed in Discover but not joined: it must stay off the rail until the viewer joins it.
const listedServer = { id: 'garden-srv', name: 'Gardeners', visibility: 'public', ownerUserId: 'someone-else', notificationDefault: 'all', discovery: 'listed' };
const textChannel = (id: string, serverId: string) => ({ id, serverId, name: id, kind: 'text', private: false, notificationLevel: 'all' });

/** A fake main process: answers every channel the page reads, records every write, and keeps server-side state. */
export class FakeConversationsMain {
  readonly orgChannels = [textChannel('general', 'org-srv')];
  joined = false;
  gardenJoined = false;
  createdCount = 0;
  profilesSupported = true;
  createOutcome: 'saved' | 'not_supported' = 'saved';
  createdServer: Record<string, unknown> | null = null;
  presenceSupported = true;
  presenceAnswer: unknown = { ok: true, renewIntervalSeconds: 30 };

  answer(channel: string, arg?: unknown): Promise<unknown> {
    switch (channel) {
    case 'org-conversations:organizations': return Promise.resolve([{ orgId: 'org-1', name: 'Acme', memberCount: 2 }]);
    case 'org-conversations:directory': return Promise.resolve({ directory: { people: [{ id: ME, name: 'Ada Owner' }, { id: 'user-bea', name: 'Bea Member' }] } });
    case 'org-conversations:participant': return Promise.resolve({ userId: ME });
    case 'org-conversations:memberships': return Promise.resolve({ memberships: [{ userId: ME, role: 'owner' }, { userId: 'user-bea', role: 'member' }] });
    case 'org-conversations:inbox': return Promise.resolve({ messages: [] });
    case 'org-conversations:contact-requests': return Promise.resolve({ requests: [] });
    case 'org-conversations:invitations': return Promise.resolve({ invitations: [] });
    case 'accounts:profile': return Promise.resolve({ id: ME, displayName: 'Ada Owner' });
    case 'sulla-cloud-connection:get-status': return Promise.resolve({ signedIn: true, channel: { state: 'connected' } });
    // The main process answers the rail with joined public servers only (Cloud's scope=joined).
    case 'conversation-servers:list': return Promise.resolve(arg === 'org-1' ? [orgServer] : [publicServer, ownedPublicServer, ...(this.gardenJoined ? [{ ...listedServer, joined: true }] : []), ...(this.createdServer ? [this.createdServer] : [])]);
    case 'conversation-servers:create':
      this.createdServer = { id: 'new-srv', name: (arg as { name: string }).name, visibility: 'public', ownerUserId: ME, notificationDefault: 'all', joined: true };
      return Promise.resolve({ server: this.createdServer, profile: this.createOutcome });
    case 'conversation-servers:profile-support': return Promise.resolve({ supported: this.profilesSupported });
    case 'conversation-servers:update-profile': return Promise.resolve({ ok: true, profile: { name: 'Community', description: '', agentPolicy: 'free', a2aEnabled: false, discovery: 'unlisted', category: null } });
    case 'conversation-servers:discover': return Promise.resolve([
      { id: listedServer.id, name: listedServer.name, visibility: 'public', discovery: 'listed', joined: this.gardenJoined,
        description: 'Seed swaps and plot plans.', category: 'small_business', agentPolicy: 'mention', a2aEnabled: true, memberCount: 214, onlineCount: 11 },
      // An older-Cloud row: no profile fields and no presence answer.
      { id: 'bots-srv', name: 'Bot Garage', visibility: 'public', discovery: 'listed', joined: false, category: 'agents_a2a' },
    ]);
    case 'conversation-servers:presence-heartbeat': return Promise.resolve(this.presenceSupported ? this.presenceAnswer : undefined);
    case 'conversation-servers:presence-release': return Promise.resolve({ ok: true, renewIntervalSeconds: null });
    case 'conversation-servers:channels': return Promise.resolve(arg === 'org-srv' ? [...this.orgChannels] : [textChannel('lobby', 'pub-srv')]);
    case 'conversation-servers:members': return Promise.resolve(arg === 'pub-srv' && this.joined ? [{ userId: ME, role: 'member' }] : []);
    case 'conversation-servers:channel-agents': return Promise.resolve([]);
    case 'conversation-servers:channel-preference': return Promise.resolve({ level: 'all', preference: null, channelOverride: null });
    case 'conversation-servers:unread': return Promise.resolve({ channels: [] });
    case 'conversation-servers:capabilities': return Promise.resolve({ conversationChannelThreads: false, conversationChannelReactions: false, conversationChannelPins: false });
    case 'conversation-servers:messages-full': return Promise.resolve({ messages: [], hasMore: false, nextBefore: null, latestSeq: 0 });
    // Cloud refuses a non-member's public channel read; the page must offer Join instead of an error.
    case 'conversation-servers:messages': return this.joined && (arg as { serverId?: string } | undefined)?.serverId !== 'own-srv' ? Promise.resolve({ messages: [], hasMore: false }) : Promise.reject(new Error('Conversation server request failed (403)'));
    case 'conversation-servers:join': if (arg === listedServer.id) this.gardenJoined = true; else this.joined = true; return Promise.resolve({ ok: true, serverId: arg });
    case 'conversation-servers:create-channel': return this.createChannel(arg as { serverId: string; name: string; kind: string; private: boolean });
    default: return Promise.resolve(undefined);
    }
  }

  private async createChannel(input: { serverId: string; name: string; kind: string; private: boolean }): Promise<unknown> {
    this.createdCount += 1;
    // Held open briefly so a second click lands while the first create is still in flight.
    await new Promise(resolve => setTimeout(resolve, 5));
    const created = { id: `${ input.name }-id`, serverId: input.serverId, name: input.name, kind: input.kind, private: input.private, memberUserIds: [ME] };
    this.orgChannels.push({ ...textChannel(created.id, created.serverId), name: created.name });
    return created;
  }
}
