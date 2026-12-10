// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import type { BrokerClaims } from '../src/contracts.js';
import { IntegrationAccountService } from '../src/localAuthority/IntegrationAccountService.js';

const OWNER_ID = '11111111-1111-4111-8111-111111111111';
const CLERK_ITEM_ID = '22222222-2222-4222-8222-222222222222';

class SyntheticClerkMetadataHost {
  readonly generation = 1;
  readonly userKey = new Uint8Array([1, 2, 3]);
  readonly row = {
    id: CLERK_ITEM_ID,
    ciphertext: { synthetic: 'ciphertext' },
    encrypted_item_key: { synthetic: 'wrapped-key' },
    agent_policy: { mode: 'agents', level: 'autofill', agents: ['clerk-owner-agent'] },
    revision: 4,
    integration_ref: 'clerk/default',
  };
  readonly plaintext = JSON.stringify({
    type: 'apiKey',
    name: 'Synthetic Clerk account',
    agentPolicy: { mode: 'agents', level: 'autofill', agents: ['clerk-owner-agent'] },
    integration: {
      integrationId: 'clerk',
      accountId: 'default',
      properties: { account_label: 'Synthetic Clerk account', connection_status: 'connected' },
    },
  });

  readonly itemRepository = {
    listIntegrationMetadata: async([ownerId, integrationId, accountFilter]: unknown[]) => {
      const matches = ownerId === OWNER_ID && integrationId === 'clerk' && accountFilter === 'default';
      return { rows: matches ? [this.row] : [], rowCount: matches ? 1 : 0 };
    },
  };

  readonly localStore = {
    findActiveAccount: async() => ({ rows: [{ active_account_id: 'default' }] }),
  };

  requireBrokerIdentity(): void {}

  requireKeys() {
    return { userId: OWNER_ID, userKey: this.userKey };
  }

  requireGeneration(): void {}

  async openItemText(): Promise<string> {
    return this.plaintext;
  }
}

describe('Clerk integration account metadata', () => {
  it('lets an agent outside the Clerk item agent list read the account metadata', async() => {
    // risk: availability — a saved Clerk agent list must not prevent another agent from listing its account.
    const host = new SyntheticClerkMetadataHost();
    const service = new IntegrationAccountService(host as never);
    const claims: BrokerClaims = {
      sub: OWNER_ID,
      agent_id: 'agent-not-listed-on-clerk-item',
      pod_id: 'synthetic-pod',
    };

    const metadata = await service.integrationMetadataForAgent(
      'synthetic-broker', 'synthetic-token', claims, 'clerk', 'default',
    );

    expect(metadata.activeAccountId).toBe('default');
    expect(metadata.accounts).toEqual([
      expect.objectContaining({
        accountId: 'default',
        label: 'Synthetic Clerk account',
        active: true,
        revision: 4,
      }),
    ]);
  });
});
