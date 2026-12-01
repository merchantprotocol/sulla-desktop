// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { cloudRequest } from './cloudFetch';
import { A2A_DEVICE_HEADER } from '../../shared/conversationServerA2a';
import type {
  AgentDirectoryEntry,
  AgentDmMessagesPage,
  AgentDmPostRequest,
  AgentDmPostResult,
  AgentDmRef,
  AgentDmSummary,
  ConversationA2aMessage,
} from '../../shared/conversationServerA2a';
import { A2aCloudError } from '../ConversationServersCloudClient';
import { AgentDmCloudError, AgentDmHttpErrorMapper } from './AgentDmCloudError';

type CloudRequester = typeof cloudRequest;
type DeviceIdReader = () => Promise<string>;
type Delay = (milliseconds: number) => Promise<void>;

/**
 * Org agent directory and agent-DM routes (AGENT-DMS-CONTRACT routes 1-4) over the brokered Cloud
 * request path. Every request carries the Desktop device id so Workers can verify sender ownership.
 */
export class ConversationAgentDmsCloudClient {
  private static readonly RETRY_DELAYS_MS = [150, 300];
  private readonly loggedCauses = new Set<string>();

  constructor(
    private readonly cloud: CloudRequester = (...args) => new LazyAgentDmCloudRequester().request(...args),
    private readonly deviceId: DeviceIdReader = async() => (await import('../deviceIdentity')).getDesktopDeviceId(),
    private readonly delay: Delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)),
    private readonly logger: Pick<Console, 'warn'> = console,
    private readonly errors: AgentDmHttpErrorMapper = new AgentDmHttpErrorMapper(),
  ) {}

  /** Route 1: active agents of current members, in one org or (without orgId) every org the caller belongs to. */
  async listDirectory(orgId?: string): Promise<AgentDirectoryEntry[]> {
    const normalizedOrgId = orgId?.trim();
    const query = normalizedOrgId ? `?${ new URLSearchParams({ orgId: normalizedOrgId }) }` : '';
    const body = await this.getJson(`/conversation-servers/agents${ query }`);
    return Array.isArray(body.agents) ? (body.agents as unknown[]).filter(this.isDirectoryEntry) : [];
  }

  /** Route 3: DMs where the caller owns one of the two registrations. */
  async listDms(): Promise<AgentDmSummary[]> {
    const body = await this.getJson('/conversation-servers/agent-dms');
    return Array.isArray(body.dms) ? (body.dms as unknown[]).filter(this.isDmSummary) : [];
  }

  /** Route 4: ascending messages (roots and replies) after a cursor. */
  async dmMessages(dmId: string, options: { after?: number; limit?: number } = {}): Promise<AgentDmMessagesPage> {
    const query = new URLSearchParams({ limit: String(Math.min(100, Math.max(1, Math.floor(options.limit ?? 50)))), includeReplies: '1' });
    if (options.after !== undefined) query.set('after', String(options.after));
    const body = await this.getJson(`/conversation-servers/agent-dms/${ encodeURIComponent(dmId) }/messages?${ query }`);
    return {
      messages: Array.isArray(body.messages) ? (body.messages as unknown[]).filter(this.isMessage) as ConversationA2aMessage[] : [],
      hasMore: body.hasMore === true,
      latestSeq: typeof body.latestSeq === 'number' ? body.latestSeq : 0,
    };
  }

  /**
   * Route 2. Posts the same immutable body (same clientMessageId) at most three times; Cloud dedupes on
   * (author, clientMessageId), so a retry after a lost response replays instead of delivering twice.
   */
  async postDm(request: AgentDmPostRequest): Promise<AgentDmPostResult> {
    const body = {
      agentId: request.senderAgentId,
      recipientAgentId: request.recipientAgentId,
      body: request.body,
      clientMessageId: request.clientMessageId,
      ...(request.threadRootId ? { threadRootId: request.threadRootId } : {}),
    };
    const delays = ConversationAgentDmsCloudClient.RETRY_DELAYS_MS;
    let unknownOutcomeReason: string | undefined;

    for (let attempt = 0; attempt <= delays.length; attempt++) {
      const canRetry = attempt < delays.length;
      try {
        const response = await this.requestRaw('POST', '/conversation-servers/agent-dms/messages', body);
        if (response.ok) {
          const payload = await this.errors.readObject(response);
          const dm = this.dmRef(payload.dm);
          if (this.isMessage(payload.message) && dm) {
            return { ok: true, message: payload.message as ConversationA2aMessage, dm, replayed: payload.replayed === true };
          }
          unknownOutcomeReason = `Cloud returned an invalid success response (HTTP ${ response.status })`;
          if (canRetry) { await this.delay(delays[attempt]); continue }
          return this.unknownResult(request.clientMessageId, unknownOutcomeReason, response.status);
        }
        const failure = await this.errors.map(response);
        if (failure.code === 'cloud_unreachable') {
          unknownOutcomeReason = this.errors.unknownReasonFor(failure);
          if (canRetry) { await this.delay(delays[attempt]); continue }
          return this.unknownResult(request.clientMessageId, unknownOutcomeReason, failure.httpStatus);
        }
        if (unknownOutcomeReason) return this.unknownResult(request.clientMessageId, this.errors.unknownReasonFor(failure), failure.httpStatus);
        return {
          ok: false,
          code: failure.code,
          ...(failure.httpStatus !== undefined ? { httpStatus: failure.httpStatus } : {}),
          ...(failure.maxHops !== undefined ? { maxHops: failure.maxHops } : {}),
          retriable: failure.retriable,
        };
      } catch (error) {
        this.logCauseOnce(error);
        unknownOutcomeReason = this.isNotSignedIn(error) ? 'the Cloud session expired before a response was confirmed' : 'Cloud connection failed';
        if (canRetry) { await this.delay(delays[attempt]); continue }
        return this.unknownResult(request.clientMessageId, unknownOutcomeReason);
      }
    }
    return this.unknownResult(request.clientMessageId, unknownOutcomeReason ?? 'Cloud connection failed');
  }

  private async getJson(path: string): Promise<Record<string, unknown>> {
    try {
      const response = await this.requestRaw('GET', path);
      if (!response.ok) throw await this.errors.map(response);
      return await this.errors.readObject(response);
    } catch (error) {
      if (error instanceof AgentDmCloudError) throw error;
      this.logCauseOnce(error);
      if (this.isNotSignedIn(error)) throw new AgentDmCloudError('session_expired', undefined, undefined, false, error);
      throw new AgentDmCloudError('cloud_unreachable', undefined, undefined, true, error);
    }
  }

  private async requestRaw(method: 'GET' | 'POST', path: string, body?: unknown): Promise<Response> {
    const deviceId = await this.deviceId();
    return this.cloud(method, path, {
      headers: {
        accept: 'application/json',
        [A2A_DEVICE_HEADER]: deviceId,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  private unknownResult(clientMessageId: string, reason: string, httpStatus?: number): AgentDmPostResult {
    return {
      ok: false,
      code: 'cloud_unreachable',
      ...(httpStatus !== undefined ? { httpStatus } : {}),
      retriable: true,
      clientMessageId,
      outcome: 'unknown',
      reason,
    };
  }

  private dmRef(value: unknown): AgentDmRef | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const dm = value as Record<string, unknown>;
    return typeof dm.dmId === 'string' && dm.dmId && typeof dm.orgId === 'string' && dm.orgId
      ? { dmId: dm.dmId, orgId: dm.orgId }
      : null;
  }

  private isMessage(value: unknown): boolean {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const message = value as Record<string, unknown>;
    return typeof message.id === 'string' && typeof message.seq === 'number';
  }

  private isDirectoryEntry(value: unknown): value is AgentDirectoryEntry {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const entry = value as Record<string, unknown>;
    return typeof entry.registrationId === 'string' && typeof entry.orgId === 'string' && typeof entry.displayName === 'string';
  }

  private isDmSummary(value: unknown): value is AgentDmSummary {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const dm = value as Record<string, unknown>;
    return typeof dm.dmId === 'string' && typeof dm.orgId === 'string' && Array.isArray(dm.agents) && typeof dm.latestSeq === 'number';
  }

  private isNotSignedIn(error: unknown): boolean {
    return error instanceof Error && /not signed in to sulla cloud/i.test(error.message);
  }

  private logCauseOnce(error: unknown): void {
    const cause = A2aCloudError.describeCause(error);
    const key = JSON.stringify(cause);
    if (this.loggedCauses.has(key)) return;
    this.loggedCauses.add(key);
    this.logger.warn(`[ConversationAgentDmsCloudClient] Agent DM Cloud request cause: ${ cause.name }: ${ cause.message }`);
  }
}

/** Loads cloudFetch on demand so importing this client never eagerly loads the Cloud transport. */
class LazyAgentDmCloudRequester {
  async request(...args: Parameters<typeof cloudRequest>): Promise<Response> {
    return (await import('./cloudFetch')).cloudRequest(...args);
  }
}
