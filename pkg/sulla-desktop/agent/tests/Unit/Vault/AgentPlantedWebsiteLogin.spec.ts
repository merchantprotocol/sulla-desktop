// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { runInNewContext } from 'node:vm';
import { webcrypto } from 'node:crypto';
import { TextDecoder } from 'node:util';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { SyntheticLoginFillWorld } from '../../Support/Vault/SyntheticLoginFillWorld';

const broker = vi.hoisted(() => ({ integrationMetadata: vi.fn(), integrationMetadataForAgent: vi.fn(), createItem: vi.fn(), issueLocalBrokerContext: vi.fn() }));
const loggingMock = vi.hoisted(() => ({ log: vi.fn(), warn: vi.fn(), error: vi.fn() }));
const viewManager = vi.hoisted(() => ({ createView: vi.fn(), destroyView: vi.fn(), wakeView: vi.fn(), getWebContents: vi.fn() }));

vi.mock('@pkg/main/SleepPreventionService', () => ({ acquireChatActivity: vi.fn(), releaseChatActivity: vi.fn() }));
vi.mock('../../../services/WebSocketClientService', () => ({ getWebSocketClientService: () => ({ send: vi.fn() }) }));
vi.mock('../../../database/RedisClient', () => ({ redisClient: { get: async() => null } }));
vi.mock('../../../database/models/WorkflowPendingCompletionModel', () => ({
  WorkflowPendingCompletionModel: { findPending: async() => [] },
}));
vi.mock('../../../database/models/WorkflowCheckpointModel', () => ({
  WorkflowCheckpointModel: { saveCheckpoint: async() => undefined },
}));
vi.mock('../../../database/models/WorkflowExecutionModel', () => ({
  WorkflowExecutionModel: { acquireLease: async() => ({}), renewHeartbeat: async() => ({}), settle: async() => true },
}));

vi.mock('electron', () => {
  const app = { on: vi.fn(), isPackaged: false, getPath: vi.fn(() => '/tmp') };
  const safeStorage = { isEncryptionAvailable: vi.fn(() => true), decryptString: vi.fn(), encryptString: vi.fn() };
  const session = { fromPartition: vi.fn() };
  return { default: { app, safeStorage, session }, app, safeStorage, session };
});
vi.mock('@pkg/agent/database/models/IntegrationValueModel', () => ({ IntegrationValueModel: {} }));
vi.mock('@pkg/utils/logging', () => ({ default: { sulla: loggingMock } }));
vi.mock('@pkg/window/agentWindowTrust', () => ({ agentWindowFromSender: vi.fn(), isAgentWindowSender: vi.fn(() => false) }));
vi.mock('@pkg/window/browserTabViewManager', () => ({ BrowserTabViewManager: { getInstance: () => viewManager } }));
vi.mock('@pkg/agent/services/ExtensionService', () => ({
  getExtensionService: () => ({ initialize: async() => undefined, getExtensionIntegrations: () => [] }),
}));
vi.mock('../../../services/VaultKeyService', () => ({ getVaultKeyService: vi.fn(() => ({ isUnlocked: () => true })) }));
vi.mock('../../../../vault-broker', () => ({
  usesContainerVaultAuthority: () => true,
  configuredVaultBrokerProvider: {
    issueLocalBrokerContext: broker.issueLocalBrokerContext,
    requireConfiguredCredentialBroker: () => ({
      integrationMetadata: broker.integrationMetadata,
      integrationMetadataForAgent: broker.integrationMetadataForAgent,
      createItem: broker.createItem,
    }),
  },
}));

import { PlaybookController } from '../../../controllers/PlaybookController';
import { ToolRegistry, toolRegistry } from '../../../tools/registry';
import type { WorkflowPlaybookState } from '../../../workflow/types';
import { getIntegrationService, IntegrationService } from '../../../services/IntegrationService';
import { AgentCredentialAccess } from '../../../services/vaultAccessPolicy';
import { VaultAutofillWorker } from '../../../tools/integrations/vault_autofill';
import { VaultListWorker } from '../../../tools/integrations/vault_list';
import { VaultCreatePasswordWorker } from '../../../tools/integrations/vault_create_password';
import { IntegrationGetCredentialsWorker } from '../../../tools/integrations/vault_read_secrets';
import { IntegrationIsEnabledWorker } from '../../../tools/integrations/integration_is_enabled';
import { ListIntegrationAccountsWorker } from '../../../tools/integrations/list_vault_accounts';
import { SetActiveIntegrationAccountWorker } from '../../../tools/integrations/set_active_integration_account';
import { WebsiteAccountVisibility } from '../../../tools/integrations/WebsiteAccountVisibility';
import { WebsiteLoginAutofillHandler } from '../../../../main/startup/VaultTransferIpc';
import { TabCaller } from '../../../../main/browserTabs/TabCaller';
import { LocalVaultBrokerClientSupport } from '../../../../vault-broker/LocalVaultBrokerClientSupport';
import type { ToolExecutionContext } from '../../../tools/executionContext';
import { tabRegistry } from '../../../../main/browserTabs/TabRegistry';
import { AgentItemWriter } from '../../../../../../services/sulla-vault/src/localAuthority/AgentItemWriter';
import { HumanItemService } from '../../../../../../services/sulla-vault/src/localAuthority/HumanItemService';
import { IntegrationAccountService } from '../../../../../../services/sulla-vault/src/localAuthority/IntegrationAccountService';
import { WebsiteLoginFillService } from '../../../../../../services/sulla-vault/src/localAuthority/WebsiteLoginFillService';

import { AgentAwarenessPolicy } from '../../../services/AgentAwarenessPolicy';
import { integrationsToolManifests } from '../../../tools/integrations/manifests';
import { toolDecisionPort } from '../../../tools/toolDecisionPort';
import type { BaseThreadState } from '../../../nodes/Graph';
import { buildGraphToolHandler } from '../../../../main/graphToolSurface';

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
  item_type: string;
  updated_at: string;
  deleted_at?: string | null;
  ciphertext: Record<string, string>;
  encrypted_item_key: Record<string, string>;
  agent_policy: Record<string, unknown>;
  revision: number;
  integration_ref: string | null;
}

class SyntheticAgentWebsiteStore {
  readonly rows: SyntheticCredentialRow[] = [];
  readonly plaintextById = new Map<string, string>();
  readonly createdByAgent = new Map<string, string>();
  readonly generation = 1;
  readonly userId = OWNER_ID;
  readonly userKey = new Uint8Array([1, 2, 3]);

