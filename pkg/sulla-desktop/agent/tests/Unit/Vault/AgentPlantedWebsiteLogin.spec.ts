// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { runInNewContext } from 'node:vm';
import { webcrypto } from 'node:crypto';
import { TextDecoder } from 'node:util';

import { describe, expect, it, vi } from 'vitest';

const broker = vi.hoisted(() => ({ integrationMetadata: vi.fn() }));
const loggingMock = vi.hoisted(() => ({ log: vi.fn(), warn: vi.fn(), error: vi.fn() }));

vi.mock('electron', () => {
  const app = { on: vi.fn(), isPackaged: false, getPath: vi.fn(() => '/tmp') };
  const safeStorage = { isEncryptionAvailable: vi.fn(() => true), decryptString: vi.fn(), encryptString: vi.fn() };
  const session = { fromPartition: vi.fn() };
  return { default: { app, safeStorage, session }, app, safeStorage, session };
});
vi.mock('@pkg/agent/database/models/IntegrationValueModel', () => ({ IntegrationValueModel: {} }));
vi.mock('@pkg/utils/logging', () => ({ default: { sulla: loggingMock } }));
vi.mock('@pkg/window/agentWindowTrust', () => ({ agentWindowFromSender: vi.fn(), isAgentWindowSender: vi.fn(() => false) }));
vi.mock('@pkg/window/browserTabViewManager', () => ({ BrowserTabViewManager: { getInstance: vi.fn() } }));
vi.mock('../../../services/VaultKeyService', () => ({ getVaultKeyService: vi.fn(() => ({ isUnlocked: () => true })) }));
vi.mock('../../../../vault-broker', () => ({
  usesContainerVaultAuthority: () => true,
  configuredVaultBrokerProvider: {
    requireConfiguredCredentialBroker: () => ({ integrationMetadata: broker.integrationMetadata }),
  },
}));

import { IntegrationService } from '../../../services/IntegrationService';
import { AgentCredentialAccess } from '../../../services/vaultAccessPolicy';
import { VaultAutofillWorker } from '../../../tools/integrations/vault_autofill';
import { VaultListWorker } from '../../../tools/integrations/vault_list';
import { WebsiteLoginAutofillHandler } from '../../../../main/startup/VaultTransferIpc';
import { AgentItemWriter } from '../../../../../../services/sulla-vault/src/localAuthority/AgentItemWriter';
import { IntegrationAccountService } from '../../../../../../services/sulla-vault/src/localAuthority/IntegrationAccountService';
import { WebsiteLoginFillService } from '../../../../../../services/sulla-vault/src/localAuthority/WebsiteLoginFillService';

const OWNER_ID = '22222222-2222-4222-8222-222222222222';
const CREATOR_AGENT_ID = 'website-owner-agent';
const OTHER_AGENT_ID = 'another-agent';
const ACCOUNT_ID = 'agent-created-login';
const WEBSITE_URL = 'https://login.example.test/sign-in';
const USERNAME = 'synthetic-agent-user';
const PASSWORD = 'synthetic-agent-password';

interface SyntheticCredentialRow {
  id: string;
  owner_user_id: string;
  collection_id: null;
  ciphertext: Record<string, string>;
  encrypted_item_key: Record<string, string>;
  agent_policy: Record<string, unknown>;
  revision: number;
  integration_ref: string;
}

class SyntheticAgentWebsiteStore {
  readonly rows: SyntheticCredentialRow[] = [];
  readonly plaintextById = new Map<string, string>();
  readonly createdByAgent = new Map<string, string>();
  readonly generation = 1;
  readonly userId = OWNER_ID;
  readonly userKey = new Uint8Array([1, 2, 3]);

