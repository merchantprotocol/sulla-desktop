// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { cloudRequest } from './cloud/cloudFetch';
import { ConversationServerIdRule } from '../shared/conversationDiscoveryContract';
import {
  ConversationServerPresenceLeaseRule,
  type ConversationServerPresenceOutcome,
} from '../shared/conversationServerPresenceContract';

type CloudRequester = typeof cloudRequest;

/**
 * Sends a server's foreground presence lease to Cloud (sulla-workers CLOUD-3) over the brokered request
 * path; credentials never leave cloudRequest. Every failure is mapped to a reason, never thrown, so an
 * older Cloud without the presence route costs the user nothing but a missing online count.
 */
export class ConversationServerPresenceClient {
  constructor(
    private readonly cloud: CloudRequester = (...args) => new LazyCloudRequester().request(...args),
    private readonly serverIds: ConversationServerIdRule = new ConversationServerIdRule(),
    private readonly leases: ConversationServerPresenceLeaseRule = new ConversationServerPresenceLeaseRule(),
  ) {}

  /** PUT /conversation-servers/:serverId/presence {leaseId}: starts or renews this window's lease. */
  async heartbeat(serverId: unknown, leaseId: unknown): Promise<ConversationServerPresenceOutcome> {
    if (!this.serverIds.accepts(serverId) || !this.leases.accepts(leaseId)) return { ok: false, reason: 'invalid' };
    try {
      const response = await this.cloud('PUT', this.path(serverId), {
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body:    JSON.stringify({ leaseId }),
      });
      if (!response.ok) return { ok: false, reason: this.failure(response.status) };
      const body: unknown = await response.json().catch(() => ({}));
      return { ok: true, renewIntervalSeconds: this.renewInterval(body) };
    } catch (error) {
      return { ok: false, reason: this.isNotSignedIn(error) ? 'signed_out' : 'unavailable' };
    }
  }

  /** DELETE /conversation-servers/:serverId/presence?leaseId=: best-effort release of this window's lease only. */
  async release(serverId: unknown, leaseId: unknown): Promise<ConversationServerPresenceOutcome> {
    if (!this.serverIds.accepts(serverId) || !this.leases.accepts(leaseId)) return { ok: false, reason: 'invalid' };
    try {
      const response = await this.cloud('DELETE', `${ this.path(serverId) }?leaseId=${ encodeURIComponent(leaseId) }`, { headers: { accept: 'application/json' } });
      return response.ok ? { ok: true, renewIntervalSeconds: null } : { ok: false, reason: this.failure(response.status) };
    } catch (error) {
      return { ok: false, reason: this.isNotSignedIn(error) ? 'signed_out' : 'unavailable' };
    }
  }

  private path(serverId: string): string {
    return `/conversation-servers/${ encodeURIComponent(serverId) }/presence`;
  }

  private failure(status: number): Exclude<ConversationServerPresenceOutcome, { ok: true }>['reason'] {
    if (status === 401) return 'signed_out';
    if (status === 403) return 'forbidden';
    // 404 (and 405 from a router without the route) is what an older Cloud answers; 400 means it disagrees on the body.
    if (status === 404 || status === 405 || status === 400) return 'unsupported';
    return 'unavailable';
  }

  private renewInterval(body: unknown): number | null {
    const value = body && typeof body === 'object' ? (body as Record<string, unknown>).renewIntervalSeconds : undefined;
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
  }

  private isNotSignedIn(error: unknown): boolean {
    return error instanceof Error && /not signed in to sulla cloud/i.test(error.message);
  }
}

/** Loads cloudFetch on demand to keep IPC imports from eagerly loading the Cloud transport. */
class LazyCloudRequester {
  async request(...args: Parameters<typeof cloudRequest>): Promise<Response> {
    return (await import('./cloud/cloudFetch')).cloudRequest(...args);
  }
}
