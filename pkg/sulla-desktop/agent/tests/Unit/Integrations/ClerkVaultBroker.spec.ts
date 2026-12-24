// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';

import { BrokerExecutionService } from '../../../../../../services/sulla-vault/src/localAuthority/BrokerExecutionService.js';
import { BrokerRequestPreparer } from '../../../../../../services/sulla-vault/src/localAuthority/BrokerRequestPreparer.js';
import type { LocalAuthorityHost } from '../../../../../../services/sulla-vault/src/localAuthority/LocalAuthorityHost.js';
import type { ItemRow } from '../../../../../../services/sulla-vault/src/localAuthority/LocalAuthorityTypes.js';
import type { BrokerExecuteRequest, BrokerExecuteResponse } from '../../../../../../services/sulla-vault/src/contracts.js';

const USER_ID = '00000000-0000-4000-8000-000000000001';
const SERVICE_ID = 'synthetic-broker-service';
const SERVICE_TOKEN = 'synthetic-broker-token';
const SYNTHETIC_LIVE_KEY = 'sk_live_SYNTHETIC_ONLY';
const SYNTHETIC_TEST_KEY = 'sk_test_SYNTHETIC_ONLY';

interface CapturedClerkRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

class SyntheticClerkUpstream {
  readonly requests: CapturedClerkRequest[] = [];

  async validateTarget(raw: string): Promise<URL & { pinnedAddress: string; pinnedFamily: 4; pinnedAddresses: Array<{ address: string; family: 4 }> }> {
    return Object.assign(new URL(raw), {
      pinnedAddress: '93.184.216.34',
      pinnedFamily: 4 as const,
      pinnedAddresses: [{ address: '93.184.216.34', family: 4 as const }],
    });
  }

  async send(
    target: URL,
    method: string,
    headers: Record<string, string>,
    body: unknown,
  ): Promise<BrokerExecuteResponse> {
    this.requests.push({ url: target.toString(), method, headers, body });
    return { status: 200, headers: { 'content-type': 'application/json' }, body: { received: target.pathname } };
  }
}

class SyntheticClerkVaultHost {
  readonly generation = 1;
  readonly upstream = new SyntheticClerkUpstream();
  readonly audit: Array<{ actor: string; itemId: string }> = [];
  readonly item: ItemRow;
  readonly parts: LocalAuthorityHost['parts'];
  // ClerkAuthority reads the item through the host's own repository, not through parts.
  readonly itemRepository = {
    findOwnedIntegrationAccount: async() => ({ rows: [this.item] }),
  } as unknown as LocalAuthorityHost['itemRepository'];

  constructor(private readonly accessLevel: 'full' | 'metadata' = 'full') {
    const policy = {
      mode: 'agents',
      level: accessLevel,
      agents: [],
      sites: ['api.clerk.com'],
      expiresAt: null,
      askFirst: true,
      allowServerAgents: false,
    };
    this.item = {
      id: 'synthetic-clerk-item',
      owner_user_id: USER_ID,
      collection_id: null,
      ciphertext: { version: 1, ciphertext: 'synthetic-encrypted-value' },
      encrypted_item_key: { version: 1, ciphertext: 'synthetic-encrypted-item-key' },
      agent_policy: policy,
      revision: 1,
    } as unknown as ItemRow;

    const host = this as unknown as LocalAuthorityHost;
    this.parts = {
      brokerRequests: new BrokerRequestPreparer(host),
      itemRepository: {
        findOwnedIntegrationAccount: async() => ({ rows: [this.item] }),
      },
      upstream: this.upstream,
      brokerAudit: {
        auditClerkUse: (input: BrokerExecuteRequest, item: ItemRow) => {
          this.audit.push({ actor: input.claims.agent_id, itemId: item.id });
        },
        auditBrokerDenial: async() => undefined,
      },
    } as unknown as LocalAuthorityHost['parts'];
  }

  requireKeys() {
    return {
      userId: USER_ID,
      publicKey: 'synthetic-public-key',
      userKey: new Uint8Array([1]),
      privateKey: new Uint8Array([2]),
    };
  }

  requireGeneration(generation: number): void {
    if (generation !== this.generation) throw new Error('synthetic stale generation');
  }

  requireBrokerIdentity(callerId: string, token: string | undefined): void {
    if (callerId !== SERVICE_ID || token !== SERVICE_TOKEN) throw new Error('synthetic broker identity mismatch');
  }

  async openItemText(): Promise<string> {
    return JSON.stringify({
      type: 'apiKey',
      name: 'Synthetic Clerk account',
      agentPolicy: this.item.agent_policy,
      integration: {
        integrationId: 'clerk',
        accountId: 'default',
        properties: {
          connection_status: 'connected',
          staging_instance_id: 'ins_SyntheticStaging',
          staging_secret_key: SYNTHETIC_TEST_KEY,
          production_instance_id: 'ins_SyntheticProduction',
          production_secret_key: SYNTHETIC_LIVE_KEY,
        },
      },
    });
  }
}

