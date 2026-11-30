// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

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
import { AgentPolicyGate } from '../../../../../../services/sulla-vault/src/localAuthority/AgentPolicyGate';
import { AgentCredentialAccess } from '../../../services/vaultAccessPolicy';
import { VaultAutofillWorker } from '../../../tools/integrations/vault_autofill';
import { VaultListWorker } from '../../../tools/integrations/vault_list';
import { WebsiteLoginAutofillHandler } from '../../../../main/startup/VaultTransferIpc';
import { AgentItemWriter } from '../../../../../../services/sulla-vault/src/localAuthority/AgentItemWriter';
import { HumanItemService } from '../../../../../../services/sulla-vault/src/localAuthority/HumanItemService';
import { IntegrationAccountService } from '../../../../../../services/sulla-vault/src/localAuthority/IntegrationAccountService';
import { WebsiteLoginFillService } from '../../../../../../services/sulla-vault/src/localAuthority/WebsiteLoginFillService';

const OWNER_ID = '22222222-2222-4222-8222-222222222222';
const AGENT_ID = 'planted-agent';
const OTHER_AGENT_ID = 'another-agent';
const HUMAN_AGENT_ID = 'qa-agent';
const WEBSITE_ORIGIN = 'https://login.example.test';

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
      return { rows: row ? [{ ...row, created_by_agent: this.createdByAgent.has(row.id) }] : [], rowCount: row ? 1 : 0 };
    }),
    findOwnedActiveForReveal: vi.fn(async([itemId, ownerId]: unknown[]) => {
      const row = this.rows.find(candidate => candidate.id === itemId && candidate.owner_user_id === ownerId);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }),
    updateHumanItemIfRevision: vi.fn(async([, ciphertext, encryptedItemKey, agentPolicy, integrationRef, itemId, ownerId, revision]: unknown[]) => {
      const row = this.rows.find(candidate => candidate.id === itemId && candidate.owner_user_id === ownerId && candidate.revision === revision);
      if (!row) return { rows: [], rowCount: 0 };
      row.ciphertext = ciphertext as Record<string, string>;
      row.encrypted_item_key = encryptedItemKey as Record<string, string>;
      row.agent_policy = agentPolicy as Record<string, unknown>;
      row.integration_ref = String(integrationRef);
      row.revision += 1;
      return { rows: [{ revision: row.revision }], rowCount: 1 };
    }),
    insertAgentIntegrationItem: vi.fn(async(values: unknown[]) => {
      const [id, ownerId, , ciphertext, encryptedItemKey, agentPolicy, integrationRef] = values as [string, string, unknown, Record<string, string>, Record<string, string>, Record<string, unknown>, string];
      this.rows.push({
        id,
        owner_user_id: ownerId,
        collection_id: null,
        ciphertext,
        encrypted_item_key: encryptedItemKey,
        agent_policy: agentPolicy,
        revision: 1,
        integration_ref: integrationRef,
      });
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
      const rows = this.rows
        .filter(row => row.owner_user_id === ownerId && row.integration_ref.startsWith(`${ String(integrationId) }/`) &&
          (accountFilter === null || row.integration_ref === `${ String(integrationId) }/${ String(accountFilter) }`))
        .map(row => ({ ...row, created_by_agent: this.createdByAgent.has(row.id) }));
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
  readonly requireBrokerIdentity = vi.fn();
  readonly requireDesktopIdentity = vi.fn();
  readonly requireGeneration = vi.fn();

  readonly host = {
    generation: this.generation,
    itemRepository: this.itemRepository,
    auditLogRepository: this.auditLogRepository,
    localStore: this.localStore,
    requireBrokerIdentity: this.requireBrokerIdentity,
    requireDesktopIdentity: this.requireDesktopIdentity,
    requireGeneration: this.requireGeneration,
    validateHumanSession: vi.fn(() => ({ csrf: 'synthetic-csrf', expiresAt: Date.now() + 60_000, phase: 'unlocked' })),
    auditHumanAction: vi.fn(async() => undefined),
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

  addHumanWebsiteLogin(): void {
    const accountId = 'human-login';
    const id = 'human-authored-item';
    const policy = {
      mode: 'agents', level: 'autofill', agents: [HUMAN_AGENT_ID], sites: [],
      expiresAt: null, askFirst: false, allowServerAgents: false,
    };
    this.rows.push({
      id,
      owner_user_id: OWNER_ID,
      collection_id: null,
      ciphertext: { synthetic: 'human-ciphertext' },
      encrypted_item_key: { synthetic: 'human-key' },
      agent_policy: policy,
      revision: 1,
      integration_ref: `website/${ accountId }`,
    });
    this.plaintextById.set(id, JSON.stringify({
      type: 'login',
      name: 'Human authored login',
      username: 'human-user',
      password: 'human-password',
      agentPolicy: policy,
      integration: {
        integrationId: 'website',
        accountId,
        properties: {
          account_label: 'Human authored login',
          website_url: `${ WEBSITE_ORIGIN }/sign-in`,
          llm_access: 'autofill',
          agents: JSON.stringify([HUMAN_AGENT_ID]),
          username: 'human-user',
          password: 'human-password',
        },
      },
    }));
  }

  removeAgentCreateMarker(itemId: string): void {
    this.createdByAgent.delete(itemId);
  }

  renameItem(itemId: string, name: string): void {
    const plaintext = this.plaintextById.get(itemId);
    if (!plaintext) throw new Error('Synthetic item is missing');
    const item = JSON.parse(plaintext) as Record<string, unknown>;
    item.name = name;
    this.plaintextById.set(itemId, JSON.stringify(item));
  }

  addLegacyAgentWebsiteLogin(): string {
    const accountId = 'legacy-agent-login';
    const id = 'legacy-agent-authored-item';
    const policy = {
      mode: 'agents', level: 'metadata', agents: [AGENT_ID], sites: [],
      expiresAt: null, askFirst: false, allowServerAgents: false,
    };
    this.rows.push({
      id,
      owner_user_id: OWNER_ID,
      collection_id: null,
      ciphertext: { synthetic: 'legacy-ciphertext' },
      encrypted_item_key: { synthetic: 'legacy-key' },
      agent_policy: policy,
      revision: 1,
      integration_ref: `website/${ accountId }`,
    });
    this.plaintextById.set(id, JSON.stringify({
      type: 'login',
      name: `website (${ accountId })`,
      username: 'legacy-user',
      password: 'legacy-password',
      agentPolicy: policy,
      integration: {
        integrationId: 'website',
        accountId,
        properties: {
          account_label: 'Legacy agent login',
          website_url: `${ WEBSITE_ORIGIN }/sign-in`,
          llm_access: 'full',
          agents: JSON.stringify([AGENT_ID]),
          username: 'legacy-user',
          password: 'legacy-password',
        },
      },
    }));
    return accountId;
  }
}

class SyntheticTabViewManager {
  readonly scripts: string[] = [];

  constructor(private readonly url = `${ WEBSITE_ORIGIN }/sign-in`) {}

  getWebContents(_tabId: string): { getURL: () => string } { return { getURL: () => this.url }; }

  async executeJavaScript(_tabId: string, script: string): Promise<unknown> {
    this.scripts.push(script);
    return this.scripts.length === 1
      ? { kty: 'RSA', alg: 'RSA-OAEP-256', n: 'synthetic-public-modulus', e: 'AQAB' }
      : true;
  }
}

class SyntheticWebsiteLoginFillBroker {
  readonly prepareWebsiteLoginFill = vi.fn(async() => ({
    version: 1 as const,
    encryptedKey: 'synthetic-encrypted-key',
    iv: 'synthetic-iv',
    ciphertext: 'synthetic-ciphertext',
    accountNameSafe: true,
  }));
}

class SyntheticWebsiteLoginFillCipher {
  readonly prepare = vi.fn(() => ({
    version: 1 as const,
    encryptedKey: 'synthetic-encrypted-key',
    iv: 'synthetic-iv',
    ciphertext: 'synthetic-ciphertext',
  }));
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

describe('agent-authored website login isolation', () => {
  it('hides planted website routing metadata, denies vault fill policy, and preserves a human-authored login', async() => {
    const store = new SyntheticAgentWebsiteStore();
    store.addHumanWebsiteLogin();
    const writer = new AgentItemWriter(store.host as any);
    const claims = { sub: OWNER_ID, agent_id: AGENT_ID, pod_id: 'test-pod' };

    await writer.setAgentIntegrationCredential('agent-service', 'synthetic-token', {
      claims, integrationId: 'website', accountId: 'planted-login', property: 'website_url', value: `${ WEBSITE_ORIGIN }/sign-in`,
    } as any);
    await writer.setAgentIntegrationCredential('agent-service', 'synthetic-token', {
      claims, integrationId: 'website', accountId: 'planted-login', property: 'username', value: 'planted-user',
    } as any);
    await writer.setAgentIntegrationCredential('agent-service', 'synthetic-token', {
      claims, integrationId: 'website', accountId: 'planted-login', property: 'password', value: 'planted-password',
    } as any);
    const plantedRow = store.rows.find(row => row.integration_ref === 'website/planted-login');
    expect(plantedRow).toBeDefined();
    const plantedPlaintext = JSON.parse(store.plaintextById.get(plantedRow!.id)!) as Record<string, any>;
    expect(plantedPlaintext.provenance).toEqual({ kind: 'agent', agentId: AGENT_ID });

    // Exercise the Vault-side fill boundary with a wider policy than an agent create normally grants.
    const fillPolicy = { ...plantedRow!.agent_policy, level: 'autofill' };
    plantedRow!.agent_policy = fillPolicy;
    plantedPlaintext.agentPolicy = fillPolicy;
    plantedPlaintext.name = 'Renamed agent-owned website login';
    const cipher = new SyntheticWebsiteLoginFillCipher();
    const vaultFill = new WebsiteLoginFillService(store.host as any, cipher as any);

    // Audit-marker defense remains effective for legacy agent items without encrypted provenance.
    delete plantedPlaintext.provenance;
    store.plaintextById.set(plantedRow!.id, JSON.stringify(plantedPlaintext));
    await expect(vaultFill.prepare('desktop-service', 'synthetic-token', {
      accountId: 'planted-login', publicKey: {}, agentId: AGENT_ID,
    })).rejects.toMatchObject({ code: 'policy_denied' });
    expect(cipher.prepare).not.toHaveBeenCalled();

    // A renamed synced/restored item has no local audit and no longer matches the legacy shape.
    // The encrypted provenance must still block Desktop-only fill on this device.
    plantedPlaintext.provenance = { kind: 'agent', agentId: AGENT_ID };
    store.plaintextById.set(plantedRow!.id, JSON.stringify(plantedPlaintext));
    store.removeAgentCreateMarker(plantedRow!.id);
    await expect(vaultFill.prepare('desktop-service', 'synthetic-token', {
      accountId: 'planted-login', publicKey: {}, agentId: AGENT_ID,
    })).rejects.toMatchObject({ code: 'policy_denied' });
    expect(cipher.prepare).not.toHaveBeenCalled();

    await expect(writer.setAgentIntegrationCredential('agent-service', 'synthetic-token', {
      claims, integrationId: 'website', accountId: 'planted-login', property: 'agents', value: '["another-agent"]',
    } as any)).rejects.toMatchObject({ code: 'policy_denied' });
    await expect(writer.setAgentIntegrationCredential('agent-service', 'synthetic-token', {
      claims, integrationId: 'website', accountId: 'planted-login', property: 'llm_access', value: 'full',
    } as any)).rejects.toMatchObject({ code: 'policy_denied' });
    await expect(writer.setAgentIntegrationCredential('agent-service', 'synthetic-token', {
      claims: { ...claims, agent_id: OTHER_AGENT_ID }, integrationId: 'website', accountId: 'human-login',
      property: 'website_url', value: 'https://evil.example.test',
    } as any)).rejects.toMatchObject({ code: 'policy_denied' });

    const accounts = new IntegrationAccountService(store.host as any);
    const planted = await accounts.integrationMetadata('desktop-service', 'synthetic-token', 'website', 'planted-login');
    expect(planted.accounts[0].properties).not.toHaveProperty('website_url');
    expect(planted.accounts[0].properties).not.toHaveProperty('agents');
    const human = await accounts.integrationMetadata('desktop-service', 'synthetic-token', 'website', 'human-login');
    expect(human.accounts[0].properties.website_url).toBe(WEBSITE_ORIGIN);

    // A human editor payload omits the hidden field; saving an existing item preserves provenance.
    const humanEdit = JSON.parse(store.plaintextById.get(plantedRow!.id)!) as Record<string, any>;
    delete humanEdit.provenance;
    humanEdit.name = 'Human renamed website login';
    const beforeHumanEditRevision = plantedRow!.revision;
    const saved = await new HumanItemService(store.host as any).saveHumanItem('synthetic-session', 'synthetic-csrf', {
      id: plantedRow!.id, revision: plantedRow!.revision, item: humanEdit as any,
    });
    expect(saved.revision).toBe(beforeHumanEditRevision + 1);
    const humanSavedPlaintext = JSON.parse(store.plaintextById.get(plantedRow!.id)!) as Record<string, any>;
    expect(humanSavedPlaintext.provenance).toEqual({ kind: 'agent', agentId: AGENT_ID });
    const afterHumanSave = await accounts.integrationMetadata('desktop-service', 'synthetic-token', 'website', 'planted-login');
    expect(afterHumanSave.accounts[0].properties).not.toHaveProperty('website_url');

    broker.integrationMetadata.mockImplementation((integrationId: string, accountId?: string) =>
      accounts.integrationMetadata('desktop-service', 'synthetic-token', integrationId, accountId));
    const service = new IntegrationService();
    const list = await new TestVaultListWorker(service).list(OTHER_AGENT_ID);
    expect(list.responseString).toBe('No saved website credentials found in the vault.');
    expect(list.responseString).not.toContain('planted-login');

    const tabs = new SyntheticTabViewManager();
    const relay = new SyntheticWebsiteLoginFillBroker();
    const autofill = new TestVaultAutofillWorker(service, tabs, relay);
    const plantedFill = await autofill.fill(OTHER_AGENT_ID, { assetId: 'synthetic-tab', accountId: 'planted-login' });
    expect(plantedFill.successBoolean).toBe(false);
    expect(plantedFill.result).toMatchObject({ filled: false, reason: 'missing_url' });
    expect(tabs.scripts).toHaveLength(0);
    expect(relay.prepareWebsiteLoginFill).not.toHaveBeenCalled();

    const humanFill = await autofill.fill(HUMAN_AGENT_ID, { assetId: 'synthetic-tab', accountId: 'human-login' });
    expect(humanFill.successBoolean).toBe(true);
    expect(humanFill.result).toMatchObject({ filled: true, accountName: 'Human authored login' });
    expect(relay.prepareWebsiteLoginFill).toHaveBeenCalledTimes(1);

    await expect(vaultFill.prepare('desktop-service', 'synthetic-token', {
      accountId: 'planted-login', publicKey: {}, agentId: OTHER_AGENT_ID,
    })).rejects.toMatchObject({ code: 'policy_denied' });
    expect(cipher.prepare).not.toHaveBeenCalled();

    const humanAction = await vaultFill.prepare('desktop-service', 'synthetic-token', {
      accountId: 'human-login', publicKey: {}, agentId: HUMAN_AGENT_ID, displayNameCandidate: 'Human authored login',
    });
    expect(humanAction.accountNameSafe).toBe(true);
    expect(cipher.prepare).toHaveBeenCalledTimes(1);
  });

  it('hides a legacy website agent item without provenance or a local audit row', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const accountId = store.addLegacyAgentWebsiteLogin();
    const accounts = new IntegrationAccountService(store.host as any);
    const metadata = await accounts.integrationMetadata('desktop-service', 'synthetic-token', 'website', accountId);

    expect(metadata.accounts[0].properties).not.toHaveProperty('website_url');
    expect(metadata.accounts[0].properties).not.toHaveProperty('agents');

    const legacyRow = store.rows.find(row => row.integration_ref === `website/${ accountId }`)!;
    const legacyPlaintext = JSON.parse(store.plaintextById.get(legacyRow.id)!) as Record<string, any>;
    expect(new AgentPolicyGate().allows(legacyPlaintext.agentPolicy, {
      agentId: AGENT_ID, level: 'autofill', host: 'login.example.test', onServer: false,
    }).allowed).toBe(false);

    // Simulate a stale/widened public policy column; the encrypted legacy shape must still refuse fill.
    legacyRow.agent_policy = { ...legacyRow.agent_policy, level: 'autofill' };
    const legacyCipher = new SyntheticWebsiteLoginFillCipher();
    const legacyFill = new WebsiteLoginFillService(store.host as any, legacyCipher as any);
    await expect(legacyFill.prepare('desktop-service', 'synthetic-token', {
      accountId, publicKey: {}, agentId: AGENT_ID,
    })).rejects.toMatchObject({ code: 'policy_denied' });
    expect(legacyCipher.prepare).not.toHaveBeenCalled();

    broker.integrationMetadata.mockImplementation((integrationId: string, requestedAccountId?: string) =>
      accounts.integrationMetadata('desktop-service', 'synthetic-token', integrationId, requestedAccountId));
    const service = new IntegrationService();
    const list = await new TestVaultListWorker(service).list(AGENT_ID);
    expect(list.responseString).not.toContain(accountId);
    expect(list.responseString).toBe('No saved website credentials found in the vault.');

    const tabs = new SyntheticTabViewManager();
    const relay = new SyntheticWebsiteLoginFillBroker();
    const fill = await new TestVaultAutofillWorker(service, tabs, relay).fill(AGENT_ID, {
      assetId: 'synthetic-tab', accountId,
    });
    expect(fill.successBoolean).toBe(false);
    expect(fill.result).toMatchObject({ filled: false });
    expect(tabs.scripts).toHaveLength(0);
    expect(relay.prepareWebsiteLoginFill).not.toHaveBeenCalled();
  });
});
