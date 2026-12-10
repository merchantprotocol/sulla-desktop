// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { VaultCreatePasswordWorker } from '../../../tools/integrations/vault_create_password';
import { AgentItemWriter } from '../../../../../../services/sulla-vault/src/localAuthority/AgentItemWriter';

export interface AgentWebsiteLoginFixture {
  accountId: string;
  label: string;
  values: Record<string, string>;
}

export interface CreatedAgentWebsiteLoginFixture {
  successBoolean: boolean;
  itemId: string;
  integrationAccountId: string;
  fixture: AgentWebsiteLoginFixture;
  receipt: string;
}

class InMemoryAgentItemWriterHost {
  readonly userId = '91999999-9999-4999-a999-999999999999';
  readonly userKey = new Uint8Array([1, 2, 3]);
  readonly generation = 1;
  integrationRef = '';
  websiteProperties: Record<string, string> = {};

  readonly itemRepository = {
    insertAgentIntegrationItem: async(params: unknown[]) => {
      this.integrationRef = String(params[6] ?? '');
      return { rows: [{ revision: 1 }] };
    },
    insertAgentItem: async() => ({ rows: [{ revision: 1 }] }),
  };

  readonly auditLogRepository = { recordAgentCreated: async() => {} };

  requireBrokerIdentity(): void {}

  requireKeys() {
    return { userId: this.userId, userKey: this.userKey };
  }

  async sealItem(plaintext: string) {
    const item = JSON.parse(plaintext);
    this.websiteProperties = item.integration?.properties ?? {};
    this.websiteAccessLevel = item.agentPolicy?.level;
    return { ciphertext: 'synthetic-ciphertext', encryptedItemKey: 'synthetic-key' };
  }

  websiteAccessLevel?: string;

  async runSecurityOperation<T>(operation: () => Promise<T>): Promise<T> {
    return operation();
  }

  async runTransaction<T>(operation: (client: unknown) => Promise<T>): Promise<T> {
    return operation({});
  }

  requireGeneration(_generation: number): void {}
}

class TestVaultCreatePasswordWorker extends VaultCreatePasswordWorker {
  create(input: any, agentId: string) {
    this.executionContext = {
      agent_id: agentId,
      pod_id: 'synthetic-pod',
      user_id: '91999999-9999-4999-a999-999999999999',
    } as any;
    return this._validatedCall(input);
  }
}

/** Builds a website login through the real create_password worker and AgentItemWriter with synthetic storage. */
export class AgentWebsiteLoginTestFixtureBuilder {
  async create(creatorAgentId = 'qa-agent'): Promise<CreatedAgentWebsiteLoginFixture> {
    const host = new InMemoryAgentItemWriterHost();
    const writer = new AgentItemWriter(host as any);
    const claims = {
      sub: host.userId,
      agent_id: creatorAgentId,
      pod_id: 'synthetic-pod',
    };
    const passwordWorker = new TestVaultCreatePasswordWorker(undefined, () => ({
      createItem: async(_context: any, input: any) => writer.createAgentVaultItem('synthetic-service', 'synthetic-token', { ...input, claims }),
    }));
    const username = `synthetic-${ creatorAgentId }@example.test`;
    const password = `synthetic-password-${ creatorAgentId }`;
    const created = await passwordWorker.create({
      title: 'Synthetic created login',
      username,
      password,
      url: 'https://login.example.test/sign-in',
    }, creatorAgentId);
    const itemId = created.responseString.match(/item ([0-9a-f-]{36})/)?.[1] ?? '';
    const integrationAccountId = host.integrationRef.startsWith('website/') ? host.integrationRef.slice('website/'.length) : '';

    return {
      successBoolean: created.successBoolean,
      itemId,
      integrationAccountId,
      fixture: {
        accountId: integrationAccountId,
        label: host.websiteProperties.account_label ?? 'Created login',
        values: {
          ...host.websiteProperties,
          // Integration metadata exposes the level from the item's Vault policy.
          llm_access: host.websiteAccessLevel ?? 'metadata',
          username,
          password,
        },
      },
      receipt: created.responseString,
    };
  }
}