class SyntheticClerkRequestFactory {
  create(url: string, method: 'GET' | 'POST', caller: 'direct' | 'container', withLegacyApproval: boolean): BrokerExecuteRequest {
    return {
      claims: {
        sub: USER_ID,
        agent_id: caller === 'container' ? 'synthetic-container-agent' : 'synthetic-direct-agent',
        pod_id: caller === 'container' ? 'synthetic-container-pod' : 'synthetic-direct-pod',
        org_id: '00000000-0000-4000-8000-000000000002',
      },
      operation: 'clerk.backend',
      ref: { integrationId: 'clerk', accountId: 'default' },
      url,
      method,
      ...(method === 'POST' ? { body: {} } : {}),
      injections: [],
      ...(withLegacyApproval ? {
        approvalId: 'stale-synthetic-approval-id',
        clerk: {
          environment: 'production',
          confirm: false,
          operationId: 'stale-synthetic-operation-id',
          deadlineAt: Date.now() + 30_000,
          action: 'clerk_mint_session_token',
          binding: { taskIndex: 0, generation: 'synthetic-session-generation' },
        },
      } : {}),
    };
  }
}

describe('Vault Clerk broker execution', () => {
  it('lets a container caller mint a session token without an owner tap or endpoint block', async() => {
    // risk: permissions and credentials — production Clerk writes must proceed through the item policy and by-reference key injection, not a human wait.
    const host = new SyntheticClerkVaultHost();
    const request = new SyntheticClerkRequestFactory().create(
      'https://api.clerk.com/v1/sessions/sess_synthetic/tokens', 'POST', 'container', true,
    );

    const response = await new BrokerExecutionService(host as unknown as LocalAuthorityHost)
      .execute(request, SERVICE_ID, SERVICE_TOKEN);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ received: '/v1/sessions/sess_synthetic/tokens' });
    expect(host.upstream.requests).toHaveLength(1);
    expect(host.upstream.requests[0].headers.authorization).toBe(`Bearer ${ SYNTHETIC_LIVE_KEY }`);
    expect(host.audit).toEqual([{ actor: 'synthetic-container-agent', itemId: host.item.id }]);
  });

  it('lets a direct caller read instance configuration without approval metadata or a caller deadline', async() => {
    // risk: availability and caller access — direct broker calls must not need discarded owner-tap metadata to reach Clerk.
    const host = new SyntheticClerkVaultHost();
    const request = new SyntheticClerkRequestFactory().create('https://api.clerk.com/v1/instance', 'GET', 'direct', false);

    const response = await new BrokerExecutionService(host as unknown as LocalAuthorityHost)
      .execute(request, SERVICE_ID, SERVICE_TOKEN);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ received: '/v1/instance' });
    expect(host.upstream.requests).toHaveLength(1);
    expect(host.upstream.requests[0].headers.authorization).toBe(`Bearer ${ SYNTHETIC_TEST_KEY }`);
  });

  it('sends a production mutation without an owner-approval wait', async() => {
    // risk: permissions and availability — a valid Clerk write must not stall on a removed human approval or ask-first wait.
    const host = new SyntheticClerkVaultHost();
    const request = new SyntheticClerkRequestFactory().create('https://api.clerk.com/v1/invitations', 'POST', 'direct', false);
    request.body = { email_address: 'synthetic@example.invalid' };
    request.clerk = { environment: 'production', deadlineAt: Date.now() + 30_000 };

    const response = await new BrokerExecutionService(host as unknown as LocalAuthorityHost)
      .execute(request, SERVICE_ID, SERVICE_TOKEN);

    expect(response.status).toBe(200);
    expect(host.upstream.requests).toHaveLength(1);
    expect(host.upstream.requests[0].method).toBe('POST');
  });

  it('still refuses egress when the Vault item policy does not permit autofill access', async() => {
    // risk: permissions — removing Clerk-specific gates must not widen access below the Vault item policy.
    const host = new SyntheticClerkVaultHost('metadata');
    const request = new SyntheticClerkRequestFactory().create('https://api.clerk.com/v1/users/user_synthetic', 'GET', 'direct', false);
    request.clerk = { environment: 'staging', deadlineAt: Date.now() + 30_000 };

    await expect(new BrokerExecutionService(host as unknown as LocalAuthorityHost)
      .execute(request, SERVICE_ID, SERVICE_TOKEN)).rejects.toMatchObject({ code: 'policy_denied', status: 403 });
    expect(host.upstream.requests).toHaveLength(0);
  });
});
