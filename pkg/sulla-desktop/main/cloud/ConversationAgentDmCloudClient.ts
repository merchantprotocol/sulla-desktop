// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { cloudRequest } from './cloudFetch';
import { A2A_DEVICE_HEADER } from '../../shared/conversationServerA2a';
import type { AgentDmMessage, AgentDmMessagePage, AgentDmParticipant, AgentDmSummary } from '../../shared/conversationAgentDm';

type CloudRequester = typeof cloudRequest;
type DeviceIdReader = () => Promise<string>;

/** Reads agent DMs (contract routes 3 and 4) over the brokered Cloud path; credentials stay in cloudRequest. */
export class ConversationAgentDmCloudClient {
  constructor(
    private readonly cloud: CloudRequester = (...args) => new LazyAgentDmCloudRequester().request(...args),
    private readonly deviceId: DeviceIdReader = async() => (await import('../deviceIdentity')).getDesktopDeviceId(),
  ) {}

  /** DMs where the caller owns one of the two registrations. */
  async listDms(): Promise<AgentDmSummary[]> {
    const body = await this.get('/conversation-servers/agent-dms');
    if (!Array.isArray(body.dms)) throw new Error('Cloud returned an invalid agent DM list');
    return body.dms.map(item => this.dmSummary(item));
  }

  async listMessagesAfter(dmId: string, after: number, limit: number): Promise<AgentDmMessagePage> {
    if (!dmId) throw new Error('Agent DM id is required');
    if (!Number.isSafeInteger(after) || after < 0) throw new Error('Agent DM cursor must be a non-negative integer');
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('Agent DM page limit must be between 1 and 100');
    const query = new URLSearchParams({ after: String(after), limit: String(limit), includeReplies: '1' });
    const body = await this.get(`/conversation-servers/agent-dms/${ encodeURIComponent(dmId) }/messages?${ query }`);
    if (!Array.isArray(body.messages) || typeof body.hasMore !== 'boolean' || !this.isSeq(body.latestSeq)) {
      throw new Error('Cloud returned an invalid agent DM message page');
    }
    return {
      messages: body.messages.filter((item): item is AgentDmMessage => !!item && typeof item === 'object' && !Array.isArray(item)),
      hasMore: body.hasMore,
      latestSeq: body.latestSeq as number,
    };
  }

  private dmSummary(value: unknown): AgentDmSummary {
    const row = this.record(value, 'Cloud returned an invalid agent DM');
    if (!this.isId(row.dmId) || !this.isId(row.orgId) || !this.isSeq(row.latestSeq) || !Array.isArray(row.agents)) {
      throw new Error('Cloud returned an invalid agent DM');
    }
    return {
      dmId: row.dmId,
      orgId: row.orgId,
      latestSeq: row.latestSeq as number,
      agents: row.agents.map(agent => this.record(agent, 'Cloud returned an invalid agent DM participant') as unknown as AgentDmParticipant),
    };
  }

  private async get(path: string): Promise<Record<string, unknown>> {
    const deviceId = await this.deviceId();
    const response = await this.cloud('GET', path, { headers: { accept: 'application/json', [A2A_DEVICE_HEADER]: deviceId } });
    if (!response.ok) throw new Error(`Agent DMs unavailable (${ response.status })`);
    const value: unknown = await response.json().catch(() => null);
    return this.record(value, 'Cloud returned an invalid agent DM response');
  }

  private record(value: unknown, error: string): Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(error);
    return value as Record<string, unknown>;
  }

  private isId(value: unknown): value is string {
    return typeof value === 'string' && !!value.trim() && value.length <= 256;
  }

  private isSeq(value: unknown): boolean {
    return Number.isSafeInteger(value) && Number(value) >= 0;
  }
}

/** Loads cloudFetch on demand so importing the DM client never eagerly loads the Cloud transport. */
class LazyAgentDmCloudRequester {
  async request(...args: Parameters<typeof cloudRequest>): Promise<Response> {
    return (await import('./cloudFetch')).cloudRequest(...args);
  }
}