  readonly itemRepository = {
    findOwnedIntegrationCredential: vi.fn(async([ownerId, integrationRef]: unknown[]) => {
      const row = this.rows.find(candidate => candidate.owner_user_id === ownerId && candidate.integration_ref === integrationRef);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }),
    insertAgentIntegrationItem: vi.fn(async(values: unknown[]) => {
      const [id, ownerId, , ciphertext, encryptedItemKey, agentPolicy, integrationRef] = values as [string, string, unknown, Record<string, string>, Record<string, string>, Record<string, unknown>, string];
      this.rows.push({ id, owner_user_id: ownerId, collection_id: null, ciphertext, encrypted_item_key: encryptedItemKey,
        agent_policy: agentPolicy, revision: 1, integration_ref: integrationRef });
      return { rows: [{ revision: 1 }], rowCount: 1 };
    }),
    updateCiphertextIfRevision: vi.fn(async([ciphertext, encryptedItemKey, id, revision]: unknown[]) => {
      const row = this.rows.find(candidate => candidate.id === id && candidate.revision === revision);
      if (!row) return { rows: [], rowCount: 0 };
      row.ciphertext = ciphertext as Record<string, string>;
      row.encrypted_item_key = encryptedItemKey as Record<string, string>;
      row.revision += 1;
      return { rows: [{ revision: row.revision }], rowCount: 1 };
    }),
    listIntegrationMetadata: vi.fn(async([ownerId, integrationId, accountFilter]: unknown[]) => {
      const rows = this.rows.filter(row => row.owner_user_id === ownerId && row.integration_ref.startsWith(`${ String(integrationId) }/`) &&
        (accountFilter === null || row.integration_ref === `${ String(integrationId) }/${ String(accountFilter) }`));
      return { rows, rowCount: rows.length };
    }),
  };

  readonly auditLogRepository = {
    recordIntegrationAgentCreated: vi.fn(async(values: unknown[]) => {
      const [, itemId, , metadata] = values as [string, string, string, { agentId: string }];
      this.createdByAgent.set(itemId, metadata.agentId);
      return { rows: [], rowCount: 1 };
    }),
    wasCreatedByAgentForIntegration: vi.fn(async([itemId, agentId]: unknown[]) => {
      const created = this.createdByAgent.get(String(itemId)) === agentId;
      return { rows: created ? [{ exists: true }] : [], rowCount: created ? 1 : 0 };
    }),
    recordIntegrationAgentUpdated: vi.fn(async() => ({ rows: [], rowCount: 1 })),
  };

  readonly localStore = { findActiveAccount: vi.fn(async() => ({ rows: [] })) };
  readonly host = {
    generation: this.generation,
    itemRepository: this.itemRepository,
    auditLogRepository: this.auditLogRepository,
    localStore: this.localStore,
    requireBrokerIdentity: vi.fn(),
    requireDesktopIdentity: vi.fn(),
    requireGeneration: vi.fn(),
    requireKeys: () => ({ userId: this.userId, userKey: this.userKey }),
    runSecurityOperation: async<T>(operation: () => Promise<T>) => operation(),
    runTransaction: async<T>(operation: (client: object) => Promise<T>) => operation({}),
    sealItem: async(plaintext: string, _key: Uint8Array, context: { itemId: string }) => {
      this.plaintextById.set(context.itemId, plaintext);
      return { ciphertext: { synthetic: 'ciphertext' }, encryptedItemKey: { synthetic: 'key' } };
    },
    openItemText: async(_envelope: unknown, _key: Uint8Array, context: { itemId: string }) => {
      const plaintext = this.plaintextById.get(context.itemId);
      if (!plaintext) throw new Error('Synthetic item is missing');
      return plaintext;
    },
  };
}

class SyntheticTabViewManager {
  readonly scripts: string[] = [];
  readonly filledFields = { username: '', password: '' };
  private readonly pageWindow: Record<string, any>;

