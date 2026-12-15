// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import type { BrokerClaims } from '../src/contracts.js';
import { IntegrationAccountService } from '../src/localAuthority/IntegrationAccountService.js';
import { ServiceIdentityGuard } from '../src/localAuthority/ServiceIdentityGuard.js';

const OWNER_ID = '11111111-1111-4111-8111-111111111111';

class SyntheticPresenceHost {
  readonly generation = 1;
  readonly config = {
    brokerServiceId: 'synthetic-broker',
    brokerServiceToken: 'synthetic-token',
  };
  private readonly identities = new ServiceIdentityGuard(this as never);
  readonly userKey = new Uint8Array([1, 2, 3]);
  readonly rows = [
    this.row('22222222-2222-4222-8222-222222222222', 'synthetic-exact'),
    this.row('33333333-3333-4333-8333-333333333333', 'synthetic-other'),
  ];
  readonly itemRepository = {
    listIntegrationMetadata: async([ownerId, integrationId, accountId]: unknown[]) => {
      const rows = ownerId === OWNER_ID && integrationId === 'cloudflare'
        ? this.rows.filter(row => row.integration_ref === `cloudflare/${ accountId }`)
        : [];
      return { rows, rowCount: rows.length };
    },
  };

  private row(id: string, accountId: string) {
    return {
      id,
      ciphertext: { accountId },
      encrypted_item_key: { synthetic: 'wrapped-key' },
      agent_policy: this.policy(),
      revision: 1,
      integration_ref: `cloudflare/${ accountId }`,
    };
  }

  private policy() {
    return {
      mode: 'agents' as const,
      level: 'metadata' as const,
      agents: ['synthetic-authorized-agent'],
      sites: [],
      expiresAt: null,
      askFirst: false,
      allowServerAgents: false,
    };
  }

  requireBrokerIdentity(callerId: string, token: string | undefined): void {
    this.identities.requireBrokerIdentity(callerId, token);
  }
  requireKeys() { return { userId: OWNER_ID, userKey: this.userKey }; }
  requireGeneration(): void {}
  async openItemText(item: { ciphertext: { accountId: string } }): Promise<string> {
    const accountId = item.ciphertext.accountId;
    return JSON.stringify({
      type: 'apiKey',
      name: `Synthetic ${ accountId } account`,
      agentPolicy: this.policy(),
      integration: {
        integrationId: 'cloudflare',
        accountId,
        properties: accountId === 'synthetic-exact'
          ? { llm_access: 'metadata', synthetic_dynamic_token: 'SYNTHETIC_EXACT_SECRET_VALUE', empty_custom_field: '' }
          : { llm_access: 'metadata', other_account_token: 'SYNTHETIC_OTHER_SECRET_VALUE' },
      },
    });
  }
}

const claims = (agentId: string, accountId = 'synthetic-exact'): BrokerClaims => ({
  sub: OWNER_ID,
  agent_id: agentId,
  pod_id: 'synthetic-pod',
  credential_scope: { integration_id: 'cloudflare', account_id: accountId },
});

describe('integration account presence for an agent', () => {
  // Story: An authorized agent can inspect a newly stored custom field's presence for one exact account without any stored value leaving Vault
  // Asked: 2026-12-14 · Source: Coding Manager brief for PR #3911
  // Catches: raw values escaping Vault, excluded metadata returning, or a second account being projected
  it('returns only custom field names and booleans for the authorized exact account', async() => {
    const service = new IntegrationAccountService(new SyntheticPresenceHost() as never);

    const presence = await service.integrationPresenceForAgent(
      'synthetic-broker', 'synthetic-token', claims('synthetic-authorized-agent'),
      'cloudflare', 'synthetic-exact', ['llm_access'],
    );

    expect(presence).toEqual({
      integrationId: 'cloudflare',
      accounts: [{
        accountId: 'synthetic-exact',
        properties: { synthetic_dynamic_token: true, empty_custom_field: false },
      }],
    });
    expect(JSON.stringify(presence)).not.toContain('SYNTHETIC_EXACT_SECRET_VALUE');
    expect(JSON.stringify(presence)).not.toContain('SYNTHETIC_OTHER_SECRET_VALUE');
    expect(JSON.stringify(presence)).not.toContain('other_account_token');
  });

  // Story: Credential presence is available only through the authenticated Vault broker
  // Asked: 2026-12-14 · Source: Coding Manager review of PR #3911
  // Catches: spoofed authorized claims bypassing the real service identity check
  it('rejects spoofed authorized claims from the wrong service identity', async() => {
    const service = new IntegrationAccountService(new SyntheticPresenceHost() as never);

    await expect(service.integrationPresenceForAgent(
      'synthetic-impostor', 'synthetic-token', claims('synthetic-authorized-agent'),
      'cloudflare', 'synthetic-exact', ['llm_access'],
    )).rejects.toMatchObject({ code: 'invalid_service_identity', status: 401 });
  });

  // Story: Credential presence obeys the saved named-agent policy
  // Asked: 2026-12-14 · Source: Coding Manager brief for PR #3911
  // Catches: another verified agent learning which custom credentials the account contains
  it('returns no account projection to a different named caller', async() => {
    const service = new IntegrationAccountService(new SyntheticPresenceHost() as never);

    const presence = await service.integrationPresenceForAgent(
      'synthetic-broker', 'synthetic-token', claims('synthetic-other-agent'),
      'cloudflare', 'synthetic-exact', ['llm_access'],
    );

    expect(presence).toEqual({ integrationId: 'cloudflare', accounts: [] });
  });

  // Story: Credential presence is bound to the caller's verified exact integration/account scope
  // Asked: 2026-12-14 · Source: Coding Manager brief for PR #3911
  // Catches: reusing a verified scope to probe another account
  it('denies an account or integration scope mismatch', async() => {
    const service = new IntegrationAccountService(new SyntheticPresenceHost() as never);

    await expect(service.integrationPresenceForAgent(
      'synthetic-broker', 'synthetic-token', claims('synthetic-authorized-agent', 'synthetic-other'),
      'cloudflare', 'synthetic-exact', ['llm_access'],
    )).rejects.toMatchObject({ code: 'policy_denied', status: 403 });
  });
});
