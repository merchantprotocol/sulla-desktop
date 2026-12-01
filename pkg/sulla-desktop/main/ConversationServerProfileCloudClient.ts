// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { cloudRequest } from './cloud/cloudFetch';
import { A2A_DEVICE_HEADER } from '../shared/conversationServerA2a';
import {
  ConversationServerProfileRules,
  type ConversationServerCreateResult,
  type ConversationServerProfileUpdateInput,
  type ConversationServerProfileSupportStatus,
  type ConversationServerProfileUpdateResult,
  type CreateConversationServerProfileInput,
} from '../shared/conversationServerProfileContract';
import { ConversationServerProfileCloudErrors } from './ConversationServerProfileCloudErrors';

type CloudRequester = typeof cloudRequest;
type DeviceIdReader = () => Promise<string>;

/**
 * Creates servers and edits their profile (description, category, who can find it, agent policy, A2A) over the
 * brokered Cloud path. Cloud advertises support with `conversationServerProfiles: true` on its server list
 * (sulla-workers #434). Only a 200 list without that flag means "no profiles"; a probe that fails (network,
 * timeout, 401, 5xx) aborts a public create before anything is POSTed, so no server is made with silently
 * dropped settings. Nothing is reported as saved unless Cloud's response echoes the value back.
 */
export class ConversationServerProfileCloudClient {
  static readonly UNREACHABLE_CREATE = 'Sulla Cloud is unreachable. Nothing was created.';
  private supportConfirmed = false;

  constructor(
    private readonly cloud: CloudRequester = (...args) => new LazyProfileCloudRequester().request(...args),
    private readonly deviceId: DeviceIdReader = async() => (await import('./deviceIdentity')).getDesktopDeviceId(),
    private readonly rules: ConversationServerProfileRules = new ConversationServerProfileRules(),
    private readonly errors: ConversationServerProfileCloudErrors = new ConversationServerProfileCloudErrors(),
  ) {}

  /** Whether the deployed Cloud stores server profiles. A positive answer is cached; anything else is re-checked. */
  async profileSupport(): Promise<ConversationServerProfileSupportStatus> {
    if (this.supportConfirmed) return 'supported';
    let response: Response;
    try {
      response = await this.requestRaw('GET', '/conversation-servers?scope=joined');
    } catch {
      return 'unreachable';
    }
    if (response.status !== 200) return 'unreachable';
    const body = await this.readObject(response);
    this.supportConfirmed = body.conversationServerProfiles === true;
    return this.supportConfirmed ? 'supported' : 'unsupported';
  }

  async supportsProfiles(): Promise<boolean> {
    return (await this.profileSupport()) === 'supported';
  }

  async create(input: CreateConversationServerProfileInput): Promise<ConversationServerCreateResult> {
    const request = this.rules.parseCreate(input);
    if (!request) throw new Error('Check the server details and try again.');
    if (request.visibility === 'organization') {
      return { server: await this.post({ name: request.name, visibility: 'organization', orgId: request.orgId }), profile: 'not_applicable' };
    }
    const { name, visibility, ...profile } = request;
    const support = await this.profileSupport();
    if (support === 'unreachable') throw new Error(ConversationServerProfileCloudClient.UNREACHABLE_CREATE);
    if (support === 'unsupported') {
      return { server: await this.post({ name, visibility }), profile: 'not_supported' };
    }
    const server = await this.post({ name, visibility, ...profile });
    return { server, profile: this.rules.confirms(this.rules.readProfile(server), profile) ? 'saved' : 'unconfirmed' };
  }

  async update(input: ConversationServerProfileUpdateInput): Promise<ConversationServerProfileUpdateResult> {
    const request = this.rules.parseUpdate(input);
    if (!request) return { ok: false, code: 'invalid' };
    const support = await this.profileSupport();
    if (support !== 'supported') return { ok: false, code: support === 'unsupported' ? 'unsupported' : 'unavailable' };
    let response: Response;
    try {
      response = await this.requestRaw('PATCH', `/conversation-servers/${ encodeURIComponent(request.serverId) }`, request.changes);
    } catch (error) {
      return { ok: false, code: this.isNotSignedIn(error) ? 'session_expired' : 'unavailable' };
    }
    if (!response.ok) {
      const body = await this.readObject(response);
      return { ok: false, code: this.errors.updateFailure(response.status, body.error, request.changes.discovery !== undefined) };
    }
    const profile = this.rules.readProfile(await this.readObject(response));
    return profile && this.rules.confirms(profile, request.changes) ? { ok: true, profile } : { ok: false, code: 'unconfirmed' };
  }

  private async post(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const response = await this.requestRaw('POST', '/conversation-servers', body);
    if (!response.ok) {
      const { error } = await this.readObject(response);
      throw new Error(this.errors.createMessage(response.status, error));
    }
    return this.readObject(response);
  }

  private async requestRaw(method: string, path: string, body?: unknown): Promise<Response> {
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

  private isNotSignedIn(error: unknown): boolean {
    return error instanceof Error && /not signed in to sulla cloud/i.test(error.message);
  }

  private async readObject(response: Response): Promise<Record<string, unknown>> {
    const value: unknown = await response.json().catch(() => ({}));
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  }
}

/** Loads cloudFetch on demand so importing this client never eagerly loads the Cloud transport. */
class LazyProfileCloudRequester {
  async request(...args: Parameters<typeof cloudRequest>): Promise<Response> {
    return (await import('./cloud/cloudFetch')).cloudRequest(...args);
  }
}