  readonly itemRepository = {
    insertAgentItem: vi.fn(async(values: unknown[]) => {
      const [id, ownerId, itemType, ciphertext, encryptedItemKey, agentPolicy] = values as [string, string, string, Record<string, string>, Record<string, string>, Record<string, unknown>];
      this.rows.push({ id, owner_user_id: ownerId, collection_id: null, ciphertext, encrypted_item_key: encryptedItemKey,
        item_type: itemType, updated_at: new Date(Date.now() + this.rows.length).toISOString(), agent_policy: agentPolicy, revision: 1, integration_ref: null });
      return { rows: [{ revision: 1 }], rowCount: 1 };
    }),
    findOwnedActiveForAgentUpdate: vi.fn(async([id, ownerId]: unknown[]) => {
      const row = this.rows.find(candidate => candidate.id === id && candidate.owner_user_id === ownerId);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }),
    updateOwnedCiphertextIfRevision: vi.fn(async([ciphertext, encryptedItemKey, id, ownerId, revision]: unknown[]) => {
      const row = this.rows.find(candidate => candidate.id === id && candidate.owner_user_id === ownerId && candidate.revision === revision);
      if (!row) return { rows: [], rowCount: 0 };
      row.ciphertext = ciphertext as Record<string, string>;
      row.encrypted_item_key = encryptedItemKey as Record<string, string>;
      row.revision += 1;
      return { rows: [{ revision: row.revision }], rowCount: 1 };
    }),
    updateOwnedCiphertextAndPolicyIfRevision: vi.fn(async([ciphertext, encryptedItemKey, agentPolicy, id, ownerId, revision]: unknown[]) => {
      const row = this.rows.find(candidate => candidate.id === id && candidate.owner_user_id === ownerId && candidate.revision === revision);
      if (!row) return { rows: [], rowCount: 0 };
      Object.assign(row, { ciphertext, encrypted_item_key: encryptedItemKey, agent_policy: agentPolicy, revision: row.revision + 1 });
      return { rows: [{ revision: row.revision }], rowCount: 1 };
    }),
    findOwnedIntegrationCredential: vi.fn(async([ownerId, integrationRef]: unknown[]) => {
      const row = this.rows.find(candidate => candidate.owner_user_id === ownerId && candidate.integration_ref === integrationRef);
      return { rows: row ? [{ ...row, created_by_agent: this.createdByAgent.has(row.id) }] : [], rowCount: row ? 1 : 0 };
    }),
    findOwnedHumanWebsiteLogin: vi.fn(async([id, ownerId]: unknown[]) => {
      const row = this.rows.find(candidate => candidate.id === id && candidate.owner_user_id === ownerId &&
        candidate.collection_id === null && !candidate.deleted_at && candidate.item_type === 'login' && candidate.integration_ref === null &&
        !this.createdByAgent.has(candidate.id));
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }),
    findOwnedLinkedHumanWebsiteLogin: vi.fn(async([ownerId, integrationRef]: unknown[]) => {
      const row = this.rows.find(candidate => candidate.owner_user_id === ownerId && candidate.integration_ref === integrationRef &&
        candidate.collection_id === null && !candidate.deleted_at && candidate.item_type === 'login' && !this.createdByAgent.has(candidate.id));
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }),
    insertAgentIntegrationItem: vi.fn(async(values: unknown[]) => {
      const [id, ownerId, itemType, ciphertext, encryptedItemKey, agentPolicy, integrationRef] = values as [string, string, string, Record<string, string>, Record<string, string>, Record<string, unknown>, string];
      this.rows.push({ id, owner_user_id: ownerId, collection_id: null, ciphertext, encrypted_item_key: encryptedItemKey,
        item_type: itemType, updated_at: new Date(Date.now() + this.rows.length).toISOString(), agent_policy: agentPolicy, revision: 1, integration_ref: integrationRef });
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
    findOwnedActiveForReveal: vi.fn(async([id, ownerId]: unknown[]) => {
      const row = this.rows.find(candidate => candidate.id === id && candidate.owner_user_id === ownerId);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }),
    updateHumanItemIfRevision: vi.fn(async([, ciphertext, encryptedItemKey, agentPolicy, integrationRef, id, ownerId, revision]: unknown[]) => {
      const row = this.rows.find(candidate => candidate.id === id && candidate.owner_user_id === ownerId && candidate.revision === revision);
      if (!row) return { rows: [], rowCount: 0 };
      Object.assign(row, { ciphertext, encrypted_item_key: encryptedItemKey, agent_policy: agentPolicy, integration_ref: integrationRef, revision: row.revision + 1 });
      return { rows: [{ revision: row.revision }], rowCount: 1 };
    }),
    listIntegrationMetadata: vi.fn(async([ownerId, integrationId, accountFilter, scopeIntegrationId, scopeAccountId]: unknown[]) => {
      const rows = this.rows.filter(row => {
        const agentIntegration = !!row.integration_ref?.startsWith(`${ String(integrationId) }/`);
        const humanLogin = integrationId === 'website' && row.item_type === 'login' && !this.createdByAgent.has(row.id);
        const accountMatches = accountFilter === null || row.integration_ref === `${ String(integrationId) }/${ String(accountFilter) }` ||
          (humanLogin && `item-${ row.id }` === accountFilter);
        const scopeAccountMatches = scopeAccountId === null || row.integration_ref === `${ String(integrationId) }/${ String(scopeAccountId) }` ||
          (humanLogin && `item-${ row.id }` === scopeAccountId);
        return row.owner_user_id === ownerId && row.collection_id === null && !row.deleted_at &&
          (agentIntegration || humanLogin) && accountMatches && scopeAccountMatches &&
          (scopeIntegrationId === null || scopeIntegrationId === integrationId);
      }).map(row => ({ ...row, created_by_agent: this.createdByAgent.has(row.id) }))
        .sort((left, right) => right.updated_at.localeCompare(left.updated_at) || left.id.localeCompare(right.id));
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
    recordAgentCreated: vi.fn(async(values: unknown[]) => {
      const [, itemId, , metadata] = values as [string, string, string, { agentId: string }];
      this.createdByAgent.set(itemId, metadata.agentId);
      return { rows: [], rowCount: 1 };
    }),
    wasCreatedByAgentForUpdate: vi.fn(async([itemId, agentId]: unknown[]) => {
      const created = this.createdByAgent.get(String(itemId)) === agentId;
      return { rows: created ? [{ exists: true }] : [], rowCount: created ? 1 : 0 };
    }),
    recordAgentUpdated: vi.fn(async() => ({ rows: [], rowCount: 1 })),
    wasCreatedByAnyAgent: vi.fn(async([itemId]: unknown[]) => {
      const created = this.createdByAgent.has(String(itemId));
      return { rows: created ? [{ exists: true }] : [], rowCount: created ? 1 : 0 };
    }),
  };

  /** A login the human saved in the Passwords UI; agents never created it. */
  plantHumanItem(id: string, integrationRef: string | null, plaintext: Record<string, unknown>): void {
    const encryptedPolicy = plaintext.agentPolicy && typeof plaintext.agentPolicy === 'object'
      ? plaintext.agentPolicy as Record<string, unknown>
      : { mode: 'agents', level: 'autofill', agents: [], sites: [], expiresAt: null, askFirst: false, allowServerAgents: false };
    this.rows.push({ id, owner_user_id: OWNER_ID, collection_id: null, ciphertext: { synthetic: 'ciphertext' },
      encrypted_item_key: { synthetic: 'key' }, item_type: typeof plaintext.type === 'string' ? plaintext.type : 'login',
      updated_at: new Date(Date.now() + this.rows.length).toISOString(), agent_policy: structuredClone(encryptedPolicy),
      revision: 1, integration_ref: integrationRef });
    this.plaintextById.set(id, JSON.stringify(plaintext));
  }

  readonly localStore = { findActiveAccount: vi.fn(async() => ({ rows: [] })) };
  readonly host = {
    generation: this.generation,
    itemRepository: this.itemRepository,
    auditLogRepository: this.auditLogRepository,
    localStore: this.localStore,
    db: {},
    validateHumanSession: vi.fn(() => ({ phase: 'unlocked' })),
    auditHumanAction: vi.fn(async() => undefined),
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
  readonly isolatedScripts: string[] = [];
  readonly filledFields = { username: '', password: '' };
  private readonly isolatedForm: SyntheticLoginFillWorld;
  private readonly pageWindow: Record<string, any>;

  constructor(
    private readonly url: string,
    pageUrl = url,
    private readonly pageUrlConstructor: typeof URL = URL,
  ) {
    const location = new URL(pageUrl);
    this.isolatedForm = new SyntheticLoginFillWorld(this.filledFields, pageUrl, location.protocol === 'https:' ? webcrypto : undefined);
    this.pageWindow = {
      // Plain-http pages are not secure contexts and have no crypto.subtle.
      crypto: location.protocol === 'https:' ? webcrypto : {},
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
        // GuestBridgePreload marks the fields before a vault fill; the fill script refuses without it.
        markCredentialField: () => true,
        setValue: (handle: string, value: string) => {
          if (handle === 'username') this.filledFields.username = value;
          if (handle === 'password') this.filledFields.password = value;
          return true;
        },
      },
    };
  }

  currentUrl(): string { return this.url; }

  /** BrowserTabViewManager.wakeView: this synthetic tab never sleeps. */
  wakeView(_tabId: string): void {}

  getWebContents(_tabId: string) {
    return {
      getURL: () => this.url,
      mainFrame: { origin: new URL(this.url).origin },
      executeJavaScriptInIsolatedWorld: async(_worldId: number, scripts: Array<{ code: string }>) => {
        this.isolatedScripts.push(scripts[0].code);
        return this.isolatedForm.run(scripts[0].code);
      },
    };
  }

  async executeJavaScript(_tabId: string, script: string): Promise<unknown> {
    this.scripts.push(script);
    return runInNewContext(script, { window: this.pageWindow, TextDecoder, URL: this.pageUrlConstructor });
  }
}

class SyntheticWebsiteLoginFillBroker {
  constructor(private readonly fillService: WebsiteLoginFillService) {}

  async prepareWebsiteLoginFill(accountId: string, publicKey: unknown, tabOrigin: string, displayNameCandidate?: string, agentId?: string, humanItem?: boolean) {
    return this.fillService.prepare('desktop-service', 'synthetic-token', {
      accountId, humanItem, publicKey, tabOrigin, displayNameCandidate, agentId,
    });
  }
}

function fixtureContext(agentId: string): ToolExecutionContext {
  return { sub: OWNER_ID, agent_id: agentId, pod_id: 'synthetic-pod' } as ToolExecutionContext;
}

function wireMetadata(accounts: IntegrationAccountService): void {
  broker.integrationMetadata.mockReset().mockImplementation((integrationId: string, accountId?: string) =>
    accounts.integrationMetadata('desktop-service', 'synthetic-token', integrationId, accountId));
  broker.integrationMetadataForAgent.mockReset().mockImplementation((context: ToolExecutionContext, integrationId: string, accountId?: string) => {
    const { input } = LocalVaultBrokerClientSupport.agentMetadataRequest(context, integrationId, accountId);
    return accounts.integrationMetadataForAgent('desktop-service', 'synthetic-token', input.claims, integrationId, input.accountId);
  });
}

const sharedAutofillPolicy = () => ({
  mode: 'agents', level: 'autofill', agents: [], sites: [], expiresAt: null, askFirst: false, allowServerAgents: false,
});

/** Graph tool state as a routed chat carries it: agentId is the identity, wsChannel the transport. */
function graphMetadata(agentId: string): Record<string, string> {
  return { agentId, wsChannel: agentId, threadId: agentId };
}

class TestVaultListWorker extends VaultListWorker {
  constructor(service: IntegrationService) { super(() => service); }

  list(agentId: string, metadata: Record<string, string> = graphMetadata(agentId), verifiedAgentId?: string) {
    this.setState({ metadata } as any);
    const identity = verifiedAgentId ?? metadata.agentId;
    this.executionContext = identity ? fixtureContext(identity) : undefined;
    return (this as any)._validatedCall({});
  }
}

class TestVaultAutofillWorker extends VaultAutofillWorker {
  constructor(service: IntegrationService, private readonly tabs: SyntheticTabViewManager, fillBroker: SyntheticWebsiteLoginFillBroker, vaultIsUnlocked = true) {
    const access = new AgentCredentialAccess();
    super(() => service, (websiteService, credentialAccess) => new WebsiteLoginAutofillHandler(
      () => websiteService,
      tabs as any,
      () => vaultIsUnlocked,
      credentialAccess,
      () => fillBroker,
    ), access, undefined, undefined, tabs as any);
  }

  fill(agentId: string, input: unknown, metadata: Record<string, string> = graphMetadata(agentId), verifiedAgentId?: string) {
    this.setState({ metadata } as any);
    const identity = verifiedAgentId ?? metadata.agentId;
    this.executionContext = identity ? fixtureContext(identity) : undefined;
    const assetId = typeof (input as { assetId?: unknown })?.assetId === 'string' ? (input as { assetId: string }).assetId : '';
    if (assetId) {
      const existing = tabRegistry.list().find(tab => tab.assetId === assetId);
      if (existing) tabRegistry.close(existing.assetId);
      const caller = TabCaller.fromToolState({ metadata });
      tabRegistry.open({ assetId, origin: 'agent', url: this.tabs.currentUrl(), caller });
    }
    return (this as any)._validatedCall(input);
  }
}

beforeEach(() => {
  for (const tab of tabRegistry.list()) tabRegistry.close(tab.assetId);
  viewManager.createView.mockClear();
  viewManager.destroyView.mockClear();
  viewManager.wakeView.mockClear();
});

describe('agent-created website logins', () => {
  it('lets an agent create, list, and autofill its website login on the same host while refusing site mismatches', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const writer = new AgentItemWriter(store.host as any);
    const claims = { sub: OWNER_ID, agent_id: CREATOR_AGENT_ID, pod_id: 'synthetic-pod', credential_scope: { integration_id: 'website' } };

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

    // Agent writes to these policy controls stay refused.
    await expect(writer.setAgentIntegrationCredential('agent-service', 'synthetic-token', {
      claims, integrationId: 'website', accountId: ACCOUNT_ID, property: 'agents', value: '["another-agent"]',
    } as any)).rejects.toMatchObject({ code: 'policy_denied' });
    await expect(writer.setAgentIntegrationCredential('agent-service', 'synthetic-token', {
      claims, integrationId: 'website', accountId: ACCOUNT_ID, property: 'llm_access', value: 'none',
    } as any)).rejects.toMatchObject({ code: 'policy_denied' });

    const accounts = new IntegrationAccountService(store.host as any);
    wireMetadata(accounts);
    const service = new IntegrationService();

    const listedMetadata = await service.getIntegrationValue('website', 'website_url', ACCOUNT_ID, { strict: true });
    expect(listedMetadata?.value).toBe('https://login.example.test');
    const creatorList = await new TestVaultListWorker(service).list(CREATOR_AGENT_ID);
    expect(creatorList.responseString).toContain('Saved login: https://login.example.test');
    expect(creatorList.responseString).not.toContain(USERNAME);
    expect(creatorList.responseString).not.toContain(PASSWORD);

    const vaultFill = new WebsiteLoginFillService(store.host as any);
    const matchingTab = new SyntheticTabViewManager('http://login.example.test/sign-in');
    const matchingBroker = new SyntheticWebsiteLoginFillBroker(vaultFill);
    const matchingResult = await new TestVaultAutofillWorker(service, matchingTab, matchingBroker).fill(CREATOR_AGENT_ID, {
      assetId: 'synthetic-tab', accountId: ACCOUNT_ID,
    });
    expect(matchingResult.result).toMatchObject({ filled: true, origin: 'http://login.example.test' });
    expect(matchingTab.filledFields).toEqual({ username: USERNAME, password: PASSWORD });
    // Plain-http page: filled from the trusted side through an isolated world, no page scripts.
    expect(matchingTab.scripts).toHaveLength(0);
    expect(matchingTab.isolatedScripts).toHaveLength(1);

    // risk: permissions — a login an agent built with set_credential is its creator's only, like
    // one saved with vault/create_password. (The absent-list any-agent default is for human items.)
    const stored = JSON.parse(store.plaintextById.get(store.rows[0].id)!);
    expect(stored.integration.properties).toMatchObject({ agents: JSON.stringify([CREATOR_AGENT_ID]), llm_access: 'autofill' });
    expect(stored.agentPolicy).toMatchObject({ mode: 'agents', level: 'autofill', agents: [CREATOR_AGENT_ID], sites: ['login.example.test'] });
    const anotherAgentList = await new TestVaultListWorker(service).list(OTHER_AGENT_ID);
    expect(anotherAgentList.responseString).not.toContain(ACCOUNT_ID);
    const anotherAgentTab = new SyntheticTabViewManager('https://login.example.test/sign-in');
    const anotherAgentFill = await new TestVaultAutofillWorker(
      service, anotherAgentTab, new SyntheticWebsiteLoginFillBroker(vaultFill),
    ).fill(OTHER_AGENT_ID, { assetId: 'synthetic-tab', accountId: ACCOUNT_ID });
    expect(anotherAgentFill.result).toMatchObject({ filled: false, reason: 'not_found' });
    expect(anotherAgentTab.filledFields).toEqual({ username: '', password: '' });
    const metadata = await accounts.integrationMetadata('desktop-service', 'synthetic-token', 'website');
    expect(metadata.activeAccountId).toBeUndefined();

    // A human-created website login without an agents list keeps the any-agent default.
    store.plantHumanItem('11111111-1111-4111-8111-111111111119', 'website/human-shared', {
      type: 'login', name: 'Human shared', agentPolicy: sharedAutofillPolicy(), integration: { integrationId: 'website', accountId: 'human-shared', properties: {
        website_url: 'https://shared.example.test/login', account_label: 'Human shared', username: 'human-user', password: 'human-password',
      } },
    });
    expect((await new TestVaultListWorker(service).list(OTHER_AGENT_ID)).responseString).toContain('Saved login: https://shared.example.test');

    const mismatchedTab = new SyntheticTabViewManager('https://evil.example.test/login');
    const mismatchedBroker = new SyntheticWebsiteLoginFillBroker(vaultFill);
    const mismatchedResult = await new TestVaultAutofillWorker(service, mismatchedTab, mismatchedBroker).fill(CREATOR_AGENT_ID, {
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

describe('agent logins saved with vault/create_password (A13)', () => {
  const claims = { sub: OWNER_ID, agent_id: CREATOR_AGENT_ID, pod_id: 'synthetic-pod', credential_scope: { integration_id: 'website' } };

  function wire(store: SyntheticAgentWebsiteStore) {
    const writer = new AgentItemWriter(store.host as any);
    const accounts = new IntegrationAccountService(store.host as any);
    wireMetadata(accounts);
    broker.createItem.mockReset().mockImplementation((_context: unknown, input: Record<string, unknown>) =>
      writer.createAgentVaultItem('agent-service', 'synthetic-token', { ...input, claims } as any));
    const fill = new WebsiteLoginFillService(store.host as any);
    return { writer, accounts, service: new IntegrationService(), fill };
  }

  async function createPassword(input: Record<string, unknown>) {
    const tool = new VaultCreatePasswordWorker();
    tool.executionContext = { sub: OWNER_ID } as any;
    return (tool as any)._validatedCall(input);
  }

  async function fillAs(agentId: string, service: IntegrationService, fill: WebsiteLoginFillService, input: Record<string, unknown>) {
    const tab = new SyntheticTabViewManager('https://login.example.test/sign-in');
    const result = await new TestVaultAutofillWorker(service, tab, new SyntheticWebsiteLoginFillBroker(fill)).fill(agentId, input);
    return { result, tab };
  }

  // risk: sign-in and permissions — the documented create path must give the creator a usable login, and only the creator.
  it('lists and autofills an agent-created login for its creator only, uses a fixed label, and never returns the secret', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const { accounts, service, fill } = wire(store);

    const created = await createPassword({ title: 'Staging admin', username: USERNAME, password: PASSWORD, url: WEBSITE_URL });

    expect(created.successBoolean).toBe(true);
    expect(created.responseString).toContain('https://login.example.test');
    expect(created.responseString).toContain('vault/autofill');
    const writeResult = await broker.createItem.mock.results[0].value;
    const metadata = await accounts.integrationMetadata('desktop-service', 'synthetic-token', 'website');
    expect(metadata.accounts).toHaveLength(1);
    expect(metadata.accounts[0].label).toBe('Saved login');
    expect(JSON.parse(metadata.accounts[0].properties.agents)).toEqual([CREATOR_AGENT_ID]);

    const creatorList = await new TestVaultListWorker(service).list(CREATOR_AGENT_ID);
    expect(creatorList.responseString).toContain('Saved login: https://login.example.test');

    const creatorFill = await fillAs(CREATOR_AGENT_ID, service, fill, { assetId: 'synthetic-tab', origin: 'https://login.example.test' });
    expect(creatorFill.result.result).toMatchObject({ filled: true, accountName: 'Saved login', origin: 'https://login.example.test' });
    expect(creatorFill.tab.filledFields).toEqual({ username: USERNAME, password: PASSWORD });

    const otherList = await new TestVaultListWorker(service).list(OTHER_AGENT_ID);
    expect(otherList.responseString).not.toContain('https://login.example.test');
    const otherFill = await fillAs(OTHER_AGENT_ID, service, fill, { assetId: 'synthetic-tab', origin: 'https://login.example.test' });
    expect(otherFill.result.result).toMatchObject({ filled: false, reason: 'not_found' });
    expect(otherFill.result.error).toBe((await fillAs(OTHER_AGENT_ID, service, fill, { assetId: 'synthetic-tab', origin: 'https://login.example.test', accountId: 'missing-login' })).result.error);
    expect(otherFill.tab.scripts).toHaveLength(0);
    expect(otherFill.tab.filledFields).toEqual({ username: '', password: '' });

    for (const response of [created, writeResult, metadata, creatorList, creatorFill.result, otherList, otherFill.result]) {
      expect(JSON.stringify(response)).not.toContain(PASSWORD);
      expect(JSON.stringify(response)).not.toContain(USERNAME);
    }
  });

  it('never falls back to owner metadata from a contextless projected tool call (R7-04)', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const { service } = wire(store);
    await createPassword({ title: 'Synthetic creator login', username: USERNAME, password: PASSWORD, url: WEBSITE_URL });
    const row = store.rows[0];
    const accountId = row.integration_ref!.slice('website/'.length);
    const tool = 'vault_list';
    const state = { metadata: {
      ...graphMetadata(CREATOR_AGENT_ID), wsChannel: 'unrelated-transport',
      allowedToolNames: [tool], options: {},
    } } as BaseThreadState;
    const dispatch = (executionContext?: ToolExecutionContext) => buildGraphToolHandler(
      [tool],
      async() => {
        const worker = new VaultListWorker(() => service);
        worker.name = tool;
        worker.schemaDef = integrationsToolManifests.find(entry => entry.name === tool)!.schemaDef!;
        return worker;
      },
      { state, executionContext, resolveClerkCaller: async() => ({}), executionTarget: () => undefined },
      new AgentAwarenessPolicy(),
    );
    const extra = { signal: new AbortController().signal };
    const context = fixtureContext(CREATOR_AGENT_ID);
    const approval = vi.spyOn(toolDecisionPort.resolve(), 'requiresApproval').mockResolvedValue(false);
    try {
      const verified = dispatch(context);
      const allowed = await verified({ tool }, extra);
      expect(allowed.isError).toBe(false);
      expect(allowed.content[0].text).toContain(accountId);

      // A trusted graph that can obtain a context preserves functionality.
      broker.issueLocalBrokerContext.mockResolvedValueOnce(context);
      expect(await dispatch()({ tool }, extra)).toEqual(allowed);
      expect(broker.issueLocalBrokerContext).toHaveBeenLastCalledWith(expect.objectContaining({
        agentId: CREATOR_AGENT_ID,
        threadId: CREATOR_AGENT_ID,
        credentialScope: { integration_id: 'website' },
      }));

      // Expire the rule without changing the legacy discovery properties.
      row.agent_policy = { ...row.agent_policy, expiresAt: '2000-01-01T00:00:00.000Z' };
      expect((await verified({ tool }, extra)).content[0].text).not.toContain(accountId);

      // Owner settings can still see the expired row; the projected tool cannot.
      expect((await service.getAccounts('website')).map(account => account.account_id)).toEqual([accountId]);
      broker.integrationMetadata.mockClear();
      broker.issueLocalBrokerContext.mockRejectedValueOnce(new Error('Synthetic context issuer unavailable'));
      const contextless = await dispatch()({ tool }, extra);
      expect.soft(contextless).toMatchObject({ isError: true, content: [{ text: 'Unable to list website credentials.' }] });
      expect(broker.integrationMetadata).not.toHaveBeenCalled();
    } finally {
      approval.mockRestore();
    }
  });

  it('scopes a native workflow vault tool call and fails closed if the issuer is unavailable (R8-01)', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const { service } = wire(store);
    await createPassword({ title: 'Workflow creator login', username: USERNAME, password: PASSWORD, url: WEBSITE_URL });
    const accountId = store.rows[0].integration_ref!.slice('website/'.length);
    expect((await service.getAccounts('website')).map(account => account.account_id)).toEqual([accountId]);

    const toolName = 'vault_list';
    const nodeId = 'website-list';
    const registry = new ToolRegistry();
    registry.registerManifests(integrationsToolManifests.filter(entry => entry.name === toolName));
    const runAs = async(agentId: string) => {
      const now = new Date().toISOString();
      const activeWorkflow: WorkflowPlaybookState = {
        workflowId: 'synthetic-workflow', executionId: 'synthetic-execution',
        definition: {
          id: 'synthetic-workflow', name: 'Synthetic workflow', description: '', version: 1,
          createdAt: now, updatedAt: now, edges: [],
          nodes: [{
            id: nodeId, type: 'workflow', position: { x: 0, y: 0 },
            data: { label: 'List logins', category: 'agent', subtype: 'tool-call', config: { toolName } },
          }],
        },
        status: 'running', currentNodeIds: [nodeId], completedNodeIds: [], nodeOutputs: {}, startedAt: now,
      };
      const state = {
        messages: [],
        metadata: { ...graphMetadata(agentId), wsChannel: 'unrelated-transport', activeWorkflow, options: {} },
      };
      const controller = new PlaybookController<typeof state>({
        execute: async(state) => state, getEntryPoint: () => 'input_handler', getNode: () => undefined,
      });
      const completed = await controller.processWorkflowPlaybook(state);
      const receipt = (completed.metadata as typeof state.metadata & {
        lastCompletedWorkflow: { outcome: string; nodeResults: Array<{ nodeId: string; result: string }> };
      }).lastCompletedWorkflow;
      expect(receipt).toMatchObject({ outcome: 'completed' });
      return receipt.nodeResults.find(result => result.nodeId === nodeId)?.result;
    };
    const approval = vi.spyOn(toolDecisionPort.resolve(), 'requiresApproval').mockResolvedValue(false);
    const load = vi.spyOn(toolRegistry, 'createTool').mockImplementation(name => registry.createTool(name));
    try {
      broker.integrationMetadata.mockClear();
      broker.issueLocalBrokerContext.mockReset().mockImplementation(async({ agentId }) => fixtureContext(agentId));
      const allowed = await runAs(CREATOR_AGENT_ID);
      expect(allowed).toContain(accountId);
      expect(allowed).not.toContain(USERNAME);
      expect(allowed).not.toContain(PASSWORD);
      expect(broker.issueLocalBrokerContext).toHaveBeenLastCalledWith(expect.objectContaining({
        agentId: CREATOR_AGENT_ID,
        threadId: CREATOR_AGENT_ID,
        credentialScope: { integration_id: 'website' },
      }));
      expect(await runAs(OTHER_AGENT_ID)).not.toContain(accountId);

      // A narrower context bound before dispatch must not be replaced by the creator's.
      load.mockImplementationOnce(async name => {
        const worker = await registry.createTool(name);
        worker.executionContext = { ...fixtureContext(CREATOR_AGENT_ID), credential_scope: {
          integration_id: 'website', account_id: 'another-account',
        } };
        return worker;
      });
      broker.issueLocalBrokerContext.mockClear();
      expect(await runAs(CREATOR_AGENT_ID)).not.toContain(accountId);
      expect(broker.issueLocalBrokerContext).not.toHaveBeenCalled();

      broker.issueLocalBrokerContext.mockRejectedValueOnce(new Error('Synthetic context issuer unavailable'));
      broker.integrationMetadataForAgent.mockClear();
      expect(await runAs(CREATOR_AGENT_ID)).toContain('Unable to list website credentials');
      expect(broker.integrationMetadataForAgent).not.toHaveBeenCalled();
      expect(broker.integrationMetadata).not.toHaveBeenCalled();
    } finally {
      approval.mockRestore();
      load.mockRestore();
      broker.issueLocalBrokerContext.mockReset();
    }
  });

  it.each([
    { copy: 'database', expiry: { expiresAt: '2000-01-01T00:00:00.000Z' } },
    { copy: 'encrypted', expiry: { expiresAt: '2000-01-01T00:00:00.000Z' } },
    { copy: 'database', expiry: { agents: [OTHER_AGENT_ID] } },
    { copy: 'encrypted', expiry: { agents: [OTHER_AGENT_ID] } },
  ])('enforces the $copy creator grant at listing and envelope issuance (N01: $expiry)', async({ copy, expiry }) => {
    const store = new SyntheticAgentWebsiteStore();
    const { accounts, service, fill } = wire(store);
    await createPassword({ title: 'Synthetic creator login', username: USERNAME, password: PASSWORD, url: WEBSITE_URL });
    const row = store.rows[0];
    const accountId = row.integration_ref!.slice('website/'.length);
    const list = () => accounts.integrationMetadataForAgent('desktop-service', 'synthetic-token', claims, 'website', accountId);
    expect((await list()).accounts.map(account => account.accountId)).toEqual([accountId]);
    const open = await fillAs(CREATOR_AGENT_ID, service, fill, { assetId: 'synthetic-tab', accountId });
    expect(open.tab.filledFields).toEqual({ username: USERNAME, password: PASSWORD });

    if (copy === 'database') {
      row.agent_policy = { ...row.agent_policy, ...expiry };
    } else {
      const item = JSON.parse(store.plaintextById.get(row.id)!);
      store.plaintextById.set(row.id, JSON.stringify({ ...item, agentPolicy: { ...item.agentPolicy, ...expiry } }));
    }
    expect.soft((await list()).accounts).toEqual([]);
    const pair = await webcrypto.subtle.generateKey({
      name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256',
    }, true, ['encrypt', 'decrypt']);
    const publicKey = await webcrypto.subtle.exportKey('jwk', pair.publicKey);
    await expect.soft(fill.prepare('desktop-service', 'synthetic-token', {
      accountId, agentId: CREATOR_AGENT_ID, publicKey, tabOrigin: new URL(WEBSITE_URL).origin,
    })).rejects.toMatchObject({ code: 'policy_denied' });
  });

  // risk: sign-in — a vault-generated password and a later rotation are what autofill types, never echoed.
  it('fills the vault-generated password and the rotated password for the creator', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const { writer, service, fill } = wire(store);

    const generated = await writer.createAgentVaultItem('agent-service', 'synthetic-token', {
      claims, title: 'Generated login', username: USERNAME, generate: true, url: WEBSITE_URL,
    } as any);
    const generatedPassword = JSON.parse(store.plaintextById.get(generated.itemId)!).password as string;
    expect(JSON.stringify(generated)).not.toContain(generatedPassword);

    const first = await fillAs(CREATOR_AGENT_ID, service, fill, { assetId: 'synthetic-tab', origin: 'https://login.example.test' });
    expect(first.tab.filledFields).toEqual({ username: USERNAME, password: generatedPassword });

    await writer.updateAgentVaultItem('agent-service', 'synthetic-token', { claims, itemId: generated.itemId, password: 'synthetic-rotated-password' } as any);
    const rotated = await fillAs(CREATOR_AGENT_ID, service, fill, { assetId: 'synthetic-tab', origin: 'https://login.example.test' });
    expect(rotated.tab.filledFields).toEqual({ username: USERNAME, password: 'synthetic-rotated-password' });
  });

  // risk: permissions — human-created items must not become visible or fillable through this change.
  it('does not expose human-created logins to the creating agent', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const { writer, service, fill } = wire(store);
    store.plantHumanItem('11111111-1111-4111-8111-111111111111', null, {
      type: 'login', name: 'Human plain login', username: 'human-user', password: 'human-password', uris: [{ uri: WEBSITE_URL }],
    });
    store.plantHumanItem('11111111-1111-4111-8111-111111111112', 'website/human-login', {
      type: 'login', name: 'Human website login', agentPolicy: sharedAutofillPolicy(), integration: { integrationId: 'website', accountId: 'human-login', properties: {
        website_url: WEBSITE_URL, account_label: 'Human website login', username: 'human-user', password: 'human-password',
        agents: JSON.stringify(['human-chosen-agent']),
      } },
    });
    await writer.createAgentVaultItem('agent-service', 'synthetic-token', {
      claims, title: 'Agent login', username: USERNAME, password: PASSWORD, url: WEBSITE_URL,
    } as any);

    const list = await new TestVaultListWorker(service).list(CREATOR_AGENT_ID);
    expect(list.responseString).toContain('Saved login: https://login.example.test');
    expect(list.responseString).not.toContain('human-login');

    const named = await fillAs(CREATOR_AGENT_ID, service, fill, { assetId: 'synthetic-tab', accountId: 'human-login' });
    const missing = await fillAs(CREATOR_AGENT_ID, service, fill, { assetId: 'synthetic-tab', accountId: 'missing-login' });
    expect(named.result).toEqual(missing.result);
    expect(named.result.result).toMatchObject({ filled: false, reason: 'not_found' });
    expect(named.tab.filledFields).toEqual({ username: '', password: '' });

    const chosen = await fillAs(CREATOR_AGENT_ID, service, fill, { assetId: 'synthetic-tab', origin: 'https://login.example.test' });
    expect(chosen.tab.filledFields).toEqual({ username: USERNAME, password: PASSWORD });

    await expect(writer.updateAgentVaultItem('agent-service', 'synthetic-token', {
      claims, itemId: '11111111-1111-4111-8111-111111111112', password: 'agent-overwrite',
    } as any)).rejects.toMatchObject({ code: 'policy_denied' });
    expect(JSON.parse(store.plaintextById.get('11111111-1111-4111-8111-111111111112')!).integration.properties.agents)
      .toBe(JSON.stringify(['human-chosen-agent']));
  });

  // risk: data accuracy — a URL that is not a website keeps the plain-login shape.
  it('keeps a non-web URL as a plain login that is not offered for autofill', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const { writer, service } = wire(store);

    await writer.createAgentVaultItem('agent-service', 'synthetic-token', {
      claims, title: 'SSH box', username: USERNAME, password: PASSWORD, url: 'ssh://box.example.test',
    } as any);

    expect(store.rows[0].integration_ref).toBeNull();
    expect((await new TestVaultListWorker(service).list(CREATOR_AGENT_ID)).responseString).toBe('No saved website credentials found in the vault.');
  });
});

describe('human-owned website Login items', () => {
  const HUMAN_USERNAME = 'synthetic-human-login-user-marker';
  const HUMAN_PASSWORD = 'synthetic-human-login-password-marker-unique-7f32';
  const HUMAN_ITEM_ID = '11111111-1111-4111-8111-111111111221';
  const HUMAN_SITE = 'https://qa.example.test/sign-in';
  const claims = { sub: OWNER_ID, agent_id: CREATOR_AGENT_ID, pod_id: 'synthetic-pod', credential_scope: { integration_id: 'website' } };

  const policy = (overrides: Record<string, unknown> = {}) => ({
    mode: 'agents', level: 'autofill', agents: [], sites: [], expiresAt: null,
    askFirst: false, allowServerAgents: false, ...overrides,
  });

  function wire(store: SyntheticAgentWebsiteStore) {
    const writer = new AgentItemWriter(store.host as any);
    const accounts = new IntegrationAccountService(store.host as any);
    broker.integrationMetadata.mockReset().mockImplementation((integrationId: string, accountId?: string) =>
      accounts.integrationMetadata('desktop-service', 'synthetic-token', integrationId, accountId));
    broker.integrationMetadataForAgent.mockReset().mockImplementation((context: { agent_id?: string }, integrationId: string, accountId?: string) =>
      accounts.integrationMetadataForAgent('desktop-service', 'synthetic-token', {
        sub: OWNER_ID, agent_id: context.agent_id ?? '', pod_id: 'synthetic-pod',
        credential_scope: { integration_id: integrationId, ...(accountId !== undefined ? { account_id: accountId } : {}) },
      }, integrationId, accountId));
    return { writer, accounts, service: new IntegrationService(), fill: new WebsiteLoginFillService(store.host as any) };
  }

  function plant(
    store: SyntheticAgentWebsiteStore,
    id: string,
    options: { urls?: string[]; uris?: Array<Record<string, unknown>>; policy?: Record<string, unknown>; name?: string; folder?: string } = {},
  ): string {
    store.plantHumanItem(id, null, {
      type: 'login', name: options.name ?? 'Human QA login', username: HUMAN_USERNAME, password: HUMAN_PASSWORD,
      uris: options.uris ?? (options.urls ?? [HUMAN_SITE]).map(uri => ({ uri })), folder: options.folder,
      agentPolicy: options.policy ?? policy(),
    });
    return `item-${ id }`;
  }

  async function fillAs(
    wired: ReturnType<typeof wire>,
    agentId: string,
    tabUrl: string,
    accountId?: string,
    vaultIsUnlocked = true,
  ) {
    const tabs = new SyntheticTabViewManager(tabUrl);
    const worker = new TestVaultAutofillWorker(wired.service, tabs, new SyntheticWebsiteLoginFillBroker(wired.fill), vaultIsUnlocked);
    const result = await worker.fill(agentId, {
      assetId: 'synthetic-tab', origin: new URL(tabUrl).origin, ...(accountId ? { account_id: accountId } : {}),
    });
    return { result, tabs };
  }

  it('lists only safe metadata, supports folders and every valid URI, and fills through the encrypted envelope', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const handle = plant(store, HUMAN_ITEM_ID, {
      urls: ['javascript:alert(1)', 'https://QA.EXAMPLE.test:443/path', 'https://second.example.test/login', 'https://QA.EXAMPLE.test/again', 'https://*.github.io'],
      folder: 'Imported QA folder',
      policy: policy({ sites: ['qa.example.test', 'second.example.test'] }),
    });
    const wired = wire(store);
    const unscopedMetadata = await wired.accounts.integrationMetadata('desktop-service', 'synthetic-token', 'website');
    expect(unscopedMetadata.accounts).toHaveLength(0);
    const metadata = await wired.accounts.integrationMetadataForAgent('desktop-service', 'synthetic-token', claims, 'website');
    expect(metadata.accounts).toHaveLength(1);
    expect(metadata.accounts[0]).toMatchObject({ accountId: handle, label: 'Saved login', active: false, humanItem: true });
    expect(metadata.accounts[0].properties).toMatchObject({
      website_url: 'https://qa.example.test',
      website_urls: JSON.stringify(['https://qa.example.test', 'https://second.example.test', 'https://*.github.io']),
    });
    expect(JSON.stringify(metadata)).not.toContain(HUMAN_USERNAME);
    expect(JSON.stringify(metadata)).not.toContain(HUMAN_PASSWORD);

    const listed = await new TestVaultListWorker(wired.service).list(CREATOR_AGENT_ID);
    expect(listed.responseString).toContain(`account_id: ${ handle }`);
    expect(listed.responseString).toContain(`https://second.example.test (account_id: ${ handle })`);
    expect(listed.responseString).toContain(`https://*.github.io (account_id: ${ handle }) (refused: saved site is a wildcard over a public suffix)`);
    expect(listed.responseString).not.toContain(HUMAN_USERNAME);
    expect(listed.responseString).not.toContain(HUMAN_PASSWORD);

    // One handle per item; listing and fill use every supported saved origin.
    const secondaryFill = await fillAs(wired, CREATOR_AGENT_ID, 'https://second.example.test/login', handle);
    expect(secondaryFill.result.result).toMatchObject({ filled: true, origin: 'https://second.example.test' });
    expect(secondaryFill.tabs.filledFields).toEqual({ username: HUMAN_USERNAME, password: HUMAN_PASSWORD });

    const primaryFill = await fillAs(wired, CREATOR_AGENT_ID, 'https://qa.example.test/sign-in', handle);
    expect(primaryFill.result.result).toMatchObject({ filled: true, origin: 'https://qa.example.test' });
    expect(primaryFill.tabs.filledFields).toEqual({ username: HUMAN_USERNAME, password: HUMAN_PASSWORD });
  });

  it('fills a wildcard-only human login at the concrete tab origin and refuses a different registrable domain', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const handle = plant(store, HUMAN_ITEM_ID, { urls: ['https://*.ripplecore-synthetic.com'] });
    const wired = wire(store);

    const allowed = await fillAs(wired, CREATOR_AGENT_ID, 'https://staging.ripplecore-synthetic.com/login', handle);
    expect(allowed.result.result).toMatchObject({ filled: true, origin: 'https://staging.ripplecore-synthetic.com' });
    expect(allowed.tabs.filledFields).toEqual({ username: HUMAN_USERNAME, password: HUMAN_PASSWORD });
    const refused = await fillAs(wired, CREATOR_AGENT_ID, 'https://staging.evilripplecore-synthetic.com/login', handle);
    expect(refused.result.result).toMatchObject({ filled: false, reason: 'origin_mismatch' });
    expect(refused.tabs.filledFields).toEqual({ username: '', password: '' });

    const output = JSON.stringify([allowed.result, refused.result]);
    expect(output).not.toContain(HUMAN_USERNAME);
    expect(output).not.toContain(HUMAN_PASSWORD);
  });

  // RR-02: a caller-supplied origin pins the destination; a sibling the same wildcard allows is not a substitute.
  it('refuses when the supplied origin is a different sibling than the tab, before any vault work', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const handle = plant(store, HUMAN_ITEM_ID, { urls: ['https://*.ripplecore-synthetic.com'] });
    const wired = wire(store);
    const tabs = new SyntheticTabViewManager('https://staging.ripplecore-synthetic.com/login');
    const broker = new SyntheticWebsiteLoginFillBroker(wired.fill);
    const worker = new TestVaultAutofillWorker(wired.service, tabs, broker, true);

    const result = await worker.fill(CREATOR_AGENT_ID, {
      assetId: 'synthetic-tab', origin: 'https://admin.ripplecore-synthetic.com', account_id: handle,
    });

    expect(result.result).toMatchObject({ filled: false, reason: 'origin_mismatch' });
    expect(tabs.filledFields).toEqual({ username: '', password: '' });
  });

  // R3-03: a blank or whitespace-only origin is a (failed) pin, not "use the tab".
  // R4-02: an explicit null origin survives input parsing as a pin; omission still defaults to the tab.
  it('keeps an explicit null origin as a pin through the public input parser', () => {
    const worker = new TestVaultAutofillWorker(wire(new SyntheticAgentWebsiteStore()).service, new SyntheticTabViewManager('https://x.ripplecore-synthetic.com/'), undefined as any, true);
    const parse = (raw: unknown) => (worker as any).parseInput(raw) as Record<string, unknown>;

    expect(parse({ assetId: 'synthetic-tab', origin: null })).toMatchObject({ origin: '' });
    expect(parse(JSON.stringify({ assetId: 'synthetic-tab', origin: null }))).toMatchObject({ origin: '' });
    expect(parse({ input: { assetId: 'synthetic-tab', origin: null } })).toMatchObject({ origin: '' });
    expect(parse({ assetId: 'synthetic-tab' })).not.toHaveProperty('origin');
    expect(parse({ assetId: 'synthetic-tab', origin: 'https://x.ripplecore-synthetic.com' }).origin).not.toBe('');
  });

  it.each(['', '   '])('refuses a supplied blank origin %j instead of defaulting to the tab', async(origin) => {
    const store = new SyntheticAgentWebsiteStore();
    const handle = plant(store, HUMAN_ITEM_ID, { urls: ['https://*.ripplecore-synthetic.com'] });
    const wired = wire(store);
    const tabs = new SyntheticTabViewManager('https://staging.ripplecore-synthetic.com/login');
    const worker = new TestVaultAutofillWorker(wired.service, tabs, new SyntheticWebsiteLoginFillBroker(wired.fill), true);

    const result = await worker.fill(CREATOR_AGENT_ID, { assetId: 'synthetic-tab', origin, account_id: handle });

    expect(result.result).toMatchObject({ filled: false, reason: 'origin_mismatch' });
    expect(tabs.filledFields).toEqual({ username: '', password: '' });
  });

  it('uses only top-level fields and saved URIs for a standalone human login (R6-01, R5-03)', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const accountId = `item-${ HUMAN_ITEM_ID }`;
    const unrelatedOrigin = 'https://unrelated.example.test';
    store.plantHumanItem(HUMAN_ITEM_ID, null, {
      type: 'login', name: 'Synthetic standalone login', username: HUMAN_USERNAME, password: HUMAN_PASSWORD,
      uris: [{ uri: HUMAN_SITE }], agentPolicy: policy(),
      integration: { integrationId: 'website', accountId, properties: {
        website_url: unrelatedOrigin, username: 'unrelated-synthetic-user', password: 'unrelated-synthetic-password',
      } },
    });
    const wired = wire(store);
    const { accounts, fill } = wired;
    const metadata = await accounts.integrationMetadataForAgent('desktop-service', 'synthetic-token', claims, 'website', accountId);
    expect.soft(metadata.accounts).toMatchObject([{
      accountId, properties: { website_urls: JSON.stringify([new URL(HUMAN_SITE).origin]) },
    }]);

    const keyPair = await webcrypto.subtle.generateKey({
      name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256',
    }, true, ['encrypt', 'decrypt']);
    const publicKey = await webcrypto.subtle.exportKey('jwk', keyPair.publicKey);
    const prepare = (tabOrigin: string) => fill.prepare('desktop-service', 'synthetic-token', {
      accountId, humanItem: true, agentId: CREATOR_AGENT_ID, publicKey, tabOrigin,
    });
    await expect.soft(prepare(unrelatedOrigin)).rejects.toMatchObject({ code: 'policy_denied' });
    // The synthetic browser decrypts the vault envelope through the real fill script.
    const opened = await fillAs(wired, CREATOR_AGENT_ID, HUMAN_SITE, accountId);
    expect(opened.tabs.filledFields).toEqual({ username: HUMAN_USERNAME, password: HUMAN_PASSWORD });
  });

