// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { randomBytes } from 'node:crypto';

import { Agent, fetch as undiciFetch } from 'undici';

import type { SyntheticServiceIdentities } from './TestVaultInstance.js';

/** Creates/unlocks the empty test vault and adds its only provider item through the public API. */
export class TestVaultSetupApi {
  private readonly agent: Agent;
  private identities?: SyntheticServiceIdentities;
  private cookie = '';
  private csrfToken = '';
  private password = '';

  constructor(private readonly origin: string, vaultCertificate: Buffer) {
    // Keep setup's short-lived TLS connections separate from the agent used by
    // telemetry; closing setup must not break the later metrics sampler.
    this.agent = new Agent({ connect: { ca: vaultCertificate } });
  }

  async createUserAndCredential(identities: SyntheticServiceIdentities, credentialValue = 'synthetic-load-api-key'): Promise<string> {
    this.identities = identities;
    const control = this.serviceHeaders('sulla-desktop-control', identities.control);
    const session = (await this.request('/v1/human/session', {
      method: 'POST', headers: control, body: '{}',
    })).body;
    const grantUrl = new URL(session.url as string);
    const grant = new URLSearchParams(grantUrl.hash.slice(1));
    const csrf = String(session.csrf);
    const exchangeResponse = await this.request('/v1/human/session/exchange', {
      method: 'POST',
      headers: { ...control, origin: this.origin },
      body: JSON.stringify({ grant: grant.get('grant'), csrf }),
    });
    const exchange = exchangeResponse.body;
    this.cookie = exchangeResponse.cookie ?? '';
    if (!this.cookie) throw new Error('Synthetic vault session exchange did not set a cookie');
    this.csrfToken = String(exchange.csrf);
    this.password = randomBytes(24).toString('base64url');
    const unlockedResponse = await this.request('/v1/human/unlock', {
      method: 'POST',
      headers: this.humanHeaders(),
      body: JSON.stringify({ password: this.password }),
    });
    this.csrfToken = String(unlockedResponse.body.csrf ?? this.csrfToken);

    const status = (await this.request('/v1/desktop/status', { method: 'GET', headers: control })).body;
    const principalId = String(status.principalId ?? '');
    if (!principalId) throw new Error('Synthetic vault did not return the unlocked test principal');
    await this.upsertCredential(credentialValue);
    await this.changeCredentialPolicy(true);
    return principalId;
  }

  async rotateCredential(value: string): Promise<void> {
    await this.upsertCredential(value);
    await this.changeCredentialPolicy(true);
  }

  async createSyntheticWebsiteLogin(password: string): Promise<void> {
    const identities = this.identities;
    if (!identities || !password) throw new Error('Synthetic website login is missing its test identity or value');
    await this.request('/v1/broker/integrations/website/desktop-account', {
      method: 'PUT',
      headers: this.serviceHeaders('sulla-desktop-approval', identities.approval),
      body: JSON.stringify({
        accountId: 'synthetic-website',
        label: 'Synthetic website login',
        connected: true,
        values: {
          website_url: 'https://example.test/sign-in',
          username: 'load-harness-user',
          password,
          agents: JSON.stringify(['load-harness-agent']),
          llm_access: 'autofill',
        },
      }),
    });
  }

  async revokeCredential(): Promise<void> {
    const item = await this.currentCredentialItem();
    await this.request(`/v1/human/items/${ encodeURIComponent(item.id) }?revision=${ item.revision }`, {
      method: 'DELETE', headers: this.humanHeaders(),
    });
  }

