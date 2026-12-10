// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { BrokerExecuteRequest, BrokerExecuteResponse } from '../contracts.js';

const SULLA_CLOUD_INTEGRATION = 'sulla-cloud';

/** The signed-in owner's Cloud session as the vault holds it. */
export interface AgentMailboxCloudSession {
  /** Account id of the active Sulla Cloud session, or null when signed out. */
  activeAccountId(): Promise<string | null>;
  /** A fresh access token for `request`, bound to its signed credential scope. */
  accessToken(request: BrokerExecuteRequest): Promise<{ credential: string; item: unknown }>;
}

/** Outbound HTTP and audit, provided by the local authority. */
export interface AgentMailboxCloudEgress {
  send(request: BrokerExecuteRequest, target: URL, headers: Record<string, string>, secrets: string[]): Promise<BrokerExecuteResponse>;
  audit(request: BrokerExecuteRequest, item: unknown): Promise<void>;
}

export type AgentMailboxLaneFailure = (code: string, status: number, message: string) => Error;

/**
 * Agent mail on the owner's own Sulla Cloud session. The vault refreshes the
 * session and injects its Bearer here, so the token never leaves the vault.
 * Route and method support belongs to Sulla Cloud, not a local broker catalog.
 */
export class AgentMailboxCloudLane {
  constructor(
    private readonly host: string,
    private readonly session: AgentMailboxCloudSession,
    private readonly egress: AgentMailboxCloudEgress,
    private readonly fail: AgentMailboxLaneFailure,
  ) {}

  static handles(operation: string): boolean {
    return operation.startsWith('sulla-cloud.agent-mailboxes.');
  }

  async execute(input: BrokerExecuteRequest): Promise<BrokerExecuteResponse> {
    const target = this.target(input.url);
    if (input.ref.integrationId !== SULLA_CLOUD_INTEGRATION || !input.ref.accountId) {
      throw this.fail('credential_field_missing', 404, 'Sulla Cloud session reference is unavailable');
    }
    const active = await this.session.activeAccountId();
    if (!active || active !== input.ref.accountId) {
      throw this.fail('credential_field_missing', 404, 'Sulla Cloud session is unavailable; sign in again');
    }
    const { credential, item } = await this.session.accessToken(input);
    const headers: Record<string, string> = Object.fromEntries(Object.entries(input.headers ?? {})
      .filter(([name, value]) => name.toLowerCase() !== 'authorization' && typeof value === 'string'));
    headers.authorization = `Bearer ${ credential }`;
    const request = input.bodyEncoding === 'base64' && typeof input.body === 'string'
      ? { ...input, body: Buffer.from(input.body, 'base64') }
      : input;
    const result = await this.egress.send(request, target, headers, [credential, headers.authorization]);
    await this.egress.audit(input, item);
    return result;
  }

  private target(raw: string): URL {
    let target: URL;
    try { target = new URL(raw) } catch {
      throw this.fail('invalid_operation', 400, 'Agent mailbox request URL is invalid');
    }
    if (target.protocol !== 'https:' || target.hostname !== this.host || target.port || target.username || target.password || target.hash) {
      throw this.fail('destination_denied', 403, 'Agent mailbox requests must go to Sulla Cloud');
    }
    return target;
  }
}