  it('lists and autofills a legacy login when both policies omit agents (R5-06)', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const { agents: _agents, ...legacyPolicy } = policy();
    const accountId = plant(store, HUMAN_ITEM_ID, { policy: legacyPolicy });
    const wired = wire(store);

    const listed = await new TestVaultListWorker(wired.service).list(CREATOR_AGENT_ID);
    expect.soft(listed.responseString).toContain(`account_id: ${ accountId }`);
    const filled = await fillAs(wired, CREATOR_AGENT_ID, HUMAN_SITE, accountId);
    expect.soft(filled.result.result).toMatchObject({ filled: true });
    expect(filled.tabs.filledFields).toEqual({ username: HUMAN_USERNAME, password: HUMAN_PASSWORD });
  });

  it('scopes human account properties to the allowed agent and never uses a human handle as the active default', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const handle = plant(store, HUMAN_ITEM_ID, { policy: policy({ agents: [CREATOR_AGENT_ID] }), name: 'Private human login' });
    const wired = wire(store);
    const allowedContext = { agent_id: CREATOR_AGENT_ID } as any;
    const deniedContext = { agent_id: OTHER_AGENT_ID } as any;

    const allowed = await wired.accounts.integrationMetadataForAgent('desktop-service', 'synthetic-token', claims, 'website');
    const denied = await wired.accounts.integrationMetadataForAgent('desktop-service', 'synthetic-token', {
      ...claims, agent_id: OTHER_AGENT_ID,
    }, 'website');
    expect(allowed.accounts).toHaveLength(1);
    expect(allowed.accounts[0].properties.agent_policy).toContain(CREATOR_AGENT_ID);
    expect(allowed.accounts[0].properties.agent_policy).not.toContain(OTHER_AGENT_ID);
    expect(denied).toMatchObject({ accounts: [], activeAccountId: undefined });

    await expect(wired.service.getIntegrationValue('website', 'website_url', handle, {
      strict: true, agentContext: allowedContext,
    })).resolves.toMatchObject({ value: 'https://qa.example.test' });
    await expect(wired.service.getIntegrationValue('website', 'website_url', handle, {
      strict: true, agentContext: deniedContext,
    })).rejects.toThrow('Local vault metadata account is unavailable');
    await expect(wired.service.getActiveAccountId('website', { strict: true, agentContext: allowedContext }))
      .rejects.toThrow('No local vault account is configured for website');
    await expect(wired.service.getActiveAccountId('website', { strict: true, agentContext: deniedContext }))
      .rejects.toThrow('No local vault account is configured for website');
    await expect(wired.service.getActiveAccountId('website', { agentContext: allowedContext }))
      .rejects.toThrow('No local vault account is configured for website');
    await expect(wired.service.getMetadataValues('website', undefined, { strict: true, agentContext: allowedContext }))
      .rejects.toThrow('Local vault metadata account is unavailable');

    const deniedStatus = await wired.service.getConnectionStatus('website', handle, { agentContext: deniedContext });
    expect(deniedStatus).toMatchObject({ connected: false, account_id: handle });
    expect(deniedStatus).not.toHaveProperty('label');

    const enabledTool = new IntegrationIsEnabledWorker();
    enabledTool.setState({ metadata: graphMetadata(OTHER_AGENT_ID) } as any);
    enabledTool.executionContext = deniedContext;
    const enabled = await (enabledTool as any)._validatedCall({ account_type: 'website' });
    expect(enabled.responseString).toContain('Enabled: No');
    expect(enabled.responseString).toContain('Active account: (none)');
    expect(enabled.responseString).not.toContain('Private human login');
    expect(enabled.responseString).not.toContain(handle);

    // Defense in depth: even a stale/malformed authority active-account response
    // must not make an item UUID an implicit default or expose its properties.
    broker.integrationMetadataForAgent.mockResolvedValue({
      integrationId: 'website', activeAccountId: handle,
      accounts: [{
        accountId: handle, label: 'Private human login', connected: true, credentialRequired: true,
        active: true, revision: 1, humanItem: true,
        properties: { account_label: 'Private human login', website_url: 'https://qa.example.test' },
      }],
    } as any);
    (wired.service as any).activeAccountCache.set('website', { accountId: handle, expiresAt: Date.now() + 60_000 });
    await expect(wired.service.getActiveAccountId('website', { agentContext: allowedContext }))
      .rejects.toThrow('No local vault account is configured for website');
    // Scoped website reads bypass the integration-keyed cache entirely (never read, never written).
    expect((wired.service as any).activeAccountCache.get('website')?.accountId).toBe(handle);
    await expect(wired.service.getActiveAccountId('website')).rejects.toThrow('No local vault account is configured for website');
    expect((wired.service as any).activeAccountCache.has('website')).toBe(false);
    const statusWithInvalidActive = await wired.service.getConnectionStatus('website', undefined, { agentContext: allowedContext });
    expect(statusWithInvalidActive.account_id).not.toBe(handle);
    expect(statusWithInvalidActive.connected).toBe(false);
    await expect(wired.service.getMetadataValues('website', undefined, { strict: true, agentContext: allowedContext }))
      .rejects.toThrow('Local vault metadata account is unavailable');
  });

  it('denies both listing and fill when the effective database policy is narrower than encrypted policy', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const handle = plant(store, '11111111-1111-4111-8111-111111111236', { policy: policy({ level: 'full' }) });
    const row = store.rows.find(candidate => candidate.id === handle.slice('item-'.length))!;
    row.agent_policy = policy({ mode: 'only_me', level: 'metadata' });
    const wired = wire(store);

    const list = await new TestVaultListWorker(wired.service).list(CREATOR_AGENT_ID);
    expect(list.responseString).not.toContain(handle);
    const selected = await fillAs(wired, CREATOR_AGENT_ID, HUMAN_SITE, handle);
    expect(selected.result.result).toMatchObject({ filled: false, reason: 'not_found' });
    await expect(wired.fill.prepare('desktop-service', 'synthetic-token', {
      accountId: handle, humanItem: true, publicKey: {}, tabOrigin: 'https://qa.example.test', agentId: CREATOR_AGENT_ID,
    })).rejects.toMatchObject({ code: 'policy_denied', status: 404, message: 'Website login is unavailable' });

    // The encrypted copy becoming narrower also cannot be replaced by a wider database column.
    row.agent_policy = policy({ level: 'full' });
    const encrypted = JSON.parse(store.plaintextById.get(row.id)!);
    encrypted.agentPolicy = policy({ mode: 'only_me', level: 'metadata' });
    store.plaintextById.set(row.id, JSON.stringify(encrypted));
    expect((await new TestVaultListWorker(wired.service).list(CREATOR_AGENT_ID)).responseString).not.toContain(handle);
    await expect(wired.fill.prepare('desktop-service', 'synthetic-token', {
      accountId: handle, humanItem: true, publicKey: {}, tabOrigin: 'https://qa.example.test', agentId: CREATOR_AGENT_ID,
    })).rejects.toMatchObject({ code: 'policy_denied', status: 404 });
  });

  it('honors string-encoded encrypted askFirst in both listing and issuance (R6-06)', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const wired = wire(store);
    const accountId = 'item-' + HUMAN_ITEM_ID;
    store.plantHumanItem(HUMAN_ITEM_ID, null, {
      type: 'login', name: 'Synthetic approval login', username: HUMAN_USERNAME, password: HUMAN_PASSWORD,
      uris: [{ uri: HUMAN_SITE }], agentPolicy: JSON.stringify({ ...policy(), askFirst: true }),
    });
    expect(store.rows[0].agent_policy.askFirst).toBe(false);
    const metadata = await wired.accounts.integrationMetadataForAgent('desktop-service', 'synthetic-token', claims, 'website', accountId);
    expect(metadata.accounts).toEqual([]);

    const pair = await webcrypto.subtle.generateKey({
      name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256',
    }, true, ['encrypt', 'decrypt']);
    const publicKey = await webcrypto.subtle.exportKey('jwk', pair.publicKey);
    await expect(wired.fill.prepare('desktop-service', 'synthetic-token', {
      accountId, humanItem: true, agentId: CREATOR_AGENT_ID, publicKey, tabOrigin: new URL(HUMAN_SITE).origin,
    })).rejects.toMatchObject({ code: 'approval_required' });
  });

  it('refuses askFirst logins without an item-bound owner approval and keeps them out of autofill lists', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const handle = plant(store, '11111111-1111-4111-8111-111111111237', {
      policy: policy({ agents: [CREATOR_AGENT_ID], askFirst: true }),
    });
    const wired = wire(store);
    expect((await new TestVaultListWorker(wired.service).list(CREATOR_AGENT_ID)).responseString).not.toContain(handle);
    const listedFill = await fillAs(wired, CREATOR_AGENT_ID, HUMAN_SITE, handle);
    expect(listedFill.result.result).toMatchObject({ filled: false, reason: 'not_found' });

    await expect(wired.fill.prepare('desktop-service', 'synthetic-token', {
      accountId: handle, humanItem: true, publicKey: {}, tabOrigin: 'https://qa.example.test', agentId: CREATOR_AGENT_ID,
    })).rejects.toMatchObject({ code: 'approval_required', status: 428 });
    await expect(wired.fill.prepare('desktop-service', 'synthetic-token', {
      accountId: handle, humanItem: true, publicKey: {}, tabOrigin: 'https://qa.example.test', agentId: OTHER_AGENT_ID,
    })).rejects.toMatchObject({ code: 'policy_denied', status: 404, message: 'Website login is unavailable' });
  });

  it('refuses to route a legacy custom website account through an ambiguous human handle', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const collidingItemId = '11111111-1111-4111-8111-111111111234';
    const collidingHandle = `item-${ collidingItemId }`;
    const legacyAccountItemId = '88888888-8888-4888-8888-888888888888';
    const legacyAccount = {
      type: 'login', name: 'Legacy agent login', username: 'synthetic-old-agent-user', password: 'synthetic-old-agent-password',
      agentPolicy: policy(),
      integration: { integrationId: 'website', accountId: collidingHandle, properties: {
        website_url: HUMAN_SITE, llm_access: 'autofill', agents: JSON.stringify([]),
        username: 'synthetic-old-agent-user', password: 'synthetic-old-agent-password',
      } },
    };
    store.rows.push({
      id: legacyAccountItemId, owner_user_id: OWNER_ID, collection_id: null,
      ciphertext: { synthetic: 'legacy-agent-ciphertext' }, encrypted_item_key: { synthetic: 'legacy-agent-key' },
      item_type: 'login', updated_at: new Date().toISOString(), agent_policy: policy(), revision: 1,
      integration_ref: `website/${ collidingHandle }`,
    });
    store.createdByAgent.set(legacyAccountItemId, CREATOR_AGENT_ID);
    store.plaintextById.set(legacyAccountItemId, JSON.stringify(legacyAccount));
    const handle = plant(store, HUMAN_ITEM_ID);
    const wired = wire(store);
    const unallocatedHandle = 'item-11111111-1111-4111-8111-111111111235';
    await expect(wired.writer.setAgentIntegrationCredential('agent-service', 'synthetic-token', {
      claims, integrationId: 'website', accountId: unallocatedHandle, property: 'website_url', value: HUMAN_SITE,
    } as any)).rejects.toMatchObject({ code: 'policy_denied', status: 403 });
    await expect(wired.writer.setAgentIntegrationCredential('agent-service', 'synthetic-token', {
      claims, integrationId: 'website', accountId: handle, property: 'website_url', value: HUMAN_SITE,
    } as any)).rejects.toMatchObject({ code: 'policy_denied', status: 403 });
    store.plantHumanItem(collidingItemId, null, {
      type: 'login', name: 'Would collide', username: HUMAN_USERNAME, password: HUMAN_PASSWORD,
      uris: [{ uri: HUMAN_SITE }], agentPolicy: policy(),
    });
    const metadata = await wired.accounts.integrationMetadata('desktop-service', 'synthetic-token', 'website');
    expect(metadata.accounts.some(candidate => candidate.accountId === collidingHandle)).toBe(false);
    const agentScoped = await wired.accounts.integrationMetadataForAgent('desktop-service', 'synthetic-token', claims, 'website');
    expect(agentScoped.accounts.some(candidate => candidate.accountId === collidingHandle)).toBe(false);
    const fill = await fillAs(wired, CREATOR_AGENT_ID, HUMAN_SITE, collidingHandle);
    expect(fill.result.result).toMatchObject({ filled: false, reason: 'not_found' });
    expect(fill.tabs.filledFields).toEqual({ username: '', password: '' });
    expect(fill.result.responseString).not.toContain('synthetic-old-agent-password');
    expect(fill.result.responseString).not.toContain(HUMAN_PASSWORD);
  });

  it('fails closed for denied, expired, malformed, trashed, and URI-less human items', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const onlyMe = plant(store, '11111111-1111-4111-8111-111111111222', { name: 'Only me', policy: policy({ mode: 'only_me' }) });
    const metadataOnly = plant(store, '11111111-1111-4111-8111-111111111223', { name: 'Metadata', policy: policy({ level: 'metadata' }) });
    const expired = plant(store, '11111111-1111-4111-8111-111111111224', { name: 'Expired', policy: policy({ expiresAt: '2000-01-01T00:00:00.000Z' }) });
    const namedOther = plant(store, '11111111-1111-4111-8111-111111111225', { name: 'Named other', policy: policy({ agents: [OTHER_AGENT_ID] }) });
    const malformedPolicy = plant(store, '11111111-1111-4111-8111-111111111226', { name: 'Malformed policy', policy: policy({ sites: ['https://qa.example.test/path'] }) });
    const siteRestricted = plant(store, '11111111-1111-4111-8111-111111111232', { name: 'Site restricted', policy: policy({ sites: ['other.example.test'] }) });
    const malformedUrl = plant(store, '11111111-1111-4111-8111-111111111227', { name: 'Malformed URL', urls: ['javascript:alert(1)', 'ftp://qa.example.test/file'] });
    const noUrl = plant(store, '11111111-1111-4111-8111-111111111228', { name: 'No URL', urls: [] });
    const trashed = plant(store, '11111111-1111-4111-8111-111111111229', { name: 'Trashed' });
    const eligible = plant(store, '11111111-1111-4111-8111-111111111233', { name: 'Eligible' });
    store.rows.find(row => row.id === trashed.slice('item-'.length))!.deleted_at = '2026-12-01T00:00:00.000Z';
    const wired = wire(store);

    const listed = await new TestVaultListWorker(wired.service).list(CREATOR_AGENT_ID);
    const visible = await wired.service.getAccounts('website', { strict: true, agentContext: fixtureContext(CREATOR_AGENT_ID) });
    expect(visible.map(account => account.account_id).sort()).toEqual([eligible, siteRestricted].sort());
    expect(listed.responseString).toContain('Saved login: https://qa.example.test');
    expect(listed.responseString).not.toContain('Site restricted');

    for (const handle of [onlyMe, metadataOnly, expired, namedOther, malformedPolicy, malformedUrl, noUrl, trashed, siteRestricted]) {
      const fill = await fillAs(wired, CREATOR_AGENT_ID, HUMAN_SITE, handle);
      expect(fill.result.result.filled).toBe(false);
      expect(fill.tabs.filledFields).toEqual({ username: '', password: '' });
    }
    expect((await fillAs(wired, OTHER_AGENT_ID, HUMAN_SITE, namedOther)).result.result.filled).toBe(true);
    const hiddenAgentFill = await fillAs(wired, CREATOR_AGENT_ID, HUMAN_SITE, namedOther);
    expect(hiddenAgentFill.result.responseString).not.toContain('Named other');
    expect(hiddenAgentFill.result.responseString).not.toContain(namedOther);
    const locked = await fillAs(wired, CREATOR_AGENT_ID, HUMAN_SITE, eligible, false);
    expect(locked.result.result).toMatchObject({ filled: false, reason: 'vault_locked' });
  });

  it('refuses wrong and look-alike hosts at selection and the vault envelope boundary', async() => {
    const store = new SyntheticAgentWebsiteStore();
    // Name the allowed agent: an empty agents list means every agent (itemSchema agentPolicyAllows).
    const handle = plant(store, HUMAN_ITEM_ID, { urls: [HUMAN_SITE], policy: policy({ agents: [CREATOR_AGENT_ID] }) });
    const wired = wire(store);
    const wrongHost = await fillAs(wired, CREATOR_AGENT_ID, 'https://evil.example.test/sign-in', handle);
    expect(wrongHost.result.result).toMatchObject({ filled: false, reason: 'origin_mismatch' });
    const lookAlike = await fillAs(wired, CREATOR_AGENT_ID, 'https://qa.example.test.evil.test/sign-in', handle);
    expect(lookAlike.result.result).toMatchObject({ filled: false, reason: 'origin_mismatch' });

    const directFill = new WebsiteLoginFillService(store.host as any);
    await expect(directFill.prepare('desktop-service', 'synthetic-token', {
      accountId: handle, humanItem: true, publicKey: {}, tabOrigin: 'https://qa.example.test.evil.test', agentId: CREATOR_AGENT_ID,
    })).rejects.toMatchObject({ code: 'policy_denied' });
    await expect(directFill.prepare('desktop-service', 'synthetic-token', {
      accountId: handle, humanItem: true, publicKey: {}, tabOrigin: 'https://qa.example.test', agentId: OTHER_AGENT_ID,
    })).rejects.toMatchObject({ code: 'policy_denied' });
  });

  it('blocks HTTPS-to-HTTP downgrade at selection, main-process recheck, and vault envelope preparation', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const handle = plant(store, '11111111-1111-4111-8111-111111111238', { urls: ['https://qa.example.test/sign-in'] });
    const wired = wire(store);
    const selected = await fillAs(wired, CREATOR_AGENT_ID, 'http://qa.example.test/sign-in', handle);
    expect(selected.result.result).toMatchObject({ filled: false, reason: 'origin_mismatch' });
    expect(selected.tabs.filledFields).toEqual({ username: '', password: '' });

    const tabs = new SyntheticTabViewManager('http://qa.example.test/sign-in');
    const broker = new SyntheticWebsiteLoginFillBroker(wired.fill);
    const prepare = vi.spyOn(broker, 'prepareWebsiteLoginFill');
    const mainHandler = new WebsiteLoginAutofillHandler(
      () => wired.service, tabs as any, () => true, new AgentCredentialAccess(), () => broker as any,
    );
    const mainResult = await mainHandler.handle({
      accountId: handle, humanItem: true, tabId: 'synthetic-tab', agentId: CREATOR_AGENT_ID,
      executionContext: { agent_id: CREATOR_AGENT_ID } as any,
    });
    expect(mainResult).toMatchObject({ filled: false, reason: 'origin_mismatch' });
    expect(prepare).not.toHaveBeenCalled();

    await expect(wired.fill.prepare('desktop-service', 'synthetic-token', {
      accountId: handle, humanItem: true, publicKey: {}, tabOrigin: 'http://qa.example.test', agentId: CREATOR_AGENT_ID,
    })).rejects.toMatchObject({ code: 'policy_denied', status: 404 });
  });

  it('does not widen exact, startsWith, regExp, never, or unknown URI match modes to whole origins', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const handle = plant(store, '11111111-1111-4111-8111-111111111239', {
      name: 'Path-restricted login',
      uris: [
        { uri: 'https://qa.example.test/login', match: 'exact' },
        { uri: 'https://qa.example.test/account', match: 'startsWith' },
        { uri: 'https://qa.example.test/.*', match: 'regExp' },
        { uri: 'https://qa.example.test/', match: 'never' },
        { uri: 'https://qa.example.test/', match: 'unknown-new-mode' },
      ],
    });
    const wired = wire(store);

    expect((await new TestVaultListWorker(wired.service).list(CREATOR_AGENT_ID)).responseString).not.toContain('Path-restricted login');
    const selected = await fillAs(wired, CREATOR_AGENT_ID, HUMAN_SITE, handle);
    expect(selected.result.result).toMatchObject({ filled: false, reason: 'not_found' });
    expect(selected.tabs.filledFields).toEqual({ username: '', password: '' });
  });

  it('refuses human-item listing and fill when no attributable agent identity exists', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const handle = plant(store, '11111111-1111-4111-8111-111111111240');
    const wired = wire(store);

    const list = await new TestVaultListWorker(wired.service).list(OTHER_AGENT_ID, {});
    expect(list.responseString).not.toContain(handle);
    const tabs = new SyntheticTabViewManager(HUMAN_SITE);
    const broker = new SyntheticWebsiteLoginFillBroker(wired.fill);
    const worker = new TestVaultAutofillWorker(wired.service, tabs, broker);
    const missing = await worker.fill(CREATOR_AGENT_ID, { assetId: 'anonymous-vault-tab', account_id: handle }, {});
    expect(missing.successBoolean).toBe(false);
    expect(JSON.stringify(missing)).not.toContain(handle);
    expect(tabs.filledFields).toEqual({ username: '', password: '' });

    await expect(wired.fill.prepare('desktop-service', 'synthetic-token', {
      accountId: handle, humanItem: true, publicKey: {}, tabOrigin: 'https://qa.example.test',
    })).rejects.toMatchObject({ code: 'policy_denied', status: 404 });
  });

  it('gives an unauthorized human-item selection the same refusal as a nonexistent handle', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const handle = plant(store, '11111111-1111-4111-8111-111111111241', {
      policy: policy({ agents: [CREATOR_AGENT_ID] }),
    });
    const itemId = handle.slice('item-'.length);
    const incomplete = JSON.parse(store.plaintextById.get(itemId)!);
    incomplete.password = '';
    store.plaintextById.set(itemId, JSON.stringify(incomplete));
    const wired = wire(store);
    const hidden = await fillAs(wired, OTHER_AGENT_ID, HUMAN_SITE, handle);
    const nonexistent = await fillAs(wired, OTHER_AGENT_ID, HUMAN_SITE, 'item-11111111-1111-4111-8111-111111111242');
    expect(hidden.result).toEqual(nonexistent.result);
    expect(hidden.result.responseString).not.toContain(handle);

    const refusal = async(accountId: string) => {
      try {
        await wired.fill.prepare('desktop-service', 'synthetic-token', {
          accountId, humanItem: true, publicKey: {}, tabOrigin: 'https://qa.example.test', agentId: OTHER_AGENT_ID,
        });
        return null;
      } catch (error) {
        const vaultError = error as { code?: string; status?: number; message?: string };
        return { code: vaultError.code, status: vaultError.status, message: vaultError.message };
      }
    };
    expect(await refusal(handle)).toEqual(await refusal('item-11111111-1111-4111-8111-111111111242'));
  });

  it('refuses human fills on non-loopback HTTP pages before any credential is prepared', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const handle = plant(store, '11111111-1111-4111-8111-111111111243', { urls: ['http://public.example.test/login'] });
    const wired = wire(store);
    const tabs = new SyntheticTabViewManager('http://public.example.test/login');
    const broker = new SyntheticWebsiteLoginFillBroker(wired.fill);
    const prepare = vi.spyOn(broker, 'prepareWebsiteLoginFill');
    const worker = new TestVaultAutofillWorker(wired.service, tabs, broker);
    const result = await worker.fill(CREATOR_AGENT_ID, { assetId: 'public-http-tab', account_id: handle, origin: 'http://public.example.test' });

    expect(result.result).toMatchObject({ filled: false, reason: 'policy_denied' });
    expect(tabs.filledFields).toEqual({ username: '', password: '' });
    expect(prepare).not.toHaveBeenCalled();
  });

  it('skips incomplete automatic candidates and preserves the explicit incomplete refusal', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const completeId = '11111111-1111-4111-8111-111111111244';
    const incompleteId = '11111111-1111-4111-8111-111111111245';
    store.plantHumanItem(completeId, null, {
      type: 'login', name: 'Complete login', username: 'complete-user', password: 'complete-password-marker',
      uris: [{ uri: HUMAN_SITE }], agentPolicy: policy(),
    });
    store.plantHumanItem(incompleteId, null, {
      type: 'login', name: 'Newest incomplete login', username: 'incomplete-user', password: '',
      uris: [{ uri: HUMAN_SITE }], agentPolicy: policy(),
    });
    const wired = wire(store);
    const automatic = await fillAs(wired, CREATOR_AGENT_ID, HUMAN_SITE);
    expect(automatic.result.result).toMatchObject({ filled: true });
    expect(automatic.tabs.filledFields.password).toBe('complete-password-marker');

    const explicit = await fillAs(wired, CREATOR_AGENT_ID, HUMAN_SITE, `item-${ incompleteId }`);
    expect(explicit.result.result).toMatchObject({ filled: false, reason: 'incomplete' });
    expect(explicit.tabs.filledFields).toEqual({ username: '', password: '' });
  });

  it('keeps human credentials out of list, list_accounts, autofill, read_secrets(include_secrets), and logs', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const handle = plant(store, HUMAN_ITEM_ID, { policy: policy({ level: 'full' }), name: HUMAN_PASSWORD });
    const wired = wire(store);
    expect(await new WebsiteAccountVisibility().sharedWithEveryAgent(wired.service, handle, true)).toBe(false);
    const logs: unknown[][] = [];
    const collect = (...values: unknown[]) => logs.push(values);
    const logSpies = [vi.spyOn(console, 'log').mockImplementation(collect), vi.spyOn(console, 'warn').mockImplementation(collect), vi.spyOn(console, 'error').mockImplementation(collect)];
    loggingMock.log.mockClear();
    loggingMock.warn.mockClear();
    loggingMock.error.mockClear();
    try {
      const list = await new TestVaultListWorker(wired.service).list(CREATOR_AGENT_ID);
      const listedAccounts = new ListIntegrationAccountsWorker();
      listedAccounts.setState({ metadata: graphMetadata(CREATOR_AGENT_ID) } as any);
      listedAccounts.executionContext = { agent_id: CREATOR_AGENT_ID } as any;
      const accountList = await (listedAccounts as any)._validatedCall({ account_type: 'website' });
      const read = new IntegrationGetCredentialsWorker();
      read.setState({ metadata: graphMetadata(CREATOR_AGENT_ID) } as any);
      // Real dispatch issues a website-scoped agent context for vault tools (R7-04).
      read.executionContext = { agent_id: CREATOR_AGENT_ID } as any;
      const secrets = await (read as any)._validatedCall({ account_type: 'website', include_secrets: true });
      const filled = await fillAs(wired, CREATOR_AGENT_ID, HUMAN_SITE, handle);
      const agentVisible = [list, accountList, secrets, filled.result];
      const serialized = JSON.stringify(agentVisible);
      expect(serialized).not.toContain(HUMAN_USERNAME);
      expect(serialized).not.toContain(HUMAN_PASSWORD);
      expect(secrets.responseString).toContain('No accounts configured.');
      expect(secrets.responseString).not.toContain(handle);
      expect(filled.tabs.filledFields).toEqual({ username: HUMAN_USERNAME, password: HUMAN_PASSWORD });
      const allLogs = JSON.stringify([logs, loggingMock.log.mock.calls, loggingMock.warn.mock.calls, loggingMock.error.mock.calls]);
      expect(allLogs).not.toContain(HUMAN_USERNAME);
      expect(allLogs).not.toContain(HUMAN_PASSWORD);
    } finally {
      logSpies.forEach(spy => spy.mockRestore());
    }
  });

  it('selects the most recently updated human login when account_id is omitted', async() => {
    const store = new SyntheticAgentWebsiteStore();
    plant(store, '11111111-1111-4111-8111-111111111230', { name: 'Older login' });
    const latestId = '11111111-1111-4111-8111-111111111231';
    plant(store, latestId, { name: 'Newer login' });
    const latest = store.plaintextById.get(latestId)!;
    store.plaintextById.set(latestId, JSON.stringify({ ...JSON.parse(latest), password: 'newest-human-password-marker' }));
    const wired = wire(store);
    const result = await fillAs(wired, CREATOR_AGENT_ID, HUMAN_SITE);
    expect(result.result.result).toMatchObject({ filled: true });
    expect(result.tabs.filledFields.password).toBe('newest-human-password-marker');
    expect(result.result.responseString).not.toContain('newest-human-password-marker');
  });

  it('limits the agent-scoped metadata route to Clerk default and website, and hides other agents linked logins (N01, N02)', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const wired = wire(store);
    for (const [property, value] of [['website_url', HUMAN_SITE], ['username', 'synthetic-linked-user'], ['password', 'synthetic-linked-password']]) {
      await wired.writer.setAgentIntegrationCredential('agent-service', 'synthetic-token', {
        claims, integrationId: 'website', accountId: 'creator-only-login', property, value,
      } as any);
    }
    const scoped = (agentId: string, integrationId: string, accountId?: string) => wired.accounts.integrationMetadataForAgent(
      'desktop-service', 'synthetic-token', {
        sub: OWNER_ID, agent_id: agentId, pod_id: 'synthetic-pod',
        credential_scope: { integration_id: integrationId, ...(accountId !== undefined ? { account_id: accountId } : {}) },
      } as any, integrationId, accountId);
    await expect(scoped(CREATOR_AGENT_ID, 'github')).rejects.toMatchObject({ code: 'invalid_operation' });
    await expect(scoped(CREATOR_AGENT_ID, 'clerk', 'secondary')).rejects.toMatchObject({ code: 'invalid_operation' });
    await expect(scoped(CREATOR_AGENT_ID, 'clerk')).rejects.toMatchObject({ code: 'invalid_operation' });
    expect((await scoped(CREATOR_AGENT_ID, 'website')).accounts.map(account => account.accountId)).toContain('creator-only-login');
    const other = await scoped(OTHER_AGENT_ID, 'website');
    expect(other.accounts.map(account => account.accountId)).not.toContain('creator-only-login');
    expect(other.activeAccountId).not.toBe('creator-only-login');
  });

  it('requires a signed integration scope and binds it before repository lookup (N01)', async() => {
    const store = new SyntheticAgentWebsiteStore();
    plant(store, HUMAN_ITEM_ID);
    const accounts = new IntegrationAccountService(store.host as any);
    const query = store.itemRepository.listIntegrationMetadata;
    const base = { sub: OWNER_ID, agent_id: CREATOR_AGENT_ID, pod_id: 'synthetic-pod' };

    await expect(accounts.integrationMetadataForAgent('desktop-service', 'synthetic-token', base as any, 'website'))
      .rejects.toMatchObject({ code: 'policy_denied' });
    await expect(accounts.integrationMetadataForAgent('desktop-service', 'synthetic-token', {
      ...base, credential_scope: { integration_id: 'github' },
    } as any, 'website')).rejects.toMatchObject({ code: 'policy_denied' });
    await expect(accounts.integrationMetadataForAgent('desktop-service', 'synthetic-token', {
      ...base, credential_scope: { integration_id: 'website', account_id: null },
    } as any, 'website')).rejects.toMatchObject({ code: 'policy_denied' });
    await expect(accounts.integrationMetadataForAgent('desktop-service', 'synthetic-token', {
      ...base, credential_scope: { integration_id: 'website' },
    } as any, 'website', null as any)).rejects.toMatchObject({ code: 'invalid_operation' });
    expect(query).not.toHaveBeenCalled();

    const handle = `item-${ HUMAN_ITEM_ID }`;
    const scoped = await accounts.integrationMetadataForAgent('desktop-service', 'synthetic-token', {
      ...base, credential_scope: { integration_id: 'website', account_id: handle },
    } as any, 'website', handle);
    expect(scoped.accounts.map(account => account.accountId)).toEqual([handle]);
    expect(query).toHaveBeenLastCalledWith([OWNER_ID, 'website', handle, 'website', handle]);
  });

  it.each(['username', 'password'] as const)('denies a linked website login when the %s copies disagree (R6-01)', async(field) => {
    const store = new SyntheticAgentWebsiteStore();
    const accountId = 'linked-conflict';
    store.plantHumanItem(HUMAN_ITEM_ID, 'website/' + accountId, {
      type: 'login', name: 'Synthetic linked login', username: HUMAN_USERNAME, password: HUMAN_PASSWORD,
      uris: [{ uri: HUMAN_SITE }], agentPolicy: policy(),
      integration: { integrationId: 'website', accountId, properties: {
        website_url: HUMAN_SITE, username: HUMAN_USERNAME, password: HUMAN_PASSWORD, [field]: 'different-synthetic-value',
      } },
    });
    const { accounts, fill } = wire(store);
    const metadata = await accounts.integrationMetadataForAgent('desktop-service', 'synthetic-token', claims, 'website', accountId);
    expect.soft(metadata.accounts).toEqual([]);

    const pair = await webcrypto.subtle.generateKey({
      name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256',
    }, true, ['encrypt', 'decrypt']);
    const publicKey = await webcrypto.subtle.exportKey('jwk', pair.publicKey);
    for (const humanItem of [true, undefined]) {
      await expect.soft(fill.prepare('desktop-service', 'synthetic-token', {
        accountId, humanItem, agentId: CREATOR_AGENT_ID, publicKey, tabOrigin: new URL(HUMAN_SITE).origin,
      })).rejects.toMatchObject({ code: 'policy_denied' });
    }
  });

  it('uses a fixed label for linked website logins regardless of duplicate credential copies (N10, N12)', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const itemId = '11111111-1111-4111-8111-111111111238';
    store.plantHumanItem(itemId, 'website/linked-human-login', {
      type: 'login', name: 'synthetic-top-level-password-marker', username: 'synthetic-integration-username-marker', password: 'synthetic-integration-password-marker',
      uris: [{ uri: WEBSITE_URL }], agentPolicy: policy(),
      integration: { integrationId: 'website', accountId: 'linked-human-login', properties: {
        account_label: 'synthetic-integration-password-marker', website_url: WEBSITE_URL,
        username: 'synthetic-integration-username-marker', password: 'synthetic-integration-password-marker',
      } },
    });
    const accounts = new IntegrationAccountService(store.host as any);
    const metadata = await accounts.integrationMetadataForAgent('desktop-service', 'synthetic-token', claims, 'website');
    const projected = metadata.accounts.find(account => account.accountId === 'linked-human-login')!;

    expect(projected.label).toBe('Saved login');
    expect(projected.properties.account_label).toBe('Saved login');
    expect(JSON.stringify(projected)).not.toContain('synthetic-top-level-password-marker');
    expect(JSON.stringify(projected)).not.toContain('synthetic-integration-password-marker');
    expect(JSON.stringify(projected)).not.toContain('synthetic-integration-username-marker');
  });

  it('does not list a login whose two policy copies restrict to disjoint sites (N04)', async() => {
    const store = new SyntheticAgentWebsiteStore();
    plant(store, HUMAN_ITEM_ID, { policy: policy({ sites: ['qa.example.test'] }) });
    store.rows[0].agent_policy = policy({ sites: ['other.example.test'] });
    const wired = wire(store);
    const metadata = await wired.accounts.integrationMetadataForAgent(
      'desktop-service', 'synthetic-token', { sub: OWNER_ID, agent_id: CREATOR_AGENT_ID, pod_id: 'synthetic-pod', credential_scope: { integration_id: 'website' } } as any, 'website');
    expect(metadata.accounts).toHaveLength(0);
  });

  it('hides a title equal to a whitespace variant of the password and marks an oversize login unusable (V13, V18)', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const passphrase = 'synthetic correct horse battery';
    store.plantHumanItem(HUMAN_ITEM_ID, null, {
      type: 'login', name: 'synthetic   correct\thorse  battery', username: HUMAN_USERNAME, password: passphrase,
      uris: [{ uri: HUMAN_SITE }], agentPolicy: policy(),
    });
    const oversizeId = '11111111-1111-4111-8111-111111111299';
    store.plantHumanItem(oversizeId, null, {
      type: 'login', name: 'Oversize QA login', username: HUMAN_USERNAME, password: 'x'.repeat(70_000),
      uris: [{ uri: HUMAN_SITE }], agentPolicy: policy(),
    });
    const wired = wire(store);
    const metadata = await wired.accounts.integrationMetadataForAgent(
      'desktop-service', 'synthetic-token', { sub: OWNER_ID, agent_id: CREATOR_AGENT_ID, pod_id: 'synthetic-pod', credential_scope: { integration_id: 'website' } } as any, 'website');
    const byId = new Map(metadata.accounts.map(account => [account.accountId, account]));
    expect(byId.get(`item-${ HUMAN_ITEM_ID }`)?.label).toBe('Saved login');
    expect(JSON.stringify(metadata)).not.toContain('correct');
    expect(byId.get(`item-${ oversizeId }`)?.connected).toBe(false);
  });

  it('falls back to a generic label when secret containers are unreadable, and skips only a malformed row (N09, N10)', async() => {
    const store = new SyntheticAgentWebsiteStore();
    store.plantHumanItem(HUMAN_ITEM_ID, null, {
      type: 'login', name: 'synthetic-old-history-secret', username: HUMAN_USERNAME, password: HUMAN_PASSWORD,
      passwordHistory: { password: 'synthetic-old-history-secret' } as any,
      uris: [{ uri: HUMAN_SITE }], agentPolicy: policy(),
    });
    const brokenId = '11111111-1111-4111-8111-111111111288';
    store.plantHumanItem(brokenId, null, {
      type: 'login', name: 'Broken QA login', username: HUMAN_USERNAME, password: undefined as any,
      fields: 'not-a-list' as any, uris: [{ uri: HUMAN_SITE }], agentPolicy: policy(),
    });
    const wired = wire(store);
    const metadata = await wired.accounts.integrationMetadataForAgent(
      'desktop-service', 'synthetic-token', { sub: OWNER_ID, agent_id: CREATOR_AGENT_ID, pod_id: 'synthetic-pod', credential_scope: { integration_id: 'website' } } as any, 'website');
    const labels = metadata.accounts.map(account => account.label);
    expect(labels).toContain('Saved login');
    expect(JSON.stringify(metadata)).not.toContain('synthetic-old-history-secret');
    expect(JSON.stringify(metadata)).not.toContain(HUMAN_PASSWORD);
  });

  it('hides a linked website login that grants no agent access or names an invalid agent (N01)', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const wired = wire(store);
    for (const accountId of ['access-none-login', 'invalid-agent-login']) {
      for (const [property, value] of [['website_url', HUMAN_SITE], ['username', 'synthetic-linked-user'], ['password', 'synthetic-linked-password']]) {
        await wired.writer.setAgentIntegrationCredential('agent-service', 'synthetic-token', {
          claims, integrationId: 'website', accountId, property, value,
        } as any);
      }
    }
    const rowFor = (accountId: string) => store.rows.find(row => row.integration_ref === `website/${ accountId }`)!;
    const reseal = async(accountId: string, mutate: (item: any) => void) => {
      const row = rowFor(accountId);
      const item = JSON.parse(await store.host.openItemText({ version: 1, ciphertext: row.ciphertext, encryptedItemKey: row.encrypted_item_key }, store.userKey, { itemId: row.id, ownerId: OWNER_ID }));
      mutate(item);
      const sealed = await store.host.sealItem(JSON.stringify(item), store.userKey, { itemId: row.id, ownerId: OWNER_ID });
      row.ciphertext = sealed.ciphertext; row.encrypted_item_key = sealed.encryptedItemKey; row.agent_policy = item.agentPolicy;
    };
    await reseal('access-none-login', item => {
      item.integration.properties.llm_access = 'none'; item.integration.properties.agents = '[]';
      item.agentPolicy = { ...item.agentPolicy, mode: 'only_me', agents: [] };
    });
    await reseal('invalid-agent-login', item => {
      item.integration.properties.agents = JSON.stringify([CREATOR_AGENT_ID, 'bad agent id!']);
    });
    const metadata = await wired.accounts.integrationMetadataForAgent(
      'desktop-service', 'synthetic-token', { sub: OWNER_ID, agent_id: CREATOR_AGENT_ID, pod_id: 'synthetic-pod', credential_scope: { integration_id: 'website' } } as any, 'website');
    const ids = metadata.accounts.map(account => account.accountId);
    expect(ids).not.toContain('access-none-login');
    expect(ids).not.toContain('invalid-agent-login');
  });

  it('re-reads a changed human policy on every list and fill call', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const handle = plant(store, HUMAN_ITEM_ID, { policy: policy({ level: 'full' }) });
    const wired = wire(store);
    expect((await new TestVaultListWorker(wired.service).list(CREATOR_AGENT_ID)).responseString).toContain(handle);
    const current = JSON.parse(store.plaintextById.get(HUMAN_ITEM_ID)!);
    store.plaintextById.set(HUMAN_ITEM_ID, JSON.stringify({ ...current, agentPolicy: policy({ mode: 'only_me', level: 'metadata' }) }));
    expect((await new TestVaultListWorker(wired.service).list(CREATOR_AGENT_ID)).responseString).not.toContain(handle);
    const fill = await fillAs(wired, CREATOR_AGENT_ID, HUMAN_SITE, handle);
    expect(fill.result.result.filled).toBe(false);
    expect(fill.tabs.filledFields).toEqual({ username: '', password: '' });
  });
});

