// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { reactive } from 'vue';
import type { ConversationDiscoveryMembershipFailure } from '../../shared/conversationDiscoveryContract';
import type { ConversationDiscoveryGateway } from './ConversationDiscoveryGateway';
import { DiscoveryCategoryMenu } from './DiscoveryCategoryMenu';
import { DiscoveryDirectoryModel } from './DiscoveryDirectoryModel';
import type { ConversationServerDiscoveryProps, DiscoveryCategoryFilter, DiscoveryCategoryItem } from './components/ConversationServerDiscovery.types';

/**
 * Drives the Discover view and every Join: listed public servers, search, join, invite links, and the
 * locked-composer Join on a public server the viewer opened without being a member. One membership
 * request runs at a time; a successful one hands the server id to the page so it can open it.
 */
export class ConversationDiscoveryController {
  readonly state = reactive({
    loadState: 'loading' as ConversationServerDiscoveryProps['state'], query: '', category: 'featured' as DiscoveryCategoryFilter,
    pendingServerId: null as string | null, inviteBusy: false, message: '', inviteMessage: '', version: 0,
  });
  private latestLoad = 0;

  constructor(
    private readonly gateway: Pick<ConversationDiscoveryGateway, 'discover' | 'join' | 'redeemInvite'>,
    private readonly directory: DiscoveryDirectoryModel = new DiscoveryDirectoryModel(),
    private readonly knownJoined: () => readonly string[] = () => [],
    private readonly categoryMenu: DiscoveryCategoryMenu = new DiscoveryCategoryMenu(),
  ) {}

  props(): ConversationServerDiscoveryProps {
    void this.state.version; // the directory model is a plain class; the version tracks its changes
    return {
      state: this.state.loadState,
      sections: this.directory.sections(this.state.query, this.state.category),
      groups: this.directory.groups(this.state.query, this.state.category),
      heroTiles: this.directory.heroTiles(),
      query: this.state.query,
      category: this.state.category,
      pendingServerId: this.state.pendingServerId,
      inviteBusy: this.state.inviteBusy,
      message: this.state.message,
      inviteMessage: this.state.inviteMessage,
    };
  }

  async load(): Promise<void> {
    const request = ++this.latestLoad;
    this.state.loadState = 'loading';
    this.state.message = '';
    try {
      const rows = await this.gateway.discover();
      if (request !== this.latestLoad) return;
      this.directory.load(rows);
      this.applyKnownMemberships(this.knownJoined());
      this.state.loadState = 'ready';
      this.state.version += 1;
    } catch {
      if (request === this.latestLoad) this.state.loadState = 'error';
    }
  }

  setQuery(query: string): void { this.state.query = query; }

  /** The Discover sidebar's rows, with the selected one marked. */
  categories(): DiscoveryCategoryItem[] { return this.categoryMenu.items(this.state.category); }

  /** Filters locally: the directory already holds every listed server, so a category needs no refetch. */
  setCategory(category: unknown): void { this.state.category = this.categoryMenu.normalize(category); }

  /**
   * Servers the viewer already belongs to (owner, or Cloud's `joined: true` on the rail) show Joined/Open
   * even when the Discover row says otherwise, so an owner is never offered Join on their own server.
   */
  applyKnownMemberships(serverIds: readonly string[]): void {
    let changed = false;
    for (const serverId of serverIds) changed = this.directory.markJoined(serverId) || changed;
    if (changed) this.state.version += 1;
  }

  /** Joins a public server. Returns its id when Cloud confirmed the membership, otherwise null. */
  async join(serverId: string): Promise<string | null> {
    if (this.busy()) return null;
    this.state.pendingServerId = serverId;
    this.state.message = '';
    try {
      const outcome = await this.gateway.join(serverId);
      if (!outcome.ok) {
        this.state.message = this.failure(outcome.reason, 'join');
        return null;
      }
      if (this.directory.markJoined(outcome.serverId)) this.state.version += 1;
      return outcome.serverId;
    } catch {
      this.state.message = this.failure('unavailable', 'join');
      return null;
    } finally {
      this.state.pendingServerId = null;
    }
  }

  /** Redeems a pasted invite link or code. Returns the joined server id, or null. */
  async redeemInvite(input: string): Promise<string | null> {
    if (this.busy()) return null;
    this.state.inviteBusy = true;
    this.state.inviteMessage = '';
    try {
      const outcome = await this.gateway.redeemInvite(input);
      if (!outcome.ok) {
        this.state.inviteMessage = outcome.reason === 'malformed' ? 'That isn\'t a Sulla invite link or code.' : this.failure(outcome.reason, 'invite');
        return null;
      }
      if (this.directory.markJoined(outcome.serverId)) this.state.version += 1;
      return outcome.serverId;
    } catch {
      this.state.inviteMessage = this.failure('unavailable', 'invite');
      return null;
    } finally {
      this.state.inviteBusy = false;
    }
  }

  dispose(): void { this.latestLoad += 1; }

  private busy(): boolean { return this.state.pendingServerId !== null || this.state.inviteBusy; }

  private failure(reason: ConversationDiscoveryMembershipFailure, action: 'join' | 'invite'): string {
    if (reason === 'not_signed_in') return 'Sign in to Sulla Cloud to join servers.';
    if (reason === 'invalid') return action === 'invite' ? 'That invite link isn\'t valid any more.' : 'That server can\'t be joined.';
    return action === 'invite' ? 'Couldn\'t redeem that invite. Try again.' : 'Couldn\'t join that server. Try again.';
  }
}
