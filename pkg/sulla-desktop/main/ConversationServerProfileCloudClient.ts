// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { cloudRequest } from './cloud/cloudFetch';
import { A2A_DEVICE_HEADER } from '../shared/conversationServerA2a';
import {
  ConversationServerProfileRules,
  type ConversationServerCreateResult,
  type ConversationServerProfileUpdateInput,
  type ConversationServerProfileUpdateResult,
  type CreateConversationServerProfileInput,
} from '../shared/conversationServerProfileContract';

type CloudRequester = typeof cloudRequest;
type DeviceIdReader = () => Promise<string>;

/**
 * Creates servers and edits their profile (description, category, who can find it, agent policy, A2A) over the
 * brokered Cloud path. Cloud advertises support with `conversationServerProfiles: true` on its server list
 * (sulla-workers #434). Without it, create sends only name and visibility, and nothing is reported as saved
 * unless Cloud's response echoes the value back.
 */
export class ConversationServerProfileCloudClient {
  private supportConfirmed = false;

  constructor(
    private readonly cloud: CloudRequester = (...args) => new LazyProfileCloudRequester().request(...args),
    private readonly deviceId: DeviceIdReader = async() => (await import('./deviceIdentity')).getDesktopDeviceId(),
    private readonly rules: ConversationServerProfileRules = new ConversationServerProfileRules(),
  ) {}

  /** Whether the deployed Cloud stores server profiles. A positive answer is cached; a negative one is re-checked. */
  async supportsProfiles(): Promise<boolean> {
    if (this.supportConfirmed) return true;
    try {
      const response = await this.requestRaw('GET', '/conversation-servers?scope=joined');
      if (!response.ok) return false;
      const body = await this.readObject(response);
      this.supportConfirmed = body.conversationServerProfiles === true;
    } catch {
      return false;
    }
    return this.supportConfirmed;
  }

  async create(input: CreateConversationServerProfileInput): Promise<ConversationServerCreateResult> {
    const request = this.rules.parseCreate(input);
    if (!request) throw new Error('Check the server details and try again.');
    if (request.visibility === 'organization') {
      return { server: await this.post({ name: request.name, visibility: 'organization', orgId: request.orgId }), profile: 'not_applicable' };
    }
    const { name, visibility, ...profile } = request;
    if (!(await this.supportsProfiles())) {
      return { server: await this.post({ name, visibility }), profile: 'not_supported' };
    }
    const server = await this.post({ name, visibility, ...profile });
    return { server, profile: this.rules.confirms(this.rules.readProfile(server), profile) ? 'saved' : 'unconfirmed' };
  }

  async update(input: ConversationServerProfileUpdateInput): Promise<ConversationServerProfileUpdateResult> {
    const request = this.rules.parseUpdate(input);
    if (!request) return { ok: false, code: 'invalid' };
    if (!(await this.supportsProfiles())) return { ok: false, code: 'unsupported' };
    let response: Response;
    try {
      response = await this.requestRaw('PATCH', `/conversation-servers/${ encodeURIComponent(request.serverId) }`, request.changes);
    } catch (error) {
      return { ok: false, code: this.isNotSignedIn(error) ? 'session_expired' : 'unavailable' };
    }
    if (!response.ok) return { ok: false, code: this.failureFor(response.status) };
    const profile = this.rules.readProfile(await this.readObject(response));
    return profile && this.rules.confirms(profile, request.changes) ? { ok: true, profile } : { ok: false, code: 'unconfirmed' };
  }

  private async post(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const response = await this.requestRaw('POST', '/conversation-servers', body);
    if (response.status === 400) throw new Error('Sulla Cloud rejected these server details.');
    if (!response.ok) throw new Error(`Conversation servers unavailable (${ response.status })`);
    return this.readObject(response);
  }

  private failureFor(status: number): Exclude<ConversationServerProfileUpdateResult, { ok: true }>['code'] {
    switch (status) {
    case 400: return 'invalid';
    case 401: return 'session_expired';
    case 403: return 'forbidden';
    case 404: return 'not_found';
    default: return 'unavailable';
    }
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