  constructor(
    private readonly url: string,
    pageUrl = url,
    private readonly pageUrlConstructor: typeof URL = URL,
  ) {
    const location = new URL(pageUrl);
    this.pageWindow = {
      crypto: webcrypto,
      atob: globalThis.atob,
      URL: this.pageUrlConstructor,
      location: {
        origin: location.origin,
        href: pageUrl,
        protocol: location.protocol,
        hostname: location.hostname,
        port: location.port,
      },
      sullaBridge: {
        detectLoginForm: () => ({ hasLoginForm: true, usernameHandle: 'username', passwordHandle: 'password' }),
        setValue: (handle: string, value: string) => {
          if (handle === 'username') this.filledFields.username = value;
          if (handle === 'password') this.filledFields.password = value;
          return true;
        },
      },
    };
  }

  getWebContents(_tabId: string): { getURL: () => string } { return { getURL: () => this.url }; }

  async executeJavaScript(_tabId: string, script: string): Promise<unknown> {
    this.scripts.push(script);
    return runInNewContext(script, { window: this.pageWindow, TextDecoder, URL: this.pageUrlConstructor });
  }
}

class SyntheticWebsiteLoginFillBroker {
  constructor(private readonly fillService: WebsiteLoginFillService) {}

  async prepareWebsiteLoginFill(accountId: string, publicKey: unknown, tabOrigin: string, displayNameCandidate?: string) {
    return this.fillService.prepare('desktop-service', 'synthetic-token', {
      accountId, publicKey, tabOrigin, displayNameCandidate,
    });
  }
}

class TestVaultListWorker extends VaultListWorker {
  constructor(service: IntegrationService) { super(() => service); }

  list(agentId: string) {
    this.setState({ metadata: { routedAgentId: agentId } } as any);
    return (this as any)._validatedCall({});
  }
}

class TestVaultAutofillWorker extends VaultAutofillWorker {
  constructor(service: IntegrationService, tabs: SyntheticTabViewManager, fillBroker: SyntheticWebsiteLoginFillBroker) {
    const access = new AgentCredentialAccess();
    super(() => service, (websiteService, credentialAccess) => new WebsiteLoginAutofillHandler(
      () => websiteService,
      tabs as any,
      () => true,
      credentialAccess,
      () => fillBroker,
    ), access);
  }

  fill(agentId: string, input: unknown) {
    this.setState({ metadata: { routedAgentId: agentId } } as any);
    return (this as any)._validatedCall(input);
  }
}