  async changeCredentialPolicy(allowed: boolean): Promise<void> {
    const humanHeaders = this.humanHeaders();
    const item = await this.currentCredentialItem();
    const revealed = await this.request(`/v1/human/items/${ encodeURIComponent(item.id) }/reveal`, {
      method: 'POST', headers: humanHeaders, body: '{}',
    });
    const credential = revealed.body.item as Record<string, unknown> | undefined;
    if (!credential || typeof credential !== 'object') throw new Error('Synthetic credential could not be revealed for policy setup');
    const previousPolicy = credential.agentPolicy as Record<string, unknown> | undefined;
    credential.agentPolicy = {
      ...previousPolicy,
      mode: 'agents',
      level: 'autofill',
      agents: ['load-harness-agent'],
      sites: allowed ? ['api.openai.com'] : ['denied.invalid'],
      expiresAt: null,
      askFirst: false,
      allowServerAgents: false,
    };
    await this.request(`/v1/human/items/${ encodeURIComponent(item.id) }`, {
      method: 'PATCH', headers: humanHeaders, body: JSON.stringify({ revision: item.revision, item: credential }),
    });
  }

  async lock(): Promise<void> {
    const result = await this.request('/v1/human/lock', { method: 'POST', headers: this.humanHeaders(), body: '{}' });
    this.csrfToken = String(result.body.csrf ?? this.csrfToken);
  }

  async unlock(): Promise<void> {
    const result = await this.request('/v1/human/unlock', {
      method: 'POST', headers: this.humanHeaders(), body: JSON.stringify({ password: this.password }),
    });
    this.csrfToken = String(result.body.csrf ?? this.csrfToken);
  }

  async close(): Promise<void> { await this.agent.close(); }

  private async request(path: string, init: { method: string; headers: Record<string, string>; body?: string }): Promise<{ body: Record<string, unknown>; cookie?: string }> {
    const response = await undiciFetch(`${ this.origin }${ path }`, {
      ...init,
      dispatcher: this.agent as never,
      headers: { 'content-type': 'application/json', ...init.headers },
    });
    if (!response.ok) throw new Error(`Synthetic vault setup ${ path } returned HTTP ${ response.status }`);
    const rawCookie = response.headers.get('set-cookie');
    const cookie = rawCookie?.split(';', 1)[0];
    if (cookie) this.cookie = cookie;
    const body = response.status === 204 ? {} : await response.json() as Record<string, unknown>;
    return { body, ...(cookie ? { cookie } : {}) };
  }

  private serviceHeaders(serviceId: string, token: string): Record<string, string> {
    return { 'x-sulla-service-id': serviceId, authorization: `Bearer ${ token }` };
  }

  private humanHeaders(): Record<string, string> {
    if (!this.cookie || !this.csrfToken) throw new Error('Synthetic human session has not been unlocked');
    return { cookie: this.cookie, origin: this.origin, 'x-csrf-token': this.csrfToken };
  }

  private async upsertCredential(value: string): Promise<void> {
    const identities = this.identities;
    if (!identities || !value) throw new Error('Synthetic credential update is missing its test identity or value');
    const approval = this.serviceHeaders('sulla-desktop-approval', identities.approval);
    await this.request('/v1/broker/integrations/openai/desktop-account', {
      method: 'PUT',
      headers: approval,
      body: JSON.stringify({
        accountId: 'synthetic-load',
        label: 'Synthetic load test account',
        connected: true,
        values: { api_key: value },
      }),
    });
  }

  private async currentCredentialItem(): Promise<{ id: string; revision: number }> {
    const listed = await this.request('/v1/human/items', { method: 'GET', headers: this.humanHeaders() });
    const items = Array.isArray(listed.body.items) ? listed.body.items as Array<Record<string, unknown>> : [];
    const account = items.find(item => {
      const integration = item.integration as { integrationId?: unknown; accountId?: unknown } | undefined;
      return integration?.integrationId === 'openai' && integration.accountId === 'synthetic-load';
    });
    const id = String(account?.id ?? '');
    const revision = Number(account?.revision);
    if (!id || !Number.isSafeInteger(revision) || revision < 1) throw new Error('Synthetic API-key item was not visible through the human vault API');
    return { id, revision };
  }

}
