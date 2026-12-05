// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { OrgConversationsGateway } from './OrgConversationsData';

/** A renderer-owned boundary that preserves inbox denial details lost by the best-effort loader. */
export class ConversationInboxReadBoundary implements OrgConversationsGateway {
  private denied = false;

  constructor(
    private readonly gateway: OrgConversationsGateway,
    readonly orgId: string,
    readonly readEpoch: number,
  ) {}

  get authorizationDenied(): boolean { return this.denied; }

  directory(org: string): Promise<unknown> { return this.gateway.directory(org); }

  async inbox(org: string): Promise<unknown> {
    try {
      return await this.gateway.inbox(org);
    } catch (cause) {
      if (org === this.orgId && this.isDefinitiveAuthorizationDenial(cause)) this.denied = true;
      throw cause;
    }
  }

  participant(org: string): Promise<unknown> { return this.gateway.participant(org); }

  contactRequests(org: string): Promise<unknown> { return this.gateway.contactRequests(org); }

  memberships(org: string): Promise<unknown> { return this.gateway.memberships(org); }

  invitations(org: string): Promise<unknown> { return this.gateway.invitations(org); }

  private isDefinitiveAuthorizationDenial(cause: unknown): boolean {
    if (cause === null || typeof cause !== 'object') return false;
    const error = cause as { name?: unknown; message?: unknown; status?: unknown; statusCode?: unknown };
    if (error.name === 'OrgMembershipRequiredError') return true;
    const status = error.status ?? error.statusCode;
    if (status === 401 || status === 403 || status === '401' || status === '403') return true;
    if (typeof error.message !== 'string') return false;
    return /(?:Cloud|Server) org messaging request failed \((?:401|403)\)$/.test(error.message)
      || /Could not list Sulla Cloud organizations \((?:401|403)\)$/.test(error.message)
      || /(?:^|:\s*)OrgMembershipRequiredError(?::|\b)/.test(error.message)
      || /You are not a member of the organization(?:\s|$)/.test(error.message);
  }
}