describe('agent-created website logins', () => {
  it('lets an agent create, list, and autofill its website login on the same host while refusing site mismatches', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const writer = new AgentItemWriter(store.host as any);
    const claims = { sub: OWNER_ID, agent_id: CREATOR_AGENT_ID, pod_id: 'synthetic-pod' };

    for (const [property, value] of [
      ['website_url', WEBSITE_URL],
      ['account_label', 'Agent staging login'],
      ['username', USERNAME],
      ['password', PASSWORD],
    ]) {
      await writer.setAgentIntegrationCredential('agent-service', 'synthetic-token', {
        claims, integrationId: 'website', accountId: ACCOUNT_ID, property, value,
      } as any);
    }

    // Agent writes to these policy controls stay refused; absent metadata keeps the documented default allow-list.
    await expect(writer.setAgentIntegrationCredential('agent-service', 'synthetic-token', {
      claims, integrationId: 'website', accountId: ACCOUNT_ID, property: 'agents', value: '["another-agent"]',
    } as any)).rejects.toMatchObject({ code: 'policy_denied' });
    await expect(writer.setAgentIntegrationCredential('agent-service', 'synthetic-token', {
      claims, integrationId: 'website', accountId: ACCOUNT_ID, property: 'llm_access', value: 'none',
    } as any)).rejects.toMatchObject({ code: 'policy_denied' });

    const accounts = new IntegrationAccountService(store.host as any);
    broker.integrationMetadata.mockReset().mockImplementation((integrationId: string, accountId?: string) =>
      accounts.integrationMetadata('desktop-service', 'synthetic-token', integrationId, accountId));
    const service = new IntegrationService();

    const listedMetadata = await service.getIntegrationValue('website', 'website_url', ACCOUNT_ID, { strict: true });
    expect(listedMetadata?.value).toBe('https://login.example.test');
    const creatorList = await new TestVaultListWorker(service).list(CREATOR_AGENT_ID);
    expect(creatorList.responseString).toContain('Agent staging login: https://login.example.test');
    expect(creatorList.responseString).not.toContain(USERNAME);
    expect(creatorList.responseString).not.toContain(PASSWORD);

    const vaultFill = new WebsiteLoginFillService(store.host as any);
    const matchingTab = new SyntheticTabViewManager('http://login.example.test/sign-in');
    const matchingBroker = new SyntheticWebsiteLoginFillBroker(vaultFill);
    const matchingResult = await new TestVaultAutofillWorker(service, matchingTab, matchingBroker).fill(CREATOR_AGENT_ID, {
      assetId: 'synthetic-tab', accountId: ACCOUNT_ID,
    });
    expect(matchingResult.result).toMatchObject({ filled: true, origin: 'https://login.example.test' });
    expect(matchingTab.filledFields).toEqual({ username: USERNAME, password: PASSWORD });
    expect(matchingTab.scripts).toHaveLength(2);

    // Jonathon accepted that absent agents metadata uses the regular allow-list default for any agent.
    const anotherAgentList = await new TestVaultListWorker(service).list(OTHER_AGENT_ID);
    expect(anotherAgentList.responseString).toContain('Agent staging login: https://login.example.test');
    const anotherAgentTab = new SyntheticTabViewManager('https://login.example.test/sign-in');
    const anotherAgentFill = await new TestVaultAutofillWorker(
      service, anotherAgentTab, new SyntheticWebsiteLoginFillBroker(vaultFill),
    ).fill(OTHER_AGENT_ID, { assetId: 'synthetic-tab', accountId: ACCOUNT_ID });
    expect(anotherAgentFill.result).toMatchObject({ filled: true, origin: 'https://login.example.test' });
    expect(anotherAgentTab.filledFields).toEqual({ username: USERNAME, password: PASSWORD });

    const mismatchedTab = new SyntheticTabViewManager('https://evil.example.test/login');
    const mismatchedBroker = new SyntheticWebsiteLoginFillBroker(vaultFill);
    const mismatchedResult = await new TestVaultAutofillWorker(service, mismatchedTab, mismatchedBroker).fill(OTHER_AGENT_ID, {
      assetId: 'synthetic-tab', accountId: ACCOUNT_ID,
    });
    expect(mismatchedResult.result).toMatchObject({ filled: false, reason: 'origin_mismatch' });
    expect(mismatchedTab.scripts).toHaveLength(0);

    // risk: page-origin verification — an untrusted page's global URL constructor cannot override location checks.
    const alwaysMatchingURL = class {
      readonly protocol = 'https:';
      readonly hostname = 'login.example.test';
      readonly port = '';
      readonly origin = 'https://login.example.test';
      constructor(_value: string) {}
    } as unknown as typeof URL;
    const hostilePage = new SyntheticTabViewManager(
      'https://login.example.test/sign-in',
      'https://login.example.test.evil.example/sign-in',
      alwaysMatchingURL,
    );
    const hostileBroker = new SyntheticWebsiteLoginFillBroker(vaultFill);
    const hostilePrepare = vi.spyOn(hostileBroker, 'prepareWebsiteLoginFill');
    const hostileResult = await new TestVaultAutofillWorker(service, hostilePage, hostileBroker).fill(CREATOR_AGENT_ID, {
      assetId: 'synthetic-tab', accountId: ACCOUNT_ID,
    });
    expect(hostileResult.result).toMatchObject({ filled: false });
    expect(hostilePage.filledFields).toEqual({ username: '', password: '' });
    expect(hostilePrepare).not.toHaveBeenCalled();
  });
});