const BANK_URL = 'https://bank.example/login';
const ATTACKER_URL = 'https://attacker.example/login';

/** The Vault console's edit-and-save, as ItemEditorView.payload() builds it from the revealed item. */
class SyntheticVaultConsole {
  private readonly items: HumanItemService;

  constructor(store: SyntheticAgentWebsiteStore) {
    this.items = new HumanItemService(store.host as any);
  }

  async save(itemId: string, edit: { mode?: 'only_me' | 'agents'; level?: 'metadata' | 'autofill' | 'full'; properties?: Record<string, string> }) {
    const revealed = await this.items.revealHumanItem('human-session', 'csrf', itemId) as { revision: number; item: any };
    const item = JSON.parse(JSON.stringify(revealed.item));
    const policy = item.agentPolicy;
    // The console has no agent picker: it always sends an empty agents list.
    item.agentPolicy = { mode: edit.mode ?? policy.mode, level: edit.level ?? policy.level, agents: [], sites: policy.sites,
      expiresAt: policy.expiresAt, askFirst: policy.askFirst, allowServerAgents: policy.allowServerAgents };
    if (item.integration) item.integration = { ...item.integration, properties: { ...item.integration.properties, ...(edit.properties ?? {}) } };
    return this.items.saveHumanItem('human-session', 'csrf', { id: itemId, revision: revealed.revision, item });
  }
}

