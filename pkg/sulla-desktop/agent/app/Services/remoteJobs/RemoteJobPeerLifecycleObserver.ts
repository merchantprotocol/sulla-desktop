// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { MacLink, MacLinkEvent } from '../../../../main/macLink/MacLinkContract';
import { MacLinkPort } from './MacLinkPort';
import type { AgentJobRemoteLinkRepository, RemoteJobLinkState } from '../../Repositories/AgentJobRemoteLinkRepository';
import type { RemoteJobStopHandler } from './RemoteJobStopHandler';
import { RemoteJobPeerGrant } from './RemoteJobPeerGrant';

/** Mirrors authenticated link liveness into job links and stops remote-owned work on revocation. */
export class RemoteJobPeerLifecycleObserver {
  private unsubscribe?: () => void;
  private activeLink?: MacLink;

  constructor(
    private readonly links: Pick<AgentJobRemoteLinkRepository, 'setLinkState'>,
    private readonly stops: Pick<RemoteJobStopHandler, 'peerRevoked' | 'peerGrantRevoked' | 'revokeStaleBindings'>,
    private readonly linkSource: MacLink | (() => MacLink) = () => MacLinkPort.instance(),
    private readonly peerGrant: Pick<RemoteJobPeerGrant, 'allowsJobs'> = new RemoteJobPeerGrant(linkSource),
  ) {}

  start(): void {
    const link = this.link();
    if (this.activeLink !== link) {
      this.unsubscribe?.();
      this.activeLink = link;
      this.unsubscribe = link.on(event => {
        void this.handle(event).catch(error => console.warn('[RemoteJobPeerLifecycleObserver] peer event handling failed:', error));
      });
    }
    for (const peer of link.peers()) {
      void this.links.setLinkState(peer.deviceId, this.state(peer.route)).catch(error => {
        console.warn(`[RemoteJobPeerLifecycleObserver] could not refresh route for ${ peer.deviceId }:`, error);
      });
    }
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.activeLink = undefined;
  }

  private async handle(event: MacLinkEvent): Promise<void> {
    if (event.type === 'peer-added' || event.type === 'peer-updated') {
      await this.stops.revokeStaleBindings(event.peer.deviceId);
      await this.links.setLinkState(event.peer.deviceId, this.state(event.peer.route));
      if (!this.peerGrant.allowsJobs(event.peer.deviceId)) await this.stops.peerGrantRevoked(event.peer.deviceId);
      return;
    }
    if (event.type === 'route-changed') {
      await this.links.setLinkState(event.deviceId, this.state(event.to));
      return;
    }
    if (event.type !== 'peer-revoked') return;
    try { await this.links.setLinkState(event.deviceId, 'down'); }
    finally { await this.stops.peerRevoked(event.deviceId); }
  }

  private state(route: string): RemoteJobLinkState {
    return route === 'direct' || route === 'cloud' ? route : 'down';
  }

  private link(): MacLink {
    return typeof this.linkSource === 'function' ? this.linkSource() : this.linkSource;
  }
}