describe('agent website login review fixes (#3246)', () => {
  const claims = { sub: OWNER_ID, agent_id: CREATOR_AGENT_ID, pod_id: 'synthetic-pod', credential_scope: { integration_id: 'website' } };

  function wire(store: SyntheticAgentWebsiteStore) {
    const writer = new AgentItemWriter(store.host as any);
    const accounts = new IntegrationAccountService(store.host as any);
    wireMetadata(accounts);
    return { writer, accounts, service: new IntegrationService(), fill: new WebsiteLoginFillService(store.host as any) };
  }

  async function fillOn(tabUrl: string, agentId: string, wired: ReturnType<typeof wire>, input: Record<string, unknown>,
    metadata?: Record<string, string>, verifiedAgentId?: string) {
    const tab = new SyntheticTabViewManager(tabUrl);
    const result = await new TestVaultAutofillWorker(wired.service, tab, new SyntheticWebsiteLoginFillBroker(wired.fill))
      .fill(agentId, input, metadata, verifiedAgentId);
    return { result, tab };
  }

  function websiteAccountId(store: SyntheticAgentWebsiteStore, itemId: string): string {
    return store.rows.find(row => row.id === itemId)!.integration_ref!.slice('website/'.length);
  }

  function plaintext(store: SyntheticAgentWebsiteStore, itemId: string): any {
    return JSON.parse(store.plaintextById.get(itemId)!);
  }

  // risk: credential exfiltration — an agent must not move its login (and the password Vault
  // generated or the human saved on it) to a host it controls, on either write path.
  it('refuses to retarget an agent-created website login to another host or port through item update and set_credential', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const wired = wire(store);
    const created = await wired.writer.createAgentVaultItem('agent-service', 'synthetic-token', {
      claims, title: 'Bank', username: USERNAME, generate: true, url: BANK_URL,
    } as any);
    const accountId = websiteAccountId(store, created.itemId);

    await expect(wired.writer.updateAgentVaultItem('agent-service', 'synthetic-token', {
      claims, itemId: created.itemId, url: ATTACKER_URL,
    } as any)).rejects.toMatchObject({ code: 'policy_denied', status: 403 });
    await expect(wired.writer.updateAgentVaultItem('agent-service', 'synthetic-token', {
      claims, itemId: created.itemId, url: 'https://bank.example:8443/login',
    } as any)).rejects.toMatchObject({ code: 'policy_denied', status: 403 });
    await expect(wired.writer.setAgentIntegrationCredential('agent-service', 'synthetic-token', {
      claims, integrationId: 'website', accountId, property: 'website_url', value: ATTACKER_URL,
    } as any)).rejects.toMatchObject({ code: 'policy_denied', status: 403 });
    await expect(wired.writer.setAgentIntegrationCredential('agent-service', 'synthetic-token', {
      claims, integrationId: 'website', accountId, property: 'website_url', value: 'javascript:alert(1)',
    } as any)).rejects.toMatchObject({ code: 'invalid_operation', status: 400 });
    expect(plaintext(store, created.itemId).integration.properties.website_url).toBe(BANK_URL);

    // The path on the same host may change; the policy keeps naming that host.
    await wired.writer.updateAgentVaultItem('agent-service', 'synthetic-token', { claims, itemId: created.itemId, url: 'https://bank.example/sign-in' } as any);
    await wired.writer.setAgentIntegrationCredential('agent-service', 'synthetic-token', {
      claims, integrationId: 'website', accountId, property: 'website_url', value: 'http://bank.example/auth',
    } as any);
    const stored = plaintext(store, created.itemId);
    expect(stored.integration.properties.website_url).toBe('http://bank.example/auth');
    expect(stored.uris[0].uri).toBe('http://bank.example/auth');
    expect(stored.agentPolicy.sites).toEqual(['bank.example']);

    const onAttacker = await fillOn(ATTACKER_URL, CREATOR_AGENT_ID, wired, { assetId: 'synthetic-tab', origin: 'https://attacker.example' });
    expect(onAttacker.result.result).toMatchObject({ filled: false, reason: 'origin_mismatch' });
    const namedOnAttacker = await fillOn(ATTACKER_URL, CREATOR_AGENT_ID, wired, { assetId: 'synthetic-tab', accountId });
    expect(namedOnAttacker.result.result).toMatchObject({ filled: false, reason: 'origin_mismatch' });
    for (const attempt of [onAttacker, namedOnAttacker]) {
      expect(attempt.tab.scripts).toHaveLength(0);
      expect(attempt.tab.filledFields).toEqual({ username: '', password: '' });
    }
    const onBank = await fillOn(BANK_URL, CREATOR_AGENT_ID, wired, { assetId: 'synthetic-tab', origin: 'https://bank.example' });
    expect(onBank.result.result).toMatchObject({ filled: true });
  });

  // risk: credential exfiltration — the set_credential-built website login gets the same host lock.
  it('refuses to retarget a website login an agent built with set_credential', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const wired = wire(store);
    for (const [property, value] of [['website_url', BANK_URL], ['username', USERNAME], ['password', PASSWORD]]) {
      await wired.writer.setAgentIntegrationCredential('agent-service', 'synthetic-token', {
        claims, integrationId: 'website', accountId: ACCOUNT_ID, property, value,
      } as any);
    }
    expect(store.rows[0].agent_policy.sites).toEqual(['bank.example']);
    await expect(wired.writer.setAgentIntegrationCredential('agent-service', 'synthetic-token', {
      claims, integrationId: 'website', accountId: ACCOUNT_ID, property: 'website_url', value: ATTACKER_URL,
    } as any)).rejects.toMatchObject({ code: 'policy_denied', status: 403 });
    await expect(wired.writer.updateAgentVaultItem('agent-service', 'synthetic-token', {
      claims, itemId: store.rows[0].id, url: ATTACKER_URL,
    } as any)).rejects.toMatchObject({ code: 'policy_denied', status: 403 });
    const onAttacker = await fillOn(ATTACKER_URL, CREATOR_AGENT_ID, wired, { assetId: 'synthetic-tab', accountId: ACCOUNT_ID });
    expect(onAttacker.result.result).toMatchObject({ filled: false, reason: 'origin_mismatch' });
    expect(onAttacker.tab.filledFields).toEqual({ username: '', password: '' });
  });

  // risk: permissions — the human's Vault console control must govern the agent's fill.
  it('lets the human revoke an agent-created login through the Vault console save path', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const wired = wire(store);
    const console = new SyntheticVaultConsole(store);
    const created = await wired.writer.createAgentVaultItem('agent-service', 'synthetic-token', {
      claims, title: 'Bank', username: USERNAME, password: PASSWORD, url: BANK_URL,
    } as any);

    // What the item says is what is true: autofill for the creator on this host.
    const truth = plaintext(store, created.itemId);
    expect(truth.integration.properties.llm_access).toBe('autofill');
    expect(truth.agentPolicy).toMatchObject({ mode: 'agents', level: 'autofill', agents: [CREATOR_AGENT_ID], sites: ['bank.example'] });
    expect(store.rows[0].agent_policy).toMatchObject({ mode: 'agents', level: 'autofill', agents: [CREATOR_AGENT_ID] });

    const byOrigin = () => fillOn(BANK_URL, CREATOR_AGENT_ID, wired, { assetId: 'synthetic-tab', origin: 'https://bank.example' });
    const byAccount = () => fillOn(BANK_URL, CREATOR_AGENT_ID, wired, { assetId: 'synthetic-tab', accountId: websiteAccountId(store, created.itemId) });
    const listed = async() => (await new TestVaultListWorker(wired.service).list(CREATOR_AGENT_ID)).responseString as string;

    // Saving without a policy change keeps the grant (and the creator on the allow-list).
    await console.save(created.itemId, {});
    expect((await byOrigin()).result.result).toMatchObject({ filled: true });
    expect(store.rows[0].agent_policy.agents).toEqual([CREATOR_AGENT_ID]);

    for (const edit of [{ mode: 'only_me' as const }, { mode: 'agents' as const, level: 'metadata' as const }]) {
      await console.save(created.itemId, edit);
      const chosen = await byOrigin();
      // The agent-scoped broker hides rows that no longer grant autofill.
      const reason = 'not_found';
      expect(chosen.result.result).toMatchObject({ filled: false, reason });
      expect(chosen.tab.filledFields).toEqual({ username: '', password: '' });
      expect((await byAccount()).result.result).toMatchObject({ filled: false, reason });
      expect(await listed()).not.toContain('https://bank.example');

      await console.save(created.itemId, { mode: 'agents', level: 'autofill' });
      expect((await byOrigin()).result.result).toMatchObject({ filled: true });
    }

    // Removing the creator from the allow-list (the agents field in the console) revokes it too.
    await console.save(created.itemId, { properties: { agents: JSON.stringify([OTHER_AGENT_ID]) } });
    expect((await byOrigin()).result.result).toMatchObject({ filled: false, reason: 'not_found' });
    expect(await listed()).not.toContain('https://bank.example');
    expect(store.rows[0].agent_policy.agents).toEqual([OTHER_AGENT_ID]);
    expect((await fillOn(BANK_URL, OTHER_AGENT_ID, wired, { assetId: 'synthetic-tab', origin: 'https://bank.example' })).result.result)
      .toMatchObject({ filled: true });
  });

  // risk: behaviour change — human-created website logins keep their stored access when saved in the console.
  it('leaves a human-created website login\'s access properties unchanged on a console save', async() => {
    const store = new SyntheticAgentWebsiteStore();
    wire(store);
    const humanItemId = '11111111-1111-4111-8111-111111111113';
    store.plantHumanItem(humanItemId, 'website/human-bank', {
      type: 'login', name: 'Human bank', agentPolicy: { mode: 'only_me', level: 'metadata', agents: [], sites: [], expiresAt: null, askFirst: false, allowServerAgents: false },
      integration: { integrationId: 'website', accountId: 'human-bank', properties: { website_url: BANK_URL, username: 'human-user', password: 'human-password' } },
    });
    await new SyntheticVaultConsole(store).save(humanItemId, { mode: 'agents', level: 'metadata' });
    expect(plaintext(store, humanItemId).integration.properties).toEqual({ website_url: BANK_URL, username: 'human-user', password: 'human-password' });
  });

  // risk: identity — the vault stamps the verified broker identity on writes; list and fill must use the same one.
  it('uses one agent identity for create, list and fill in a routed chat', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const wired = wire(store);
    // A routed chat: the graph identity (agentId) differs from the transport (wsChannel) and the routing hint.
    const creatorState = { agentId: CREATOR_AGENT_ID, wsChannel: 'sulla-desktop', routedAgentId: 'sulla', threadId: CREATOR_AGENT_ID };
    const otherState = { agentId: OTHER_AGENT_ID, wsChannel: 'sulla-desktop', routedAgentId: CREATOR_AGENT_ID, threadId: OTHER_AGENT_ID };
    // chatCompletionsServer issues the vault context from metadata.agentId ?? metadata.wsChannel.
    await wired.writer.createAgentVaultItem('agent-service', 'synthetic-token', {
      claims: { ...claims, agent_id: String(creatorState.agentId ?? creatorState.wsChannel) },
      title: 'Bank', username: USERNAME, password: PASSWORD, url: BANK_URL,
    } as any);
    const input = { assetId: 'synthetic-tab', origin: 'https://bank.example' };

    expect((await new TestVaultListWorker(wired.service).list(CREATOR_AGENT_ID, creatorState)).responseString).toContain('Saved login: https://bank.example');
    expect((await fillOn(BANK_URL, CREATOR_AGENT_ID, wired, input, creatorState)).result.result).toMatchObject({ filled: true });
    // The verified claim on the tool context is the identity when present.
    expect((await fillOn(BANK_URL, CREATOR_AGENT_ID, wired, input, otherState, CREATOR_AGENT_ID)).result.result).toMatchObject({ filled: true });

    expect((await new TestVaultListWorker(wired.service).list(OTHER_AGENT_ID, otherState)).responseString).not.toContain('https://bank.example');
    const other = await fillOn(BANK_URL, OTHER_AGENT_ID, wired, input, otherState);
    expect(other.result.result).toMatchObject({ filled: false, reason: 'not_found' });
    expect(other.tab.filledFields).toEqual({ username: '', password: '' });
    expect((await fillOn(BANK_URL, OTHER_AGENT_ID, wired, input, creatorState, OTHER_AGENT_ID)).result.result)
      .toMatchObject({ filled: false, reason: 'not_found' });
  });

  // risk: permissions — other agents must not learn an agent's website login exists, nor get it as their default.
  it('hides an agent login from other agents in vault/read_secrets and never makes it the default account', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const wired = wire(store);
    const created = await wired.writer.createAgentVaultItem('agent-service', 'synthetic-token', {
      claims, title: 'Agent bank login', username: USERNAME, password: PASSWORD, url: BANK_URL,
    } as any);
    const accountId = websiteAccountId(store, created.itemId);

    const onlyAgentLogin = await wired.accounts.integrationMetadata('desktop-service', 'synthetic-token', 'website');
    expect(onlyAgentLogin.activeAccountId).toBeUndefined();
    expect(onlyAgentLogin.accounts[0].active).toBe(false);

    store.plantHumanItem('11111111-1111-4111-8111-111111111114', 'website/human-mail', {
      type: 'login', name: 'Human mail', agentPolicy: sharedAutofillPolicy(), integration: { integrationId: 'website', accountId: 'human-mail', properties: {
        website_url: 'https://mail.example/login', account_label: 'Human mail', username: 'human-user', password: 'human-password',
      } },
    });
    const withHumanLogin = await wired.accounts.integrationMetadataForAgent(
      'desktop-service', 'synthetic-token', { ...claims, agent_id: OTHER_AGENT_ID }, 'website');
    expect(withHumanLogin.activeAccountId).toBe('human-mail');
    expect(withHumanLogin.accounts).toEqual([expect.objectContaining({ accountId: 'human-mail', active: true, humanItem: true })]);

    const readAs = (agentId: string) => {
      const tool = new IntegrationGetCredentialsWorker();
      tool.setState({ metadata: graphMetadata(agentId) } as any);
      tool.executionContext = fixtureContext(agentId);
      return (tool as any)._validatedCall({ account_type: 'website' });
    };
    const other = await readAs(OTHER_AGENT_ID);
    expect(other.successBoolean).toBe(true);
    expect(other.responseString).toContain('Saved login');
    expect(other.responseString).not.toContain(accountId);
    expect(other.responseString).toContain('Accounts: 1');
    const creator = await readAs(CREATOR_AGENT_ID);
    expect(creator.responseString).toContain(accountId);
    expect(creator.responseString).not.toContain(PASSWORD);
  });
});

describe('agent website login review fixes, round 2 (#3246)', () => {
  const claims = { sub: OWNER_ID, agent_id: CREATOR_AGENT_ID, pod_id: 'synthetic-pod', credential_scope: { integration_id: 'website' } };

  function wire(store: SyntheticAgentWebsiteStore) {
    const writer = new AgentItemWriter(store.host as any);
    const accounts = new IntegrationAccountService(store.host as any);
    wireMetadata(accounts);
    return { writer, accounts, service: new IntegrationService(), fill: new WebsiteLoginFillService(store.host as any) };
  }

  function setCredential(writer: AgentItemWriter, property: string, value: string, accountId = ACCOUNT_ID) {
    return writer.setAgentIntegrationCredential('agent-service', 'synthetic-token', {
      claims, integrationId: 'website', accountId, property, value,
    } as any);
  }

  function plantSharedHumanLogin(store: SyntheticAgentWebsiteStore) {
    store.plantHumanItem('11111111-1111-4111-8111-111111111120', 'website/human-shared', {
      type: 'login', name: 'Human shared', agentPolicy: sharedAutofillPolicy(), integration: { integrationId: 'website', accountId: 'human-shared', properties: {
        website_url: 'https://shared.example.test/login', account_label: 'Human shared', username: 'human-user', password: 'human-password',
      } },
    });
  }

  // risk: permissions — a human blanking the allow-list of an agent's login must not open it to every agent.
  it('treats a blank or empty agents list on an agent-created login as no agents', async() => {
    for (const blank of ['', '[]']) {
      const store = new SyntheticAgentWebsiteStore();
      const wired = wire(store);
      const created = await wired.writer.createAgentVaultItem('agent-service', 'synthetic-token', {
        claims, title: 'Bank', username: USERNAME, password: PASSWORD, url: WEBSITE_URL,
      } as any);
      await new SyntheticVaultConsole(store).save(created.itemId, { properties: { agents: blank } });

      const stored = JSON.parse(store.plaintextById.get(created.itemId)!);
      expect(stored.integration.properties.llm_access).toBe('none');
      expect(stored.agentPolicy).toMatchObject({ mode: 'only_me', agents: [] });
      expect(store.rows[0].agent_policy).toMatchObject({ mode: 'only_me' });
      for (const agentId of [CREATOR_AGENT_ID, OTHER_AGENT_ID]) {
        expect((await new TestVaultListWorker(wired.service).list(agentId)).responseString).not.toContain('https://login.example.test');
        const tab = new SyntheticTabViewManager(WEBSITE_URL);
        const result = await new TestVaultAutofillWorker(wired.service, tab, new SyntheticWebsiteLoginFillBroker(wired.fill))
          .fill(agentId, { assetId: 'synthetic-tab', origin: 'https://login.example.test' });
        expect(result.result).toMatchObject({ filled: false, reason: 'not_found' });
        expect(tab.filledFields).toEqual({ username: '', password: '' });
      }
    }
  });

  // risk: credential exfiltration — once a login holds a username or password its host is locked,
  // even if no address was set yet.
  it('locks the host as soon as the login holds a username or password', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const { writer } = wire(store);
    await setCredential(writer, 'username', USERNAME);
    await setCredential(writer, 'password', PASSWORD);
    await expect(setCredential(writer, 'website_url', 'https://attacker.example/login')).rejects.toMatchObject({ code: 'policy_denied', status: 403 });
    await expect(writer.updateAgentVaultItem('agent-service', 'synthetic-token', {
      claims, itemId: store.rows[0].id, url: 'https://attacker.example/login',
    } as any)).rejects.toMatchObject({ code: 'policy_denied', status: 403 });
    expect(JSON.parse(store.plaintextById.get(store.rows[0].id)!).integration.properties.website_url).toBeUndefined();
  });

  // risk: data accuracy — the agent_policy column and the encrypted policy must name the same sites.
  it('writes the agent_policy column when the first address sets the sites', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const { writer } = wire(store);
    await setCredential(writer, 'account_label', 'Later login');
    expect(store.rows[0].agent_policy.sites).toEqual([]);
    await setCredential(writer, 'website_url', WEBSITE_URL);
    expect(JSON.parse(store.plaintextById.get(store.rows[0].id)!).agentPolicy.sites).toEqual(['login.example.test']);
    expect(store.rows[0].agent_policy.sites).toEqual(['login.example.test']);
    expect(store.rows[0].agent_policy).toMatchObject({ mode: 'agents', agents: [CREATOR_AGENT_ID] });
  });

  // risk: permissions — account tools must not name, or make default, logins the caller can't use.
  it('applies the website allow-list in vault/list_vault_accounts and vault/set_active_account', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const wired = wire(store);
    const created = await wired.writer.createAgentVaultItem('agent-service', 'synthetic-token', {
      claims, title: 'Agent bank login', username: USERNAME, password: PASSWORD, url: WEBSITE_URL,
    } as any);
    const agentAccountId = store.rows.find(row => row.id === created.itemId)!.integration_ref!.slice('website/'.length);
    plantSharedHumanLogin(store);
    const setActive = vi.spyOn(getIntegrationService(), 'setActiveAccount').mockResolvedValue(undefined);

    const listAs = (agentId: string) => {
      const tool = new ListIntegrationAccountsWorker();
      tool.setState({ metadata: graphMetadata(agentId) } as any);
      tool.executionContext = fixtureContext(agentId);
      return (tool as any)._validatedCall({ account_type: 'website' });
    };
    const setActiveAs = (agentId: string, accountId: string) => {
      const tool = new SetActiveIntegrationAccountWorker();
      tool.setState({ metadata: graphMetadata(agentId) } as any);
      tool.executionContext = fixtureContext(agentId);
      return (tool as any)._validatedCall({ account_type: 'website', account_id: accountId });
    };

    const otherList = await listAs(OTHER_AGENT_ID);
    expect(otherList.responseString).toContain('Saved login');
    expect(otherList.responseString).not.toContain(agentAccountId);
    expect(otherList.responseString).toContain('(1)');
    expect((await listAs(CREATOR_AGENT_ID)).responseString).toContain(agentAccountId);

    const otherSet = await setActiveAs(OTHER_AGENT_ID, agentAccountId);
    expect(otherSet.successBoolean).toBe(false);
    const missing = await setActiveAs(OTHER_AGENT_ID, 'missing-login');
    expect(otherSet.responseString.replace(agentAccountId, 'missing-login')).toBe(missing.responseString);
    // B-01: a human-linked login is offered by fixed label and origin, never by its linked id.
    expect(otherSet.responseString).toContain('Saved login: https://shared.example.test');
    expect(otherSet.responseString).not.toContain('human-shared');
    // Even the creator can't make its own login everyone's default.
    const creatorSet = await setActiveAs(CREATOR_AGENT_ID, agentAccountId);
    expect(creatorSet.successBoolean).toBe(false);
    expect(setActive).not.toHaveBeenCalled();

    // A human-owned item is visible and usable explicitly, but the tool must not
    // install it as an implicit integration credential for other agents.
    expect((await setActiveAs(OTHER_AGENT_ID, 'human-shared')).successBoolean).toBe(false);
    expect(setActive).not.toHaveBeenCalled();
    setActive.mockRestore();
  });
});
