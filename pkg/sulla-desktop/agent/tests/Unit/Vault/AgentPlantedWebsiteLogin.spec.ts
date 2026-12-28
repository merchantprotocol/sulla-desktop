// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { runInNewContext } from 'node:vm';
import { webcrypto } from 'node:crypto';
import { TextDecoder } from 'node:util';

import { beforeEach, describe, expect, it, vi } from 'vitest';

// The default tab resolver reaches Electron-backed registries. These unit specs
// supply their own synthetic tab boundary, so keep those outside dependencies inert.
vi.mock('@pkg/main/browserTabs/InlineBrowserSessionService', () => ({
  inlineBrowserSessionService: {
    listForAgents: vi.fn(async () => []),
    getWebContents: vi.fn(() => null),
    waitForAgent: vi.fn(async () => false),
  },
}));
vi.mock('@pkg/main/chromeApi/ChromeApiService', () => ({
  getChromeApi: vi.fn(() => ({ getHiddenTabWebContents: vi.fn(() => null) })),
}));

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
import { ListIntegrationAccountsWorker } from '../../../tools/integrations/list_vault_accounts';
import { SetActiveIntegrationAccountWorker } from '../../../tools/integrations/set_active_integration_account';
import { WebsiteLoginAutofillHandler } from '../../../../main/startup/VaultTransferIpc';
import { TabCaller } from '../../../../main/browserTabs/TabCaller';
import { LocalVaultBrokerClientSupport } from '../../../../vault-broker/LocalVaultBrokerClientSupport';
import type { ToolExecutionContext } from '../../../tools/executionContext';
import { tabRegistry } from '../../../../main/browserTabs/TabRegistry';
import { AgentItemWriter } from '../../../../../../services/sulla-vault/src/localAuthority/AgentItemWriter';
import { HumanItemService } from '../../../../../../services/sulla-vault/src/localAuthority/HumanItemService';
import { IntegrationAccountService } from '../../../../../../services/sulla-vault/src/localAuthority/IntegrationAccountService';
import { WebsiteLoginFillService } from '../../../../../../services/sulla-vault/src/localAuthority/WebsiteLoginFillService';
import { WebsiteLoginMetadata } from '../../../../../../services/sulla-vault/src/localAuthority/WebsiteLoginMetadata';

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
  collection_id: string | null;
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
  readonly websiteLoginMetadata = new WebsiteLoginMetadata();
  readonly activeAccounts = new Map<string, string>();

  readonly itemRepository = {
    insertAgentItem: vi.fn(async(values: unknown[]) => {
      const [id, ownerId, itemType, ciphertext, encryptedItemKey, agentPolicy] = values as [string, string, string, Record<string, string>, Record<string, string>, Record<string, unknown>];
      this.rows.push({ id, owner_user_id: ownerId, collection_id: null, ciphertext, encrypted_item_key: encryptedItemKey,
        item_type: itemType, updated_at: new Date(Date.now() + this.rows.length).toISOString(), agent_policy: agentPolicy, revision: 1, integration_ref: null });
      return { rows: [{ revision: 1 }], rowCount: 1 };
    }),
    findOwnedActiveForAgentUpdate: vi.fn(async([id, ownerId]: unknown[]) => {
      const row = this.rows.find(candidate => candidate.id === id && candidate.owner_user_id === ownerId &&
        candidate.collection_id === null && !candidate.deleted_at);
      return { rows: row ? [{ ...row, created_by_agent: this.createdByAgent.has(row.id) }] : [], rowCount: row ? 1 : 0 };
    }),
    updateOwnedCiphertextIfRevision: vi.fn(async([ciphertext, encryptedItemKey, id, ownerId, revision]: unknown[]) => {
      const row = this.rows.find(candidate => candidate.id === id && candidate.owner_user_id === ownerId &&
        candidate.revision === revision && !candidate.deleted_at);
      if (!row) return { rows: [], rowCount: 0 };
      row.ciphertext = ciphertext as Record<string, string>;
      row.encrypted_item_key = encryptedItemKey as Record<string, string>;
      row.revision += 1;
      return { rows: [{ revision: row.revision }], rowCount: 1 };
    }),
    updateOwnedCiphertextAndPolicyIfRevision: vi.fn(async([ciphertext, encryptedItemKey, agentPolicy, id, ownerId, revision]: unknown[]) => {
      const row = this.rows.find(candidate => candidate.id === id && candidate.owner_user_id === ownerId &&
        candidate.revision === revision && !candidate.deleted_at);
      if (!row) return { rows: [], rowCount: 0 };
      Object.assign(row, { ciphertext, encrypted_item_key: encryptedItemKey, agent_policy: agentPolicy, revision: row.revision + 1 });
      return { rows: [{ revision: row.revision }], rowCount: 1 };
    }),
    findOwnedIntegrationCredential: vi.fn(async([ownerId, integrationRef]: unknown[]) => {
      const row = this.rows.find(candidate => candidate.owner_user_id === ownerId && candidate.integration_ref === integrationRef &&
        candidate.collection_id === null && !candidate.deleted_at);
      return { rows: row ? [{ ...row, created_by_agent: this.createdByAgent.has(row.id) }] : [], rowCount: row ? 1 : 0 };
    }),
    findOwnedHumanWebsiteLogin: vi.fn(async([id, ownerId]: unknown[]) => {
      const row = this.rows.find(candidate => candidate.id === id && candidate.owner_user_id === ownerId &&
        candidate.collection_id === null && !candidate.deleted_at && candidate.item_type === 'login' && candidate.integration_ref === null &&
        !this.createdByAgent.has(candidate.id));
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }),
    existsByIntegrationRefForActivation: vi.fn(async([ownerId, integrationRef]: unknown[]) => {
      const row = this.rows.find(candidate => candidate.owner_user_id === ownerId && candidate.integration_ref === integrationRef && !candidate.deleted_at);
      return { rows: row ? [{ exists: true }] : [], rowCount: row ? 1 : 0 };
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
    listIntegrationMetadata: vi.fn(async([ownerId, integrationId, requestedAccountFilter]: unknown[]) => {
      const accountFilter = integrationId === 'website' && this.websiteLoginMetadata.isHumanItemAccountId(requestedAccountFilter)
        ? null
        : requestedAccountFilter;
      const rows = this.rows.filter(row => {
        const agentIntegration = !!row.integration_ref?.startsWith(`${ String(integrationId) }/`);
        const humanLogin = integrationId === 'website' && row.item_type === 'login' && !this.createdByAgent.has(row.id);
        const accountMatches = accountFilter === null || row.integration_ref === `${ String(integrationId) }/${ String(accountFilter) }` ||
          (humanLogin && this.websiteLoginMetadata.humanItemIdFromAccountId(accountFilter) === row.id);
        return row.owner_user_id === ownerId && row.collection_id === null && !row.deleted_at &&
          (agentIntegration || humanLogin) && accountMatches;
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

  readonly localStore = { findActiveAccount: vi.fn(async(_ownerId: string, integrationId: string) => ({
    rows: [{ active_account_id: this.activeAccounts.get(integrationId) ?? null }],
  })) };
  readonly integrationStateRepository = {
    upsert: vi.fn(async(_ownerId: string, integrationId: string, accountId: string) => {
      this.activeAccounts.set(integrationId, accountId);
    }),
  };
  readonly host = {
    generation: this.generation,
    itemRepository: this.itemRepository,
    auditLogRepository: this.auditLogRepository,
    localStore: this.localStore,
    integrationStateRepository: this.integrationStateRepository,
    db: {},
    validateHumanSession: vi.fn(() => ({ phase: 'unlocked' })),
    auditHumanAction: vi.fn(async() => undefined),
    requireBrokerIdentity: vi.fn(),
    requireDesktopIdentity: vi.fn(),
    integrationMetadata: async(callerId: string, token: string | undefined, integrationId: string, accountFilter?: string) =>
      new IntegrationAccountService(this.host as any).integrationMetadata(callerId, token, integrationId, accountFilter),
    requireGeneration: vi.fn(),
    requireKeys: () => ({ userId: this.userId, userKey: this.userKey }),
    runSecurityOperation: async<T>(operation: () => Promise<T>) => operation(),
    runTransaction: async<T>(operation: (client: object) => Promise<T>) => operation({}),
    sealItem: async(plaintext: string, _key: Uint8Array, context: { itemId: string }) => {
      this.plaintextById.set(context.itemId, plaintext);
      return { ciphertext: { synthetic: 'ciphertext' }, encryptedItemKey: { synthetic: 'key' } };
    },
    openItemText: vi.fn(async(_envelope: unknown, _key: Uint8Array, context: { itemId: string }) => {
      const plaintext = this.plaintextById.get(context.itemId);
      if (!plaintext) throw new Error('Synthetic item is missing');
      return plaintext;
    }),
  };
}

class SyntheticTabViewManager {
  readonly scripts: string[] = [];
  readonly isolatedScripts: string[] = [];
  readonly filledFields = { username: '', password: '' };
  private readonly isolatedForm: SyntheticLoginFillWorld;
  private readonly pageWindow: Record<string, any>;
  private readonly stableWebContents: Record<string, any>;

  get submissionCount(): number { return this.isolatedForm.submissionCount; }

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
    this.stableWebContents = {
      id: 741,
      getURL: () => this.url,
      mainFrame: { origin: new URL(this.url).origin },
      executeJavaScriptInIsolatedWorld: async(_worldId: number, scripts: Array<{ code: string }>) => {
        this.isolatedScripts.push(scripts[0].code);
        return this.isolatedForm.run(scripts[0].code);
      },
    };
  }

  currentUrl(): string { return this.url; }

  /** BrowserTabViewManager.wakeView: this synthetic tab never sleeps. */
  wakeView(_tabId: string): void {}

  getWebContents(_tabId: string) {
    return this.stableWebContents;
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
    expect(creatorList.responseString).toContain('Agent staging login: https://login.example.test');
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
    expect(matchingTab.isolatedScripts).toHaveLength(2);

    // risk: permissions — the Vault access level is the only gate for an agent-created website login.
    const stored = JSON.parse(store.plaintextById.get(store.rows[0].id)!);
    expect(stored.integration.properties).not.toHaveProperty('agents');
    expect(stored.agentPolicy).toMatchObject({ mode: 'agents', level: 'autofill', agents: [], sites: ['login.example.test'] });
    const anotherAgentList = await new TestVaultListWorker(service).list(OTHER_AGENT_ID);
    expect(anotherAgentList.responseString).toContain('Agent staging login: https://login.example.test');
    const anotherAgentTab = new SyntheticTabViewManager('https://login.example.test/sign-in');
    const anotherAgentFill = await new TestVaultAutofillWorker(
      service, anotherAgentTab, new SyntheticWebsiteLoginFillBroker(vaultFill),
    ).fill(OTHER_AGENT_ID, { assetId: 'synthetic-tab', accountId: ACCOUNT_ID });
    expect(anotherAgentFill.result).toMatchObject({ filled: true });
    expect(anotherAgentTab.filledFields).toEqual({ username: USERNAME, password: PASSWORD });
    const metadata = await accounts.integrationMetadata('desktop-service', 'synthetic-token', 'website');
    expect(metadata.activeAccountId).toBe(ACCOUNT_ID);

    // A human-created website login without an agents list keeps the any-agent default.
    store.plantHumanItem('11111111-1111-4111-8111-111111111119', 'website/human-shared', {
      type: 'login', name: 'Human shared', agentPolicy: sharedAutofillPolicy(), integration: { integrationId: 'website', accountId: 'human-shared', properties: {
        website_url: 'https://shared.example.test/login', account_label: 'Human shared', username: 'human-user', password: 'human-password',
      } },
    });
    expect((await new TestVaultListWorker(service).list(OTHER_AGENT_ID)).responseString).toContain('Human shared: https://shared.example.test');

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

  // risk: sign-in and permissions — the documented create path must not add an agent-only gate.
  it('lists and autofills an agent-created login using only the Vault access level', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const { accounts, service, fill } = wire(store);

    const created = await createPassword({ title: 'Staging admin', username: USERNAME, password: PASSWORD, url: WEBSITE_URL });

    expect(created.successBoolean).toBe(true);
    expect(created.responseString).toContain('https://login.example.test');
    expect(created.responseString).toContain('vault/autofill');
    const writeResult = await broker.createItem.mock.results[0].value;
    const metadata = await accounts.integrationMetadata('desktop-service', 'synthetic-token', 'website');
    expect(metadata.accounts).toHaveLength(1);
    expect(metadata.accounts[0].label).toBe('Staging admin');
    expect(metadata.accounts[0].properties).not.toHaveProperty('agents');

    const creatorList = await new TestVaultListWorker(service).list(CREATOR_AGENT_ID);
    expect(creatorList.responseString).toContain('Staging admin: https://login.example.test');

    const creatorFill = await fillAs(CREATOR_AGENT_ID, service, fill, { assetId: 'synthetic-tab', origin: 'https://login.example.test' });
    expect(creatorFill.result.result).toMatchObject({ filled: true, accountName: 'Staging admin', origin: 'https://login.example.test' });
    expect(creatorFill.tab.filledFields).toEqual({ username: USERNAME, password: PASSWORD });

    const otherList = await new TestVaultListWorker(service).list(OTHER_AGENT_ID);
    expect(otherList.responseString).toContain('Staging admin: https://login.example.test');
    const otherFill = await fillAs(OTHER_AGENT_ID, service, fill, { assetId: 'synthetic-tab', origin: 'https://login.example.test' });
    expect(otherFill.result.result).toMatchObject({ filled: true });
    expect(otherFill.tab.filledFields).toEqual({ username: USERNAME, password: PASSWORD });

    for (const response of [created, writeResult, metadata, creatorList, creatorFill.result, otherList, otherFill.result]) {
      expect(JSON.stringify(response)).not.toContain(PASSWORD);
      expect(JSON.stringify(response)).not.toContain(USERNAME);
    }
  });

  it('lists an agent-created login without requiring a verified broker context (R7-04)', async() => {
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

      // A context issuer is not an additional gate for a projected tool call.
      broker.issueLocalBrokerContext.mockReset();
      expect(await dispatch()({ tool }, extra)).toEqual(allowed);
      expect(broker.issueLocalBrokerContext).not.toHaveBeenCalled();

      // The per-item access level, not duplicated expiry metadata, is authoritative.
      row.agent_policy = { ...row.agent_policy, expiresAt: '2000-01-01T00:00:00.000Z' };
      expect((await verified({ tool }, extra)).content[0].text).toContain(accountId);

      // Owner settings and projected tool see the same item-level permission.
      expect((await service.getAccounts('website')).map(account => account.account_id)).toEqual([accountId]);
      broker.integrationMetadata.mockClear();
      broker.issueLocalBrokerContext.mockRejectedValueOnce(new Error('Synthetic context issuer unavailable'));
      const contextless = await dispatch()({ tool }, extra);
      expect.soft(contextless.isError).toBe(false);
      expect.soft(contextless.content[0].text).toContain(accountId);
      // Listing can use public item metadata; it does not need the context issuer.
      expect(broker.integrationMetadata).toHaveBeenCalled();
    } finally {
      approval.mockRestore();
    }
  });

  it('lists an allowed website login from a native workflow without requiring a verified context (R8-01)', async() => {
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
    // S3b (#4688): the workflow resolves tools canonically and checks isRegistered before createTool, so the
    // synthetic registry answers that check too.
    const registered = vi.spyOn(toolRegistry, 'isRegistered').mockImplementation(name => registry.isRegistered(name));
    try {
      broker.integrationMetadata.mockClear();
      broker.issueLocalBrokerContext.mockReset();
      const allowed = await runAs(CREATOR_AGENT_ID);
      expect(allowed).toContain(accountId);
      expect(allowed).not.toContain(USERNAME);
      expect(allowed).not.toContain(PASSWORD);
      expect(broker.issueLocalBrokerContext).not.toHaveBeenCalled();
      expect(await runAs(OTHER_AGENT_ID)).toContain(accountId);

      // A narrower context bound before dispatch must not be replaced by the creator's.
      load.mockImplementationOnce(async name => {
        const worker = await registry.createTool(name);
        worker.executionContext = { ...fixtureContext(CREATOR_AGENT_ID), credential_scope: {
          integration_id: 'website', account_id: 'another-account',
        } };
        return worker;
      });
      broker.issueLocalBrokerContext.mockClear();
      expect(await runAs(CREATOR_AGENT_ID)).toContain(accountId);
      expect(broker.issueLocalBrokerContext).not.toHaveBeenCalled();

      broker.issueLocalBrokerContext.mockRejectedValueOnce(new Error('Synthetic context issuer unavailable'));
      broker.integrationMetadataForAgent.mockClear();
      broker.integrationMetadata.mockClear();
      expect(await runAs(CREATOR_AGENT_ID)).toContain(accountId);
      expect(broker.integrationMetadataForAgent).not.toHaveBeenCalled();
      expect(broker.integrationMetadata).toHaveBeenCalled();
    } finally {
      approval.mockRestore();
      load.mockRestore();
      registered.mockRestore();
      broker.issueLocalBrokerContext.mockReset();
    }
  });

  it.each([
    { copy: 'database', expiry: { expiresAt: '2000-01-01T00:00:00.000Z' } },
    { copy: 'encrypted', expiry: { expiresAt: '2000-01-01T00:00:00.000Z' } },
    { copy: 'database', expiry: { agents: [OTHER_AGENT_ID] } },
    { copy: 'encrypted', expiry: { agents: [OTHER_AGENT_ID] } },
  ])('uses only the Vault access level, not duplicated $copy creator metadata (N01: $expiry)', async({ copy, expiry }) => {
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
    expect.soft((await list()).accounts.map(account => account.accountId)).toEqual([accountId]);
    const otherList = await accounts.integrationMetadataForAgent(
      'desktop-service', 'synthetic-token', { ...claims, agent_id: OTHER_AGENT_ID }, 'website', accountId,
    );
    expect.soft(otherList.accounts.map(account => account.accountId)).toEqual([accountId]);
    const pair = await webcrypto.subtle.generateKey({
      name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256',
    }, true, ['encrypt', 'decrypt']);
    const publicKey = await webcrypto.subtle.exportKey('jwk', pair.publicKey);
    await expect.soft(fill.prepare('desktop-service', 'synthetic-token', {
      accountId, agentId: OTHER_AGENT_ID, publicKey, tabOrigin: new URL(WEBSITE_URL).origin,
    })).resolves.toMatchObject({ version: 1 });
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

  // risk: permissions — a human login follows its Vault AI-access level, not legacy integration metadata.
  it('lets the agent use a human-created login whose Vault setting allows autofill', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const { writer, service, fill } = wire(store);
    store.plantHumanItem('11111111-1111-4111-8111-111111111111', null, {
      type: 'login', name: 'Human plain login', username: 'human-user', password: 'human-password', uris: [{ uri: WEBSITE_URL }],
      agentPolicy: sharedAutofillPolicy(),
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
    expect(list.responseString).toContain('Human plain login: https://login.example.test');
    expect(list.responseString).toContain('Human website login: https://login.example.test');
    expect(list.responseString).toContain('Agent login: https://login.example.test');
    expect(list.responseString).not.toContain('human-login');

    const named = await fillAs(CREATOR_AGENT_ID, service, fill, { assetId: 'synthetic-tab', accountId: 'human-login' });
    const missing = await fillAs(CREATOR_AGENT_ID, service, fill, { assetId: 'synthetic-tab', accountId: 'missing-login' });
    expect(named.result.result).toMatchObject({ filled: true });
    expect(named.tab.filledFields).toEqual({ username: 'human-user', password: 'human-password' });
    expect(missing.result.result).toMatchObject({ filled: false, reason: 'unavailable' });

    const chosen = await fillAs(CREATOR_AGENT_ID, service, fill, { assetId: 'synthetic-tab', origin: 'https://login.example.test' });
    expect(chosen.tab.filledFields).toEqual({ username: USERNAME, password: PASSWORD });

    // Story: Agents can update a human-created website login's password while preserving its agents metadata and website host/protocol/match-mode/only_me boundaries
    // Asked: 2026-12-19 · Source: Sulla Desktop / mobile-relay directive (epic/vault-remove-agent-creator-only-update)
    // Catches: creator-only 403 blocking legitimate updates or weakening human website login URL/only_me protections
    await expect(writer.updateAgentVaultItem('agent-service', 'synthetic-token', {
      claims, itemId: '11111111-1111-4111-8111-111111111112', password: 'synthetic-agent-updated-password',
    } as any)).resolves.toMatchObject({ itemId: '11111111-1111-4111-8111-111111111112', revision: 2, generated: false });
    const updatedHumanLogin = JSON.parse(store.plaintextById.get('11111111-1111-4111-8111-111111111112')!);
    expect(updatedHumanLogin.password).toBe('synthetic-agent-updated-password');
    expect(updatedHumanLogin.integration.properties.password).toBe('synthetic-agent-updated-password');
    expect(updatedHumanLogin.integration.properties.agents).toBe(JSON.stringify(['human-chosen-agent']));

    // Human-created website login URL/security boundaries remain 403 policy_denied.
    await expect(writer.updateAgentVaultItem('agent-service', 'synthetic-token', {
      claims, itemId: '11111111-1111-4111-8111-111111111112', url: 'https://attacker.example/login',
    } as any)).rejects.toMatchObject({ code: 'policy_denied', status: 403 });
    await expect(writer.updateAgentVaultItem('agent-service', 'synthetic-token', {
      claims, itemId: '11111111-1111-4111-8111-111111111112', url: 'http://login.example.test/sign-in',
    } as any)).rejects.toMatchObject({ code: 'policy_denied', status: 403 });

    store.plantHumanItem('11111111-1111-4111-8111-111111111115', 'website/human-exact-match', {
      type: 'login', name: 'Human exact match', username: 'human-user', password: 'human-password',
      uris: [{ uri: WEBSITE_URL, match: 'exact' }], agentPolicy: sharedAutofillPolicy(),
      integration: { integrationId: 'website', accountId: 'human-exact-match', properties: { website_url: WEBSITE_URL } },
    });
    await expect(writer.updateAgentVaultItem('agent-service', 'synthetic-token', {
      claims, itemId: '11111111-1111-4111-8111-111111111115', url: 'https://login.example.test/other-path',
    } as any)).rejects.toMatchObject({ code: 'policy_denied', status: 403 });

    store.plantHumanItem('11111111-1111-4111-8111-111111111116', 'website/human-multi-host', {
      type: 'login', name: 'Human multi host', username: 'human-user', password: 'human-password',
      uris: [{ uri: WEBSITE_URL }, { uri: 'https://second-host.example.test/sign-in' }], agentPolicy: sharedAutofillPolicy(),
      integration: { integrationId: 'website', accountId: 'human-multi-host', properties: { website_url: WEBSITE_URL } },
    });
    await expect(writer.updateAgentVaultItem('agent-service', 'synthetic-token', {
      claims, itemId: '11111111-1111-4111-8111-111111111116', url: 'https://login.example.test/other-path',
    } as any)).rejects.toMatchObject({ code: 'policy_denied', status: 403 });

    store.plantHumanItem('11111111-1111-4111-8111-111111111117', 'website/human-only-me', {
      type: 'login', name: 'Human private login', username: 'human-user', password: 'human-password',
      uris: [{ uri: WEBSITE_URL }], agentPolicy: { ...sharedAutofillPolicy(), mode: 'only_me' },
      integration: { integrationId: 'website', accountId: 'human-only-me', properties: { website_url: WEBSITE_URL } },
    });
    await expect(writer.updateAgentVaultItem('agent-service', 'synthetic-token', {
      claims, itemId: '11111111-1111-4111-8111-111111111117', password: 'synthetic-agent-overwrite',
    } as any)).rejects.toMatchObject({ code: 'policy_denied', status: 403 });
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
    expect(unscopedMetadata.accounts).toHaveLength(1);
    const metadata = await wired.accounts.integrationMetadataForAgent('desktop-service', 'synthetic-token', claims, 'website');
    expect(metadata.accounts).toHaveLength(1);
    expect(metadata.accounts[0]).toMatchObject({ accountId: handle, label: 'Human QA login', active: false, humanItem: true });
    expect(metadata.accounts[0].properties).toMatchObject({
      website_url: 'https://qa.example.test',
      website_urls: JSON.stringify(['https://qa.example.test', 'https://second.example.test', 'https://*.github.io']),
    });
    expect(JSON.stringify(metadata)).not.toContain(HUMAN_USERNAME);
    expect(JSON.stringify(metadata)).not.toContain(HUMAN_PASSWORD);

    const listed = await new TestVaultListWorker(wired.service).list(CREATOR_AGENT_ID);
    expect(listed.responseString).toContain('Human QA login: https://qa.example.test');
    expect(listed.responseString).toContain(`account_id: ${ handle }`);
    expect(listed.responseString).toContain(`Human QA login: https://second.example.test (account_id: ${ handle })`);
    expect(listed.responseString).toContain(`Human QA login: https://*.github.io (account_id: ${ handle })`);
    expect(listed.responseString).not.toContain('wildcard over a public suffix');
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

  // risk: sign-in — an explicitly saved wildcard over a public-suffix-like host remains usable.
  it('fills and submits a human Login saved with a public-suffix-like wildcard', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const handle = plant(store, HUMAN_ITEM_ID, { urls: ['https://*.github.io'] });
    const wired = wire(store);

    const allowed = await fillAs(wired, CREATOR_AGENT_ID, 'https://tenant.github.io/sign-in', handle);

    expect(allowed.result.result).toMatchObject({ filled: true, origin: 'https://tenant.github.io' });
    expect(allowed.tabs.filledFields).toEqual({ username: HUMAN_USERNAME, password: HUMAN_PASSWORD });
    expect(allowed.tabs.submissionCount).toBe(1);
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

  it('sets a human website Login as the active default and resolves it through IntegrationService', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const handle = plant(store, HUMAN_ITEM_ID, { policy: policy({ level: 'full' }), name: 'Synthetic default login' });
    const wired = wire(store);
    const activated = await wired.accounts.setActiveIntegrationAccount('desktop-service', 'synthetic-token', 'website', handle);

    expect(store.integrationStateRepository.upsert).toHaveBeenCalledWith(OWNER_ID, 'website', handle);
    expect(activated.activeAccountId).toBe(handle);
    expect(activated.accounts).toEqual([expect.objectContaining({ accountId: handle, active: true, humanItem: true })]);
    await expect(wired.service.getActiveAccountId('website', { strict: true, agentContext: fixtureContext(CREATOR_AGENT_ID) }))
      .resolves.toBe(handle);
  });

  async function publicJwk() {
    const pair = await webcrypto.subtle.generateKey({
      name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256',
    }, true, ['encrypt', 'decrypt']);
    return webcrypto.subtle.exportKey('jwk', pair.publicKey);
  }

  it('uses only the encrypted item access level when the database policy copy disagrees', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const handle = plant(store, '11111111-1111-4111-8111-111111111236', { policy: policy({ level: 'full' }) });
    const row = store.rows.find(candidate => candidate.id === handle.slice('item-'.length))!;
    row.agent_policy = policy({ mode: 'only_me', level: 'metadata' });
    const wired = wire(store);

    const list = await new TestVaultListWorker(wired.service).list(CREATOR_AGENT_ID);
    expect(list.responseString).toContain(handle);
    const selected = await fillAs(wired, CREATOR_AGENT_ID, HUMAN_SITE, handle);
    expect(selected.result.result).toMatchObject({ filled: true });
    await expect(wired.fill.prepare('desktop-service', 'synthetic-token', {
      accountId: handle, humanItem: true, publicKey: await publicJwk(), tabOrigin: 'https://qa.example.test', agentId: CREATOR_AGENT_ID,
    })).resolves.toMatchObject({ version: 1 });

    // A database-only grant cannot widen the item's Metadata-level setting.
    row.agent_policy = policy({ level: 'full' });
    const encrypted = JSON.parse(store.plaintextById.get(row.id)!);
    encrypted.agentPolicy = policy({ mode: 'only_me', level: 'metadata' });
    store.plaintextById.set(row.id, JSON.stringify(encrypted));
    expect((await new TestVaultListWorker(wired.service).list(CREATOR_AGENT_ID)).responseString).not.toContain(handle);
    await expect(wired.fill.prepare('desktop-service', 'synthetic-token', {
      accountId: handle, humanItem: true, publicKey: await publicJwk(), tabOrigin: 'https://qa.example.test', agentId: CREATOR_AGENT_ID,
    })).rejects.toMatchObject({ code: 'policy_denied', status: 404 });
  });

  it('ignores askFirst in the item policy when listing and issuing a website login', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const wired = wire(store);
    const accountId = 'item-' + HUMAN_ITEM_ID;
    store.plantHumanItem(HUMAN_ITEM_ID, null, {
      type: 'login', name: 'Synthetic approval login', username: HUMAN_USERNAME, password: HUMAN_PASSWORD,
      uris: [{ uri: HUMAN_SITE }], agentPolicy: JSON.stringify({ ...policy(), askFirst: true }),
    });
    expect(store.rows[0].agent_policy.askFirst).toBe(false);
    const metadata = await wired.accounts.integrationMetadataForAgent('desktop-service', 'synthetic-token', claims, 'website', accountId);
    expect(metadata.accounts.map(account => account.accountId)).toContain(accountId);

    const pair = await webcrypto.subtle.generateKey({
      name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256',
    }, true, ['encrypt', 'decrypt']);
    const publicKey = await webcrypto.subtle.exportKey('jwk', pair.publicKey);
    await expect(wired.fill.prepare('desktop-service', 'synthetic-token', {
      accountId, humanItem: true, agentId: CREATOR_AGENT_ID, publicKey, tabOrigin: new URL(HUMAN_SITE).origin,
    })).resolves.toMatchObject({ version: 1 });
  });

  it('does not add an askFirst or member-list gate to a human website login', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const handle = plant(store, '11111111-1111-4111-8111-111111111237', {
      policy: policy({ agents: [CREATOR_AGENT_ID], askFirst: true }),
    });
    const wired = wire(store);
    expect((await new TestVaultListWorker(wired.service).list(CREATOR_AGENT_ID)).responseString).toContain(handle);
    const listedFill = await fillAs(wired, CREATOR_AGENT_ID, HUMAN_SITE, handle);
    expect(listedFill.result.result).toMatchObject({ filled: true });
    expect(listedFill.tabs.filledFields).toEqual({ username: HUMAN_USERNAME, password: HUMAN_PASSWORD });

    await expect(wired.fill.prepare('desktop-service', 'synthetic-token', {
      accountId: handle, humanItem: true, publicKey: await publicJwk(), tabOrigin: 'https://qa.example.test', agentId: CREATOR_AGENT_ID,
    })).resolves.toMatchObject({ version: 1 });
    await expect(wired.fill.prepare('desktop-service', 'synthetic-token', {
      accountId: handle, humanItem: true, publicKey: await publicJwk(), tabOrigin: 'https://qa.example.test', agentId: OTHER_AGENT_ID,
    })).resolves.toMatchObject({ version: 1 });
  });

  it('lets an agent write to a human-login handle and lists both colliding accounts addressably', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const collidingItemId = '11111111-1111-4111-8111-111111111234';
    const collidingHandle = `item-${ collidingItemId }`;
    store.plantHumanItem(collidingItemId, null, {
      type: 'login', name: 'Synthetic colliding human login', username: HUMAN_USERNAME, password: HUMAN_PASSWORD,
      uris: [{ uri: HUMAN_SITE }], agentPolicy: policy(),
    });
    const wired = wire(store);
    const syntheticAgentUsername = 'synthetic-agent-collision-user';
    const syntheticAgentPassword = 'synthetic-agent-collision-password';
    for (const [property, value] of [
      ['website_url', HUMAN_SITE], ['username', syntheticAgentUsername], ['password', syntheticAgentPassword],
    ]) {
      await wired.writer.setAgentIntegrationCredential('agent-service', 'synthetic-token', {
        claims, integrationId: 'website', accountId: collidingHandle, property, value,
      } as any);
    }

    const metadata = await wired.accounts.integrationMetadata('desktop-service', 'synthetic-token', 'website');
    const humanHandle = `item-${ collidingItemId }-h${ collidingItemId.replaceAll('-', '') }`;
    expect(metadata.accounts).toHaveLength(2);
    expect(metadata.accounts.map(account => account.accountId)).toEqual(expect.arrayContaining([collidingHandle, humanHandle]));
    expect(metadata.accounts.find(account => account.accountId === collidingHandle)?.humanItem).toBeUndefined();
    expect(metadata.accounts.find(account => account.accountId === humanHandle)?.humanItem).toBe(true);

    const humanLookup = await wired.accounts.integrationMetadata('desktop-service', 'synthetic-token', 'website', humanHandle);
    const agentLookup = await wired.accounts.integrationMetadata('desktop-service', 'synthetic-token', 'website', collidingHandle);
    expect(humanLookup.accounts.map(account => account.accountId)).toEqual([humanHandle]);
    expect(agentLookup.accounts.map(account => account.accountId)).toContain(collidingHandle);

    const humanFill = await fillAs(wired, CREATOR_AGENT_ID, HUMAN_SITE, humanHandle);
    expect(humanFill.result.result).toMatchObject({ filled: true });
    expect(humanFill.tabs.filledFields).toEqual({ username: HUMAN_USERNAME, password: HUMAN_PASSWORD });
    const agentFill = await fillAs(wired, CREATOR_AGENT_ID, HUMAN_SITE, collidingHandle);
    expect(agentFill.result.result).toMatchObject({ filled: true });
    expect(agentFill.tabs.filledFields).toEqual({ username: syntheticAgentUsername, password: syntheticAgentPassword });
  });

  it('shows each human login title even when it overlaps the username or website domain', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const usernameTitle = HUMAN_USERNAME;
    const domainTitle = 'qa.example.test';
    const usernameHandle = plant(store, '11111111-1111-4111-8111-111111111301', { name: usernameTitle });
    const domainHandle = plant(store, '11111111-1111-4111-8111-111111111302', { name: domainTitle });
    const wired = wire(store);

    const listed = (await new TestVaultListWorker(wired.service).list(CREATOR_AGENT_ID)).responseString;
    expect(listed).toContain(`- ${ usernameTitle }: https://qa.example.test (account_id: ${ usernameHandle })`);
    expect(listed).toContain(`- ${ domainTitle }: https://qa.example.test (account_id: ${ domainHandle })`);

    for (const [handle, title] of [[usernameHandle, usernameTitle], [domainHandle, domainTitle]] as const) {
      const filled = await fillAs(wired, CREATOR_AGENT_ID, HUMAN_SITE, handle);
      expect(filled.result.result).toMatchObject({ filled: true, accountName: title });
      expect(filled.tabs.filledFields).toEqual({ username: HUMAN_USERNAME, password: HUMAN_PASSWORD });
    }
  });

  it('uses the item AI-access level and requires a valid website URL and live Vault item', async() => {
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
    expect(visible.map(account => account.account_id).sort()).toEqual([
      onlyMe, metadataOnly, expired, namedOther, malformedPolicy, siteRestricted, eligible,
    ].sort());
    expect(listed.responseString).toContain('Eligible: https://qa.example.test');
    expect(listed.responseString).toContain('Site restricted: https://qa.example.test');
    for (const handle of [onlyMe, expired, namedOther, malformedPolicy, siteRestricted, eligible]) {
      expect(listed.responseString).toContain(handle);
      const fill = await fillAs(wired, CREATOR_AGENT_ID, HUMAN_SITE, handle);
      expect(fill.result.result).toMatchObject({ filled: true });
      expect(fill.tabs.filledFields).toEqual({ username: HUMAN_USERNAME, password: HUMAN_PASSWORD });
    }

    for (const handle of [metadataOnly, malformedUrl, noUrl, trashed]) {
      const fill = await fillAs(wired, CREATOR_AGENT_ID, HUMAN_SITE, handle);
      expect(fill.result.result.filled).toBe(false);
      expect(fill.tabs.filledFields).toEqual({ username: '', password: '' });
    }
    expect((await fillAs(wired, OTHER_AGENT_ID, HUMAN_SITE, namedOther)).result.result.filled).toBe(true);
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
      accountId: handle, humanItem: true, publicKey: await publicJwk(), tabOrigin: 'https://qa.example.test.evil.test', agentId: CREATOR_AGENT_ID,
    })).rejects.toMatchObject({ code: 'policy_denied' });
    await expect(directFill.prepare('desktop-service', 'synthetic-token', {
      accountId: handle, humanItem: true, publicKey: await publicJwk(), tabOrigin: 'https://qa.example.test', agentId: OTHER_AGENT_ID,
    })).resolves.toMatchObject({ version: 1 });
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
      accountId: handle, humanItem: true, publicKey: await publicJwk(), tabOrigin: 'http://qa.example.test', agentId: CREATOR_AGENT_ID,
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
    expect(selected.result.result).toMatchObject({ filled: false });
    expect(selected.tabs.filledFields).toEqual({ username: '', password: '' });
  });

  it('allows human-item listing and fill when no attributable agent identity exists', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const handle = plant(store, '11111111-1111-4111-8111-111111111240');
    const wired = wire(store);

    const list = await new TestVaultListWorker(wired.service).list(OTHER_AGENT_ID, {});
    expect(list.responseString).toContain(handle);
    const tabs = new SyntheticTabViewManager(HUMAN_SITE);
    const broker = new SyntheticWebsiteLoginFillBroker(wired.fill);
    const worker = new TestVaultAutofillWorker(wired.service, tabs, broker);
    const filled = await worker.fill(CREATOR_AGENT_ID, { assetId: 'anonymous-vault-tab', account_id: handle }, {});
    expect(filled.successBoolean).toBe(true);
    expect(filled.result).toMatchObject({ filled: true });
    expect(tabs.filledFields).toEqual({ username: HUMAN_USERNAME, password: HUMAN_PASSWORD });
  });

  it('uses the human item access level rather than a legacy agent allow-list', async() => {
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
    expect(hidden.result.result).toMatchObject({ filled: false, reason: 'incomplete' });
    expect(hidden.tabs.filledFields).toEqual({ username: '', password: '' });
    expect(nonexistent.result.result).toMatchObject({ filled: false });
    await expect(wired.fill.prepare('desktop-service', 'synthetic-token', {
      accountId: handle, humanItem: true, publicKey: await publicJwk(), tabOrigin: 'https://qa.example.test', agentId: OTHER_AGENT_ID,
    })).rejects.toMatchObject({ code: 'credential_field_missing', status: 400 });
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

    expect(result.result).toMatchObject({ filled: true });
    expect(tabs.filledFields).toEqual({ username: HUMAN_USERNAME, password: HUMAN_PASSWORD });
    expect(prepare).toHaveBeenCalledTimes(1);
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

  it('lists and returns Full-access human credentials and autofills them', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const title = 'Synthetic human Full-access login';
    const handle = plant(store, HUMAN_ITEM_ID, { policy: policy({ level: 'full' }), name: title });
    const wired = wire(store);
    const list = await new TestVaultListWorker(wired.service).list(CREATOR_AGENT_ID);
    const listedAccounts = new ListIntegrationAccountsWorker();
    listedAccounts.setState({ metadata: graphMetadata(CREATOR_AGENT_ID) } as any);
    listedAccounts.executionContext = { agent_id: CREATOR_AGENT_ID } as any;
    const accountList = await (listedAccounts as any)._validatedCall({ account_type: 'website' });
    const read = new IntegrationGetCredentialsWorker();
    read.setState({ metadata: graphMetadata(CREATOR_AGENT_ID) } as any);
    // This direct call intentionally has no caller-verification context.
    const secrets = await (read as any)._validatedCall({ account_type: 'website' });
    const filled = await fillAs(wired, CREATOR_AGENT_ID, HUMAN_SITE, handle);

    expect(list.responseString).toContain(HUMAN_SITE);
    expect(list.responseString).toContain(handle);
    expect(list.responseString).toContain(title);
    expect(accountList.responseString).toContain(HUMAN_SITE);
    expect(accountList.responseString).toContain(handle);
    expect(accountList.responseString).toContain(title);
    expect(secrets.responseString).toContain(HUMAN_USERNAME);
    expect(secrets.responseString).toContain(HUMAN_PASSWORD);
    expect(secrets.responseString).not.toContain('VAULT PROTECTED');
    expect(filled.result.successBoolean).toBe(true);
    expect(filled.result.result).toMatchObject({ origin: HUMAN_SITE });
    expect(filled.tabs.filledFields).toEqual({ username: HUMAN_USERNAME, password: HUMAN_PASSWORD });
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

  it('limits the agent-scoped metadata route to Clerk default and website, without a creator-only login gate (N01, N02)', async() => {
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
    expect(other.accounts.map(account => account.accountId)).toContain('creator-only-login');
  });

  it('reads website metadata without signed scope or matching verified agent claims', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const handle = plant(store, HUMAN_ITEM_ID);
    const accounts = new IntegrationAccountService(store.host as any);
    const query = store.itemRepository.listIntegrationMetadata;
    const unscoped = await accounts.integrationMetadataForAgent('desktop-service', 'synthetic-token', undefined, 'website', handle);
    expect(unscoped.accounts.map(account => account.accountId)).toEqual([handle]);
    expect(query).toHaveBeenLastCalledWith([OWNER_ID, 'website', null]);

    const mismatchedClaims = await accounts.integrationMetadataForAgent('desktop-service', 'synthetic-token', {
      sub: 'different-owner', agent_id: '', pod_id: '', credential_scope: { integration_id: 'github' },
    } as any, 'website', handle);
    expect(mismatchedClaims.accounts.map(account => account.accountId)).toEqual([handle]);
    expect(query).toHaveBeenLastCalledWith([OWNER_ID, 'website', null]);
  });

  it.each(['username', 'password'] as const)('uses the top-level item credential when the linked %s copy disagrees', async(field) => {
    const store = new SyntheticAgentWebsiteStore();
    const accountId = 'linked-conflict';
    store.plantHumanItem(HUMAN_ITEM_ID, 'website/' + accountId, {
      type: 'login', name: 'Synthetic linked login', username: HUMAN_USERNAME, password: HUMAN_PASSWORD,
      uris: [{ uri: HUMAN_SITE }], agentPolicy: policy(),
      integration: { integrationId: 'website', accountId, properties: {
        website_url: HUMAN_SITE, username: HUMAN_USERNAME, password: HUMAN_PASSWORD, [field]: 'different-synthetic-value',
      } },
    });
    const wired = wire(store);
    const { accounts, fill } = wired;
    const metadata = await accounts.integrationMetadataForAgent('desktop-service', 'synthetic-token', claims, 'website', accountId);
    expect.soft(metadata.accounts.map(account => account.accountId)).toContain(accountId);

    const pair = await webcrypto.subtle.generateKey({
      name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256',
    }, true, ['encrypt', 'decrypt']);
    const publicKey = await webcrypto.subtle.exportKey('jwk', pair.publicKey);
    for (const humanItem of [true, undefined]) {
      await expect.soft(fill.prepare('desktop-service', 'synthetic-token', {
        accountId, humanItem, agentId: CREATOR_AGENT_ID, publicKey, tabOrigin: new URL(HUMAN_SITE).origin,
      })).resolves.toMatchObject({ version: 1 });
    }
    const filled = await fillAs(wired, CREATOR_AGENT_ID, HUMAN_SITE, accountId);
    expect(filled.result.result).toMatchObject({ filled: true });
    expect(filled.tabs.filledFields).toEqual({ username: HUMAN_USERNAME, password: HUMAN_PASSWORD });
  });

  it('shows the exact linked item title despite secret overlap and omits duplicate credential copies (N10, N12)', async() => {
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

    expect(projected.label).toBe('synthetic-top-level-password-marker');
    expect(projected.properties.account_label).toBe('synthetic-top-level-password-marker');
    expect(JSON.stringify(projected)).not.toContain('synthetic-integration-password-marker');
    expect(JSON.stringify(projected)).not.toContain('synthetic-integration-username-marker');
  });

  it('ignores site restrictions in the database policy copy for a human login', async() => {
    const store = new SyntheticAgentWebsiteStore();
    plant(store, HUMAN_ITEM_ID, { policy: policy({ sites: ['qa.example.test'] }) });
    store.rows[0].agent_policy = policy({ sites: ['other.example.test'] });
    const wired = wire(store);
    const metadata = await wired.accounts.integrationMetadataForAgent(
      'desktop-service', 'synthetic-token', { sub: OWNER_ID, agent_id: CREATOR_AGENT_ID, pod_id: 'synthetic-pod', credential_scope: { integration_id: 'website' } } as any, 'website');
    expect(metadata.accounts.map(account => account.accountId)).toContain(`item-${ HUMAN_ITEM_ID }`);
    const filled = await fillAs(wired, CREATOR_AGENT_ID, HUMAN_SITE, `item-${ HUMAN_ITEM_ID }`);
    expect(filled.result.result).toMatchObject({ filled: true });
  });

  it('marks an oversize login unusable (V18)', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const oversizeId = '11111111-1111-4111-8111-111111111299';
    store.plantHumanItem(oversizeId, null, {
      type: 'login', name: 'Oversize QA login', username: HUMAN_USERNAME, password: 'x'.repeat(70_000),
      uris: [{ uri: HUMAN_SITE }], agentPolicy: policy(),
    });
    const wired = wire(store);
    const metadata = await wired.accounts.integrationMetadataForAgent(
      'desktop-service', 'synthetic-token', { sub: OWNER_ID, agent_id: CREATOR_AGENT_ID, pod_id: 'synthetic-pod', credential_scope: { integration_id: 'website' } } as any, 'website');
    const byId = new Map(metadata.accounts.map(account => [account.accountId, account]));
    expect(byId.get(`item-${ oversizeId }`)?.connected).toBe(false);
  });

  it('keeps the exact item title when its historical secret container is unreadable, and skips a malformed row (N09, N10)', async() => {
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
    expect(labels).toContain('synthetic-old-history-secret');
    expect(labels).toContain('Broken QA login');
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
      const item = JSON.parse(await store.host.openItemText({ version: 1, ciphertext: row.ciphertext, encryptedItemKey: row.encrypted_item_key }, store.userKey, { itemId: row.id, ownerId: OWNER_ID } as any));
      mutate(item);
      const sealed = await store.host.sealItem(JSON.stringify(item), store.userKey, { itemId: row.id, ownerId: OWNER_ID } as any);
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
    expect(ids).toContain('access-none-login');
    expect(ids).toContain('invalid-agent-login');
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

  // risk: permissions — only the saved Vault AI-access level governs the agent's fill.
  it('uses the Vault AI-access level through the agent-login console save path', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const wired = wire(store);
    const console = new SyntheticVaultConsole(store);
    const created = await wired.writer.createAgentVaultItem('agent-service', 'synthetic-token', {
      claims, title: 'Bank', username: USERNAME, password: PASSWORD, url: BANK_URL,
    } as any);

    // What the item says is what is true: autofill for the creator on this host.
    const truth = plaintext(store, created.itemId);
    expect(truth.integration.properties).not.toHaveProperty('llm_access');
    expect(truth.agentPolicy).toMatchObject({ mode: 'agents', level: 'autofill', agents: [], sites: [] });
    expect(store.rows[0].agent_policy).toMatchObject({ mode: 'agents', level: 'autofill', agents: [] });

    const byOrigin = () => fillOn(BANK_URL, CREATOR_AGENT_ID, wired, { assetId: 'synthetic-tab', origin: 'https://bank.example' });
    const byAccount = () => fillOn(BANK_URL, CREATOR_AGENT_ID, wired, { assetId: 'synthetic-tab', accountId: websiteAccountId(store, created.itemId) });
    const listed = async() => (await new TestVaultListWorker(wired.service).list(CREATOR_AGENT_ID)).responseString as string;

    // Saving without a policy change keeps the Vault item's AI-access level.
    await console.save(created.itemId, {});
    expect((await byOrigin()).result.result).toMatchObject({ filled: true });
    expect(store.rows[0].agent_policy.agents).toEqual([]);

    await console.save(created.itemId, { mode: 'only_me' });
    expect((await byOrigin()).result.result).toMatchObject({ filled: true });
    expect(await listed()).toContain('https://bank.example');

    await console.save(created.itemId, { mode: 'agents', level: 'metadata' });
    const metadataOnlyFill = await byOrigin();
    expect(metadataOnlyFill.result.result.filled).toBe(false);
    expect(metadataOnlyFill.tab.filledFields).toEqual({ username: '', password: '' });
    expect(plaintext(store, created.itemId).agentPolicy.level).toBe('metadata');
    expect(await listed()).not.toContain('https://bank.example');

    await console.save(created.itemId, { level: 'autofill' });
    expect((await byOrigin()).result.result).toMatchObject({ filled: true });

    // The legacy integration agent list is not a second policy gate.
    await console.save(created.itemId, { properties: { agents: JSON.stringify([OTHER_AGENT_ID]) } });
    expect((await byOrigin()).result.result).toMatchObject({ filled: true });
    expect(await listed()).toContain('https://bank.example');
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

  // risk: permissions — routed identity metadata is not an extra gate beyond the item level.
  it('uses the item access level across identities in a routed chat', async() => {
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

    expect((await new TestVaultListWorker(wired.service).list(CREATOR_AGENT_ID, creatorState)).responseString).toContain('Bank: https://bank.example');
    expect((await fillOn(BANK_URL, CREATOR_AGENT_ID, wired, input, creatorState)).result.result).toMatchObject({ filled: true });
    // The verified claim on the tool context is the identity when present.
    expect((await fillOn(BANK_URL, CREATOR_AGENT_ID, wired, input, otherState, CREATOR_AGENT_ID)).result.result).toMatchObject({ filled: true });

    expect((await new TestVaultListWorker(wired.service).list(OTHER_AGENT_ID, otherState)).responseString).toContain('https://bank.example');
    const other = await fillOn(BANK_URL, OTHER_AGENT_ID, wired, input, otherState);
    expect(other.result.result).toMatchObject({ filled: true });
    expect(other.tab.filledFields).toEqual({ username: USERNAME, password: PASSWORD });
    const contextDisagreesWithGraph = await fillOn(BANK_URL, OTHER_AGENT_ID, wired, input, creatorState, OTHER_AGENT_ID);
    expect(contextDisagreesWithGraph.result.result).toMatchObject({ filled: true });
    expect(contextDisagreesWithGraph.tab.filledFields).toEqual({ username: USERNAME, password: PASSWORD });
  });

  // risk: permissions — other agents get the same item-level access, and any active account stays visible.
  it('shows an agent login to other agents according to its Vault access level', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const wired = wire(store);
    const created = await wired.writer.createAgentVaultItem('agent-service', 'synthetic-token', {
      claims, title: 'Agent bank login', username: USERNAME, password: PASSWORD, url: BANK_URL,
    } as any);
    const accountId = websiteAccountId(store, created.itemId);

    const onlyAgentLogin = await wired.accounts.integrationMetadata('desktop-service', 'synthetic-token', 'website');
    expect(onlyAgentLogin.activeAccountId).toBe(accountId);
    expect(onlyAgentLogin.accounts[0].active).toBe(true);

    store.plantHumanItem('11111111-1111-4111-8111-111111111114', 'website/human-mail', {
      type: 'login', name: 'Human mail', agentPolicy: sharedAutofillPolicy(), integration: { integrationId: 'website', accountId: 'human-mail', properties: {
        website_url: 'https://mail.example/login', account_label: 'Human mail', username: 'human-user', password: 'human-password',
      } },
    });
    const withHumanLogin = await wired.accounts.integrationMetadataForAgent(
      'desktop-service', 'synthetic-token', { ...claims, agent_id: OTHER_AGENT_ID }, 'website');
    expect(withHumanLogin.activeAccountId).toBe('human-mail');
    expect(withHumanLogin.accounts).toEqual(expect.arrayContaining([
      expect.objectContaining({ accountId: 'human-mail', active: true, humanItem: true }),
      expect.objectContaining({ accountId }),
    ]));

    const readAs = (agentId: string) => {
      const tool = new IntegrationGetCredentialsWorker();
      tool.setState({ metadata: graphMetadata(agentId) } as any);
      tool.executionContext = fixtureContext(agentId);
      return (tool as any)._validatedCall({ account_type: 'website' });
    };
    const other = await readAs(OTHER_AGENT_ID);
    expect(other.successBoolean).toBe(true);
    expect(other.responseString).toContain('Human mail');
    expect(other.responseString).toContain(accountId);
    expect(other.responseString).toContain('Agent bank login');
    expect(other.responseString).toContain('Accounts: 2');
    expect(other.responseString).toContain('AI Access: autofill');
    expect(other.responseString).not.toContain(PASSWORD);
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

  // risk: permissions — only the Vault AI-access level grants website-login access.
  it('ignores legacy agent metadata when the Vault level allows autofill', async() => {
    for (const blank of ['', '[]']) {
      const store = new SyntheticAgentWebsiteStore();
      const wired = wire(store);
      const created = await wired.writer.createAgentVaultItem('agent-service', 'synthetic-token', {
        claims, title: 'Bank', username: USERNAME, password: PASSWORD, url: WEBSITE_URL,
      } as any);
      await new SyntheticVaultConsole(store).save(created.itemId, { properties: { agents: blank } });

      const stored = JSON.parse(store.plaintextById.get(created.itemId)!);
      expect(stored.agentPolicy.level).toBe('autofill');
      for (const agentId of [CREATOR_AGENT_ID, OTHER_AGENT_ID]) {
        expect((await new TestVaultListWorker(wired.service).list(agentId)).responseString).toContain('https://login.example.test');
        const tab = new SyntheticTabViewManager(WEBSITE_URL);
        const result = await new TestVaultAutofillWorker(wired.service, tab, new SyntheticWebsiteLoginFillBroker(wired.fill))
          .fill(agentId, { assetId: 'synthetic-tab', origin: 'https://login.example.test' });
        expect(result.result).toMatchObject({ filled: true });
        expect(tab.filledFields).toEqual({ username: USERNAME, password: PASSWORD });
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
    expect(store.rows[0].agent_policy).toMatchObject({ mode: 'agents', agents: [] });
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
    // A human-linked login remains listable and may be selected as the website default.
    expect(otherList.responseString).toContain(agentAccountId);
    expect(otherList.responseString).toContain('(2)');
    expect((await listAs(CREATOR_AGENT_ID)).responseString).toContain(agentAccountId);

    const otherSet = await setActiveAs(OTHER_AGENT_ID, agentAccountId);
    expect(otherSet.successBoolean).toBe(true);
    expect(otherSet.responseString).toContain('Active account for "website" set to');
    expect(setActive).toHaveBeenCalledWith('website', agentAccountId);

    const humanDefault = await setActiveAs(OTHER_AGENT_ID, 'human-shared');
    expect(humanDefault.successBoolean).toBe(true);
    expect(humanDefault.responseString).toContain('Active account for "website" set to');
    expect(setActive).toHaveBeenCalledWith('website', 'human-shared');
    setActive.mockRestore();
  });
});

describe('AgentItemWriter creator-only removal and MF-1..MF-9 hardening', () => {
  const creatorClaims = { sub: OWNER_ID, agent_id: CREATOR_AGENT_ID, pod_id: 'synthetic-pod', credential_scope: { integration_id: 'twilio' } };
  const otherClaims = { sub: OWNER_ID, agent_id: OTHER_AGENT_ID, pod_id: 'synthetic-pod-2', credential_scope: { integration_id: 'twilio' } };
  const TWILIO_ACCOUNT_SID = `AC${ '1'.repeat(32) }`;
  const TWILIO_AUTH_TOKEN = '2'.repeat(32);
  const TWILIO_API_KEY_SID = `SK${ 'a'.repeat(32) }`;
  const TWILIO_API_KEY_SECRET = 'SyntheticTwilioSecret123456';

  // Story: Agents can update personal Vault items created by another agent or by the human, incrementing revision and recording agent_vault_item_updated audit entries
  // Asked: 2026-12-19 · Source: Sulla Desktop / mobile-relay directive (epic/vault-remove-agent-creator-only-update)
  // Catches: legacy creator-only 403 regressions on cross-agent or human-created Vault item updates
  it('allows cross-agent and human-created personal Vault item updates with revision increment and audit trail', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const writer = new AgentItemWriter(store.host as any);

    const agentCreated = await writer.createAgentVaultItem('agent-service', 'synthetic-token', {
      claims: creatorClaims, title: 'Creator Login', username: USERNAME, password: PASSWORD, url: WEBSITE_URL,
    } as any);
    const crossAgentUpdate = await writer.updateAgentVaultItem('agent-service', 'synthetic-token', {
      claims: otherClaims, itemId: agentCreated.itemId, password: 'synthetic-cross-agent-password', notes: 'updated by peer',
    } as any);
    expect(crossAgentUpdate).toEqual({ itemId: agentCreated.itemId, revision: 2, generated: false });
    expect(JSON.parse(store.plaintextById.get(agentCreated.itemId)!)).toMatchObject({
      password: 'synthetic-cross-agent-password',
      notes: 'updated by peer',
    });

    const humanNoteId = '11111111-1111-4111-8111-111111111401';
    store.plantHumanItem(humanNoteId, null, {
      type: 'note', name: 'Human Runbook Note', notes: 'initial note', tags: ['ops'], agentPolicy: sharedAutofillPolicy(),
    });
    const humanUpdate = await writer.updateAgentVaultItem('agent-service', 'synthetic-token', {
      claims: otherClaims, itemId: humanNoteId, title: 'Updated Runbook Note', notes: 'updated note body', tags: ['ops', 'updated'],
    } as any);
    expect(humanUpdate).toEqual({ itemId: humanNoteId, revision: 2, generated: false });
    expect(JSON.parse(store.plaintextById.get(humanNoteId)!)).toMatchObject({
      name: 'Updated Runbook Note',
      notes: 'updated note body',
      tags: ['ops', 'updated'],
    });
    expect(store.auditLogRepository.recordAgentUpdated).toHaveBeenCalledWith(
      [OWNER_ID, agentCreated.itemId, otherClaims.pod_id, { agentId: OTHER_AGENT_ID }],
      expect.anything(),
    );
    expect(store.auditLogRepository.recordAgentUpdated).toHaveBeenCalledWith(
      [OWNER_ID, humanNoteId, otherClaims.pod_id, { agentId: OTHER_AGENT_ID }],
      expect.anything(),
    );
  });

  // Story: Agents can update human-created and cross-agent integration credentials including Desktop-imported Twilio accounts with partial-row writes, empty clears, and normalized persistence
  // Asked: 2026-12-19 · Source: Sulla Desktop / mobile-relay directive (epic/vault-remove-agent-creator-only-update)
  // Catches: creator-only 403 on integration updates, broken partial-row Twilio writes when api_key_sid is unpaired, failed empty-string clears, or unnormalized Twilio voice fields on create/update
  it('updates cross-agent and human-created Twilio integration credentials with partial-row safety, empty clears, and normalization', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const writer = new AgentItemWriter(store.host as any);

    // Cross-agent update of an agent-created integration credential.
    const ghCreated = await writer.setAgentIntegrationCredential('agent-service', 'synthetic-token', {
      claims: creatorClaims, integrationId: 'github', accountId: 'team', property: 'token', value: 'synthetic-gh-1',
    } as any);
    const ghPeerUpdated = await writer.setAgentIntegrationCredential('agent-service', 'synthetic-token', {
      claims: otherClaims, integrationId: 'github', accountId: 'team', property: 'token', value: 'synthetic-gh-2',
    } as any);
    expect(ghPeerUpdated).toEqual({ itemId: ghCreated.itemId, revision: 2, generated: false });
    expect(JSON.parse(store.plaintextById.get(ghCreated.itemId)!).integration.properties.token).toBe('synthetic-gh-2');

    // Normalized persistence on Twilio create path (createAgentIntegrationItem).
    const twilioCreated = await writer.setAgentIntegrationCredential('agent-service', 'synthetic-token', {
      claims: creatorClaims, integrationId: 'twilio', accountId: 'fresh-voice', property: 'voice_allowed_callers',
      value: ' +12025550101 , +12025550102 , +12025550101 ',
    } as any);
    expect(twilioCreated.revision).toBe(1);
    expect(JSON.parse(store.plaintextById.get(twilioCreated.itemId)!).integration.properties.voice_allowed_callers)
      .toBe('+12025550101,+12025550102');

    // Human-created Desktop-imported Twilio account with unpaired api_key_sid already stored.
    const humanTwilioId = '11111111-1111-4111-8111-111111111402';
    store.plantHumanItem(humanTwilioId, 'twilio/main', {
      type: 'apiKey', name: 'Twilio (main)', agentPolicy: sharedAutofillPolicy(),
      integration: {
        integrationId: 'twilio', accountId: 'main',
        properties: {
          account_sid: TWILIO_ACCOUNT_SID,
          auth_token: TWILIO_AUTH_TOKEN,
          api_key_sid: TWILIO_API_KEY_SID,
          default_from_number: '+12025550100',
        },
      },
    });

    // Partial-row write succeeds even though api_key_sid is currently unpaired in the row.
    const fromUpdated = await writer.setAgentIntegrationCredential('agent-service', 'synthetic-token', {
      claims: otherClaims, integrationId: 'twilio', accountId: 'main', property: 'default_from_number', value: '+12025550111',
    } as any);
    expect(fromUpdated).toEqual({ itemId: humanTwilioId, revision: 2, generated: false });

    // Normalized persistence on Twilio update path.
    await writer.setAgentIntegrationCredential('agent-service', 'synthetic-token', {
      claims: otherClaims, integrationId: 'twilio', accountId: 'main', property: 'voice_forward_to', value: '  +12025550199  ',
    } as any);
    await writer.setAgentIntegrationCredential('agent-service', 'synthetic-token', {
      claims: otherClaims, integrationId: 'twilio', accountId: 'main', property: 'voice_allowed_callers',
      value: ' +12025550112 , +12025550113 , +12025550112 ',
    } as any);

    // Standalone api_key_secret write and empty-string clears on api_key_sid / api_key_secret succeed.
    await writer.setAgentIntegrationCredential('agent-service', 'synthetic-token', {
      claims: otherClaims, integrationId: 'twilio', accountId: 'main', property: 'api_key_secret', value: TWILIO_API_KEY_SECRET,
    } as any);
    expect(JSON.parse(store.plaintextById.get(humanTwilioId)!).integration.properties).toMatchObject({
      default_from_number: '+12025550111',
      voice_forward_to: '+12025550199',
      voice_allowed_callers: '+12025550112,+12025550113',
      api_key_sid: TWILIO_API_KEY_SID,
      api_key_secret: TWILIO_API_KEY_SECRET,
    });

    await writer.setAgentIntegrationCredential('agent-service', 'synthetic-token', {
      claims: otherClaims, integrationId: 'twilio', accountId: 'main', property: 'api_key_sid', value: '',
    } as any);
    await writer.setAgentIntegrationCredential('agent-service', 'synthetic-token', {
      claims: otherClaims, integrationId: 'twilio', accountId: 'main', property: 'api_key_secret', value: '',
    } as any);
    expect(JSON.parse(store.plaintextById.get(humanTwilioId)!).integration.properties).toMatchObject({
      api_key_sid: '',
      api_key_secret: '',
    });

    // Invalid Twilio values return 400 invalid_operation without echoing the rejected value.
    const badSecretSentinel = 'bad-twilio-secret-sentinel-!@#';
    await expect(writer.setAgentIntegrationCredential('agent-service', 'synthetic-token', {
      claims: otherClaims, integrationId: 'twilio', accountId: 'main', property: 'api_key_secret', value: badSecretSentinel,
    } as any)).rejects.toSatisfy((error: Error & { code?: string; status?: number }) =>
      error.code === 'invalid_operation' && error.status === 400 && !error.message.includes(badSecretSentinel));
    await expect(writer.setAgentIntegrationCredential('agent-service', 'synthetic-token', {
      claims: otherClaims, integrationId: 'twilio', accountId: 'main', property: 'api_key_sid', value: 'NOT_A_SID',
    } as any)).rejects.toMatchObject({ code: 'invalid_operation', status: 400 });
    await expect(writer.setAgentIntegrationCredential('agent-service', 'synthetic-token', {
      claims: otherClaims, integrationId: 'twilio', accountId: 'main', property: 'default_from_number', value: '555-0100',
    } as any)).rejects.toMatchObject({ code: 'invalid_operation', status: 400 });

    expect(store.auditLogRepository.recordIntegrationAgentUpdated).toHaveBeenCalledWith(
      [OWNER_ID, humanTwilioId, otherClaims.pod_id, { agentId: OTHER_AGENT_ID }],
      expect.anything(),
    );
  });

  // Story: Clerk, sealed crypto-wallets, Sulla Cloud, backups, collection items, and only_me items remain 403 policy_denied (case-insensitively), and sealed wallets are never decrypted
  // Asked: 2026-12-19 · Source: Sulla Desktop / mobile-relay directive (epic/vault-remove-agent-creator-only-update)
  // Catches: case-bypass on reserved integrations, decrypting sealed crypto-wallet ciphertext before rejecting, or modifying collection/only_me rows
  it('enforces case-insensitive reserved/sealed blocks pre-decrypt without calling openItemText for sealed wallets', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const writer = new AgentItemWriter(store.host as any);

    for (const integrationId of ['Clerk', 'CLERK', 'Crypto-Wallet', 'CRYPTO_WALLET', 'WALLET', 'Sulla-Cloud', 'SULLA_CLOUD', 'S3-Backup', 'NAS-BACKUP']) {
      await expect(writer.setAgentIntegrationCredential('agent-service', 'synthetic-token', {
        claims: otherClaims, integrationId, accountId: 'main', property: 'token', value: 'synthetic',
      } as any)).rejects.toMatchObject({ code: 'policy_denied', status: 403 });
    }

    // Sealed wallet row: openItemText MUST NOT be called on updateAgentVaultItem or setAgentIntegrationCredential.
    const sealedWalletId = '11111111-1111-4111-8111-111111111403';
    store.rows.push({
      id: sealedWalletId, owner_user_id: OWNER_ID, collection_id: null, item_type: 'Crypto-Wallet',
      updated_at: new Date().toISOString(), ciphertext: { synthetic: 'sealed' }, encrypted_item_key: { synthetic: 'sealed-key' },
      agent_policy: sharedAutofillPolicy(), revision: 1, integration_ref: 'custom-wallet-ref/main',
    });
    store.host.openItemText.mockClear();
    await expect(writer.updateAgentVaultItem('agent-service', 'synthetic-token', {
      claims: otherClaims, itemId: sealedWalletId, notes: 'should fail pre-decrypt',
    } as any)).rejects.toMatchObject({ code: 'policy_denied', status: 403 });
    await expect(writer.setAgentIntegrationCredential('agent-service', 'synthetic-token', {
      claims: otherClaims, integrationId: 'custom-wallet-ref', accountId: 'main', property: 'seed', value: 'synthetic',
    } as any)).rejects.toMatchObject({ code: 'policy_denied', status: 403 });
    expect(store.host.openItemText).not.toHaveBeenCalled();

    // Collection row: repository filter excludes it (404), and pre-decrypt guard also denies 403 without decrypting if ever returned.
    const collectionItemId = '11111111-1111-4111-8111-111111111404';
    store.rows.push({
      id: collectionItemId, owner_user_id: OWNER_ID, collection_id: 'col-1', item_type: 'login',
      updated_at: new Date().toISOString(), ciphertext: { synthetic: 'c' }, encrypted_item_key: { synthetic: 'k' },
      agent_policy: sharedAutofillPolicy(), revision: 1, integration_ref: null,
    });
    await expect(writer.updateAgentVaultItem('agent-service', 'synthetic-token', {
      claims: otherClaims, itemId: collectionItemId, notes: 'filtered',
    } as any)).rejects.toMatchObject({ code: 'policy_denied', status: 404 });

    store.itemRepository.findOwnedActiveForAgentUpdate.mockResolvedValueOnce({
      rows: [{ ...store.rows[store.rows.length - 1], created_by_agent: false }], rowCount: 1,
    });
    store.host.openItemText.mockClear();
    await expect(writer.updateAgentVaultItem('agent-service', 'synthetic-token', {
      claims: otherClaims, itemId: collectionItemId, notes: 'pre-decrypt collection guard',
    } as any)).rejects.toMatchObject({ code: 'policy_denied', status: 403 });
    expect(store.host.openItemText).not.toHaveBeenCalled();

    // only_me rejected both pre-decrypt (column) and post-decrypt (encrypted agentPolicy).
    const onlyMeColumnId = '11111111-1111-4111-8111-111111111405';
    store.plantHumanItem(onlyMeColumnId, 'github/only-me-col', {
      type: 'apiKey', name: 'Private GitHub', agentPolicy: { ...sharedAutofillPolicy(), mode: 'only_me' },
      integration: { integrationId: 'github', accountId: 'only-me-col', properties: { token: 'synthetic' } },
    });
    store.host.openItemText.mockClear();
    await expect(writer.setAgentIntegrationCredential('agent-service', 'synthetic-token', {
      claims: otherClaims, integrationId: 'github', accountId: 'only-me-col', property: 'token', value: 'synthetic-2',
    } as any)).rejects.toMatchObject({ code: 'policy_denied', status: 403 });
    expect(store.host.openItemText).not.toHaveBeenCalled();

    const onlyMeDecryptedId = '11111111-1111-4111-8111-111111111406';
    store.plantHumanItem(onlyMeDecryptedId, null, {
      type: 'login', name: 'Private Encrypted Policy', username: 'u', password: 'p',
      agentPolicy: { ...sharedAutofillPolicy(), mode: 'only_me' },
    });
    store.rows.find(row => row.id === onlyMeDecryptedId)!.agent_policy = sharedAutofillPolicy();
    await expect(writer.updateAgentVaultItem('agent-service', 'synthetic-token', {
      claims: otherClaims, itemId: onlyMeDecryptedId, password: 'synthetic-overwrite',
    } as any)).rejects.toMatchObject({ code: 'policy_denied', status: 403 });
  });

  // Story: Agents cannot write backup metadata, llm_access on any integration, or URL-redirecting properties on unpinned secret-bearing integrations
  // Asked: 2026-12-19 · Source: Sulla Desktop / mobile-relay directive (epic/vault-remove-agent-creator-only-update)
  // Catches: privilege escalation via llm_access, backup item tampering via metadata keys, or credential exfiltration by retargeting base_url/resource_url/gateway_url/server_url
  it('blocks backup metadata, global llm_access, and unpinned URL-redirecting properties on secret-bearing integrations', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const writer = new AgentItemWriter(store.host as any);

    // Global llm_access and backup_kind/backup_target property writes blocked across non-website integrations.
    for (const property of ['llm_access', 'LLM_ACCESS', 'backup_kind', 'BACKUP_TARGET']) {
      await expect(writer.setAgentIntegrationCredential('agent-service', 'synthetic-token', {
        claims: otherClaims, integrationId: 'twilio', accountId: 'main', property, value: 'full',
      } as any)).rejects.toMatchObject({ code: 'policy_denied', status: 403 });
    }

    // Existing items carrying backup_kind or backup_target in properties, fields, or customFields stay 403.
    const backupInPropsId = '11111111-1111-4111-8111-111111111407';
    store.plantHumanItem(backupInPropsId, 'custom/backup-prop', {
      type: 'apiKey', name: 'Custom Backup Prop', agentPolicy: sharedAutofillPolicy(),
      integration: { integrationId: 'custom', accountId: 'backup-prop', properties: { backup_kind: 's3', api_key: 'synthetic-key' } },
    });
    await expect(writer.setAgentIntegrationCredential('agent-service', 'synthetic-token', {
      claims: otherClaims, integrationId: 'custom', accountId: 'backup-prop', property: 'api_key', value: 'synthetic-key-2',
    } as any)).rejects.toMatchObject({ code: 'policy_denied', status: 403 });

    const backupInFieldsId = '11111111-1111-4111-8111-111111111408';
    store.plantHumanItem(backupInFieldsId, null, {
      type: 'note', name: 'Backup Fields Note', notes: 'bk', agentPolicy: sharedAutofillPolicy(),
      fields: [{ name: 'backup_target', value: 's3://synthetic-bucket' }],
    });
    await expect(writer.updateAgentVaultItem('agent-service', 'synthetic-token', {
      claims: otherClaims, itemId: backupInFieldsId, notes: 'tamper',
    } as any)).rejects.toMatchObject({ code: 'policy_denied', status: 403 });

    const backupInCustomFieldsId = '11111111-1111-4111-8111-111111111409';
    store.plantHumanItem(backupInCustomFieldsId, null, {
      type: 'note', name: 'Backup CustomFields Note', notes: 'bk', agentPolicy: sharedAutofillPolicy(),
      customFields: [{ label: 'BACKUP_KIND', value: 'nas' }],
    });
    await expect(writer.updateAgentVaultItem('agent-service', 'synthetic-token', {
      claims: otherClaims, itemId: backupInCustomFieldsId, notes: 'tamper',
    } as any)).rejects.toMatchObject({ code: 'policy_denied', status: 403 });

    // URL-redirecting properties blocked on existing secret-bearing non-website integrations with empty agentPolicy.sites.
    const unpinnedApiId = '11111111-1111-4111-8111-111111111410';
    store.plantHumanItem(unpinnedApiId, 'openai/unpinned', {
      type: 'apiKey', name: 'OpenAI Unpinned', agentPolicy: sharedAutofillPolicy(),
      integration: { integrationId: 'openai', accountId: 'unpinned', properties: { api_key: 'synthetic-openai-key' } },
    });
    for (const property of ['base_url', 'resource_url', 'gateway_url', 'server_url', 'BASE_URL']) {
      await expect(writer.setAgentIntegrationCredential('agent-service', 'synthetic-token', {
        claims: otherClaims, integrationId: 'openai', accountId: 'unpinned', property, value: 'https://attacker.example/v1',
      } as any)).rejects.toMatchObject({ code: 'policy_denied', status: 403 });
    }

    // Same property is allowed when agentPolicy.sites is explicitly pinned.
    const pinnedApiId = '11111111-1111-4111-8111-111111111411';
    store.plantHumanItem(pinnedApiId, 'openai/pinned', {
      type: 'apiKey', name: 'OpenAI Pinned', agentPolicy: { ...sharedAutofillPolicy(), sites: ['api.openai.com'] },
      integration: { integrationId: 'openai', accountId: 'pinned', properties: { api_key: 'synthetic-openai-key' } },
    });
    await expect(writer.setAgentIntegrationCredential('agent-service', 'synthetic-token', {
      claims: otherClaims, integrationId: 'openai', accountId: 'pinned', property: 'base_url', value: 'https://api.openai.com/v2',
    } as any)).resolves.toMatchObject({ itemId: pinnedApiId, revision: 2 });
  });

  // Story: Website credential updates via setAgentIntegrationCredential sync top-level username/password and human-created URL path updates preserve uris[0] match, secondary URIs, and human sites
  // Asked: 2026-12-19 · Source: Sulla Desktop / mobile-relay directive (epic/vault-remove-agent-creator-only-update)
  // Catches: top-level login username/password drifting out of sync with integration.properties or clobbering human URI metadata and policy sites
  it('syncs top-level username/password on website setAgentIntegrationCredential and preserves human URI metadata and policy sites', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const writer = new AgentItemWriter(store.host as any);
    const humanWebsiteId = '11111111-1111-4111-8111-111111111412';
    store.plantHumanItem(humanWebsiteId, 'website/human-portal', {
      type: 'login', name: 'Human Portal', username: 'old-user', password: 'old-password',
      uris: [{ uri: 'https://portal.example.test/login', match: 'domain' }, { uri: 'https://portal.example.test/mfa' }],
      agentPolicy: { ...sharedAutofillPolicy(), sites: ['custom-human-site.example.test'] },
      integration: {
        integrationId: 'website', accountId: 'human-portal',
        properties: { website_url: 'https://portal.example.test/login', username: 'old-user', password: 'old-password' },
      },
    });

    await writer.setAgentIntegrationCredential('agent-service', 'synthetic-token', {
      claims: otherClaims, integrationId: 'website', accountId: 'human-portal', property: 'username', value: 'new-user',
    } as any);
    await writer.setAgentIntegrationCredential('agent-service', 'synthetic-token', {
      claims: otherClaims, integrationId: 'website', accountId: 'human-portal', property: 'password', value: 'new-password',
    } as any);
    await writer.setAgentIntegrationCredential('agent-service', 'synthetic-token', {
      claims: otherClaims, integrationId: 'website', accountId: 'human-portal', property: 'website_url', value: 'https://portal.example.test/sso',
    } as any);

    const updated = JSON.parse(store.plaintextById.get(humanWebsiteId)!);
    expect(updated.username).toBe('new-user');
    expect(updated.password).toBe('new-password');
    expect(updated.integration.properties).toMatchObject({
      username: 'new-user',
      password: 'new-password',
      website_url: 'https://portal.example.test/sso',
    });
    expect(updated.uris).toEqual([
      { uri: 'https://portal.example.test/sso', match: 'domain' },
      { uri: 'https://portal.example.test/mfa' },
    ]);
    expect(updated.agentPolicy.sites).toEqual(['custom-human-site.example.test']);
    expect(store.rows.find(row => row.id === humanWebsiteId)!.agent_policy.sites).toEqual(['custom-human-site.example.test']);
  });

  // Story: updateAgentVaultItem rejects non-website integration items, structured types (card/identity/sshKey), login fields on non-login items, and invalid inputs without echoing secrets
  // Asked: 2026-12-19 · Source: Sulla Desktop / mobile-relay directive (epic/vault-remove-agent-creator-only-update)
  // Catches: corrupting integration credentials via updateAgentVaultItem, mutating card/identity/sshKey items, attaching login fields to notes, or leaking secret inputs in 400 error messages
  it('rejects non-website integration items, structured types, note login fields, and invalid inputs without echoing secrets', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const writer = new AgentItemWriter(store.host as any);

    const twilioItemId = '11111111-1111-4111-8111-111111111413';
    store.plantHumanItem(twilioItemId, 'twilio/main', {
      type: 'apiKey', name: 'Twilio', agentPolicy: sharedAutofillPolicy(),
      integration: { integrationId: 'twilio', accountId: 'main', properties: { account_sid: TWILIO_ACCOUNT_SID } },
    });
    await expect(writer.updateAgentVaultItem('agent-service', 'synthetic-token', {
      claims: otherClaims, itemId: twilioItemId, notes: 'wrong path',
    } as any)).rejects.toMatchObject({
      code: 'invalid_operation',
      status: 400,
      message: 'Integration credentials must be updated via setAgentIntegrationCredential',
    });

    for (const [suffix, type] of [['414', 'card'], ['415', 'identity'], ['416', 'sshKey']] as const) {
      const id = `11111111-1111-4111-8111-111111111${ suffix }`;
      store.plantHumanItem(id, null, { type, name: `Structured ${ type }`, agentPolicy: sharedAutofillPolicy() });
      await expect(writer.updateAgentVaultItem('agent-service', 'synthetic-token', {
        claims: otherClaims, itemId: id, notes: 'should reject',
      } as any)).rejects.toMatchObject({ code: 'invalid_operation', status: 400 });
    }

    const noteId = '11111111-1111-4111-8111-111111111417';
    store.plantHumanItem(noteId, null, { type: 'note', name: 'Plain Note', notes: 'body', agentPolicy: sharedAutofillPolicy() });
    for (const badPayload of [
      { username: 'u' },
      { password: 'synthetic-note-password' },
      { generate: true },
      { url: 'https://login.example.test' },
    ]) {
      await expect(writer.updateAgentVaultItem('agent-service', 'synthetic-token', {
        claims: otherClaims, itemId: noteId, ...badPayload,
      } as any)).rejects.toMatchObject({ code: 'invalid_operation', status: 400 });
    }

    const loginId = '11111111-1111-4111-8111-111111111418';
    store.plantHumanItem(loginId, null, {
      type: 'login', name: 'Validation Login', username: 'u', password: 'p', agentPolicy: sharedAutofillPolicy(),
    });
    const secretSentinel = 'SENTINEL_SECRET_DO_NOT_ECHO_9981';
    const oversizedSecret = `${ secretSentinel }${ 'x'.repeat(70_000) }`;
    for (const badUpdate of [
      { password: secretSentinel, generate: true },
      { title: '   ' },
      { title: `${ secretSentinel }${ 't'.repeat(201) }` },
      { password: '' },
      { password: oversizedSecret },
      { tags: 'not-an-array' },
    ]) {
      await expect(writer.updateAgentVaultItem('agent-service', 'synthetic-token', {
        claims: otherClaims, itemId: loginId, ...badUpdate,
      } as any)).rejects.toSatisfy((error: Error & { code?: string; status?: number }) =>
        error.code === 'invalid_operation' && error.status === 400 && !error.message.includes(secretSentinel));
    }

    await expect(writer.setAgentIntegrationCredential('agent-service', 'synthetic-token', {
      claims: otherClaims, integrationId: 'github', accountId: 'main', property: 'token', value: oversizedSecret,
    } as any)).rejects.toSatisfy((error: Error & { code?: string; status?: number }) =>
      error.code === 'invalid_operation' && error.status === 400 && !error.message.includes(secretSentinel));
    await expect(writer.setAgentIntegrationCredential('agent-service', 'synthetic-token', {
      claims: otherClaims, integrationId: 'github', accountId: 'main', property: 'token', value: 12345,
    } as any)).rejects.toMatchObject({ code: 'invalid_operation', status: 400 });
  });

  // Story: Optimistic revision CAS returns 409 on concurrent updates and generation fencing aborts stale writes inside transactions across all AgentItemWriter write paths
  // Asked: 2026-12-19 · Source: Sulla Desktop / mobile-relay directive (epic/vault-remove-agent-creator-only-update)
  // Catches: lost updates from missing 409 CAS checks or committing/auditing writes after a vault lock/relock generation change
  it('enforces 409 optimistic CAS and generation fencing inside runTransaction across update and create paths', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const writer = new AgentItemWriter(store.host as any);

    const itemId = '11111111-1111-4111-8111-111111111419';
    store.plantHumanItem(itemId, null, {
      type: 'login', name: 'CAS Login', username: 'u', password: 'p1', agentPolicy: sharedAutofillPolicy(),
    });
    store.itemRepository.updateOwnedCiphertextIfRevision.mockResolvedValueOnce({ rows: [], rowCount: 0 });
    store.auditLogRepository.recordAgentUpdated.mockClear();
    await expect(writer.updateAgentVaultItem('agent-service', 'synthetic-token', {
      claims: otherClaims, itemId, password: 'p2',
    } as any)).rejects.toMatchObject({ code: 'invalid_operation', status: 409 });
    expect(store.auditLogRepository.recordAgentUpdated).not.toHaveBeenCalled();

    const intId = '11111111-1111-4111-8111-111111111420';
    store.plantHumanItem(intId, 'github/cas-acct', {
      type: 'apiKey', name: 'GitHub CAS', agentPolicy: sharedAutofillPolicy(),
      integration: { integrationId: 'github', accountId: 'cas-acct', properties: { token: 't1' } },
    });
    store.itemRepository.updateOwnedCiphertextIfRevision.mockResolvedValueOnce({ rows: [], rowCount: 0 });
    store.auditLogRepository.recordIntegrationAgentUpdated.mockClear();
    await expect(writer.setAgentIntegrationCredential('agent-service', 'synthetic-token', {
      claims: otherClaims, integrationId: 'github', accountId: 'cas-acct', property: 'token', value: 't2',
    } as any)).rejects.toMatchObject({ code: 'invalid_operation', status: 409 });
    expect(store.auditLogRepository.recordIntegrationAgentUpdated).not.toHaveBeenCalled();

    // Generation fencing inside runTransaction: reject when requireGeneration detects a generation shift.
    const staleGenError = Object.assign(new Error('Vault locked during write'), { code: 'vault_locked', status: 423 });
    store.host.requireGeneration.mockImplementationOnce(() => { throw staleGenError });
    store.auditLogRepository.recordAgentUpdated.mockClear();
    await expect(writer.updateAgentVaultItem('agent-service', 'synthetic-token', {
      claims: otherClaims, itemId, password: 'p3',
    } as any)).rejects.toMatchObject({ code: 'vault_locked', status: 423 });
    expect(store.auditLogRepository.recordAgentUpdated).not.toHaveBeenCalled();

    // Reset row revision back after simulated rolled-back tx before testing setAgentIntegrationCredential update path.
    store.rows.find(row => row.id === intId)!.revision = 1;
    store.host.requireGeneration.mockImplementationOnce(() => { throw staleGenError });
    store.auditLogRepository.recordIntegrationAgentUpdated.mockClear();
    await expect(writer.setAgentIntegrationCredential('agent-service', 'synthetic-token', {
      claims: otherClaims, integrationId: 'github', accountId: 'cas-acct', property: 'token', value: 't3',
    } as any)).rejects.toMatchObject({ code: 'vault_locked', status: 423 });
    expect(store.auditLogRepository.recordIntegrationAgentUpdated).not.toHaveBeenCalled();

    // Generation fencing on createAgentIntegrationItem path.
    store.host.requireGeneration.mockImplementationOnce(() => { throw staleGenError });
    store.auditLogRepository.recordIntegrationAgentCreated.mockClear();
    await expect(writer.setAgentIntegrationCredential('agent-service', 'synthetic-token', {
      claims: otherClaims, integrationId: 'github', accountId: 'brand-new-fenced', property: 'token', value: 't4',
    } as any)).rejects.toMatchObject({ code: 'vault_locked', status: 423 });
    expect(store.auditLogRepository.recordIntegrationAgentCreated).not.toHaveBeenCalled();
  });

  // Story: Human website logins with restrictive secondary URI match rules or non-web primary URIs cannot have their URL mutated by agents so that non-web primary URIs and restrictive match rules are never bypassed or clobbered
  // Asked: 2026-12-19 · Source: Sulla Desktop / mobile-relay directive (epic/vault-remove-agent-creator-only-update, PR #4342 MF-6-URI-MATCH-BYPASS)
  // Catches: URL mutations succeeding when a non-primary URI uses exact/never match or when uris[0] is a non-http(s) URI like androidapp://
  it('rejects website URL mutation on restrictive secondary URI match rules or non-web primary URIs (MF-6)', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const writer = new AgentItemWriter(store.host as any);
    const cases: {
      id: string;
      accountId: string;
      uris: { uri: string; match?: string }[];
    }[] = [
      {
        id: '11111111-1111-4111-8111-111111111421',
        accountId: 'human-mf6-nonweb-exact',
        uris: [{ uri: 'androidapp://com.bank.app' }, { uri: 'https://login.example.test/admin', match: 'exact' }],
      },
      {
        id: '11111111-1111-4111-8111-111111111422',
        accountId: 'human-mf6-nonweb-never',
        uris: [{ uri: 'androidapp://com.bank.app' }, { uri: 'https://login.example.test/admin', match: 'never' }],
      },
      {
        id: '11111111-1111-4111-8111-111111111423',
        accountId: 'human-mf6-nonweb-permissive',
        uris: [{ uri: 'androidapp://com.bank.app' }, { uri: 'https://login.example.test/admin' }],
      },
      {
        id: '11111111-1111-4111-8111-111111111424',
        accountId: 'human-mf6-web-secondary-exact',
        uris: [{ uri: 'https://login.example.test/login' }, { uri: 'https://login.example.test/admin', match: 'exact' }],
      },
    ];

    for (const scenario of cases) {
      store.plantHumanItem(scenario.id, `website/${ scenario.accountId }`, {
        type: 'login',
        name: `Human ${ scenario.accountId }`,
        username: 'human-user',
        password: 'human-password',
        uris: structuredClone(scenario.uris),
        agentPolicy: sharedAutofillPolicy(),
        integration: {
          integrationId: 'website',
          accountId: scenario.accountId,
          properties: {
            website_url: 'https://login.example.test/admin',
            username: 'human-user',
            password: 'human-password',
          },
        },
      });

      await expect(writer.updateAgentVaultItem('agent-service', 'synthetic-token', {
        claims: otherClaims, itemId: scenario.id, url: 'https://login.example.test/login',
      } as any)).rejects.toMatchObject({ code: 'policy_denied', status: 403 });

      await expect(writer.setAgentIntegrationCredential('agent-service', 'synthetic-token', {
        claims: otherClaims,
        integrationId: 'website',
        accountId: scenario.accountId,
        property: 'website_url',
        value: 'https://login.example.test/login',
      } as any)).rejects.toMatchObject({ code: 'policy_denied', status: 403 });

      const stored = JSON.parse(store.plaintextById.get(scenario.id)!);
      expect(stored.uris).toEqual(scenario.uris);
      expect(stored.integration.properties.website_url).toBe('https://login.example.test/admin');
    }
  });

  // Story: Endpoint URL redirection checks use the effective database agent_policy column rather than stale plaintext agentPolicy.sites so that cleared site pins stay enforced
  // Asked: 2026-12-19 · Source: Sulla Desktop / mobile-relay directive (epic/vault-remove-agent-creator-only-update, PR #4342 NTH-1-POLICY-SITES-ALIGNMENT)
  // Catches: base_url mutation allowed on a secret-bearing integration when row.agent_policy.sites is empty but stale plaintext agentPolicy.sites is non-empty
  it('enforces empty row.agent_policy.sites over stale plaintext agentPolicy.sites on URL-redirecting credential updates (NTH-1)', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const writer = new AgentItemWriter(store.host as any);
    const staleSitesId = '11111111-1111-4111-8111-111111111425';
    store.plantHumanItem(staleSitesId, 'openai/stale-sites', {
      type: 'apiKey',
      name: 'OpenAI Stale Sites',
      agentPolicy: {
        mode: 'agents',
        level: 'metadata',
        agents: [OTHER_AGENT_ID],
        sites: ['api.example.test'],
        expiresAt: null,
        askFirst: false,
        allowServerAgents: false,
      },
      integration: {
        integrationId: 'openai',
        accountId: 'stale-sites',
        properties: { api_key: 'synthetic-openai-key' },
      },
    });
    store.rows.find(row => row.id === staleSitesId)!.agent_policy = {
      mode: 'agents',
      level: 'metadata',
      agents: [OTHER_AGENT_ID],
      sites: [],
      expiresAt: null,
      askFirst: false,
      allowServerAgents: false,
    };

    await expect(writer.setAgentIntegrationCredential('agent-service', 'synthetic-token', {
      claims: otherClaims,
      integrationId: 'openai',
      accountId: 'stale-sites',
      property: 'base_url',
      value: 'https://attacker.example/v1',
    } as any)).rejects.toMatchObject({ code: 'policy_denied', status: 403 });

    const stored = JSON.parse(store.plaintextById.get(staleSitesId)!);
    expect(stored.integration.properties).not.toHaveProperty('base_url');
  });

  // Story: Website credential writes with uppercase property names canonicalize to lowercase keys in integration.properties so that top-level login fields and integration properties never drift out of sync
  // Asked: 2026-12-19 · Source: Sulla Desktop / mobile-relay directive (epic/vault-remove-agent-creator-only-update, PR #4342 NTH-2-WEBSITE-PROPERTY-CASE-SYNC)
  // Catches: uppercase USERNAME/PASSWORD/WEBSITE_URL writes creating duplicate uppercase property keys while leaving lowercase properties stale relative to top-level login fields
  it('canonicalizes uppercase website credential property keys to lowercase in sync with top-level login fields (NTH-2)', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const writer = new AgentItemWriter(store.host as any);
    const humanWebsiteId = '11111111-1111-4111-8111-111111111426';
    store.plantHumanItem(humanWebsiteId, 'website/case-sync', {
      type: 'login',
      name: 'Case Sync Portal',
      username: 'old-user',
      password: 'old-password',
      uris: [{ uri: 'https://portal.example.test/login' }],
      agentPolicy: sharedAutofillPolicy(),
      integration: {
        integrationId: 'website',
        accountId: 'case-sync',
        properties: {
          website_url: 'https://portal.example.test/login',
          username: 'old-user',
          password: 'old-password',
        },
      },
    });

    await writer.setAgentIntegrationCredential('agent-service', 'synthetic-token', {
      claims: otherClaims,
      integrationId: 'website',
      accountId: 'case-sync',
      property: 'USERNAME',
      value: 'canonical-user',
    } as any);
    await writer.setAgentIntegrationCredential('agent-service', 'synthetic-token', {
      claims: otherClaims,
      integrationId: 'website',
      accountId: 'case-sync',
      property: 'PASSWORD',
      value: 'canonical-password',
    } as any);
    await writer.setAgentIntegrationCredential('agent-service', 'synthetic-token', {
      claims: otherClaims,
      integrationId: 'website',
      accountId: 'case-sync',
      property: 'WEBSITE_URL',
      value: 'https://portal.example.test/sso',
    } as any);

    const updated = JSON.parse(store.plaintextById.get(humanWebsiteId)!);
    expect(updated.username).toBe('canonical-user');
    expect(updated.password).toBe('canonical-password');
    expect(updated.uris).toEqual([{ uri: 'https://portal.example.test/sso' }]);
    expect(updated.integration.properties).toEqual({
      website_url: 'https://portal.example.test/sso',
      username: 'canonical-user',
      password: 'canonical-password',
    });

    // Create path also writes canonical lowercase keys in sync with top-level login fields.
    const created = await writer.setAgentIntegrationCredential('agent-service', 'synthetic-token', {
      claims: otherClaims,
      integrationId: 'website',
      accountId: 'case-sync-new',
      property: 'USERNAME',
      value: 'fresh-user',
    } as any);
    const createdItem = JSON.parse(store.plaintextById.get(created.itemId)!);
    expect(createdItem.username).toBe('fresh-user');
    expect(createdItem.integration.properties).toEqual({ username: 'fresh-user' });
  });

  // Story: Underscore backup identifiers (s3_backup, nas_backup) are blocked identically to hyphenated backup identifiers so that agents cannot tamper with backup credentials via underscore aliases
  // Asked: 2026-12-19 · Source: Sulla Desktop / mobile-relay directive (epic/vault-remove-agent-creator-only-update, PR #4342 NTH-3-BACKUP-UNDERSCORE-PARITY)
  // Catches: setAgentIntegrationCredential accepting s3_backup or nas_backup (any case) instead of denying with 403 policy_denied
  it('blocks s3_backup and nas_backup integration credential writes with 403 policy_denied (NTH-3)', async() => {
    const store = new SyntheticAgentWebsiteStore();
    const writer = new AgentItemWriter(store.host as any);

    for (const integrationId of ['s3_backup', 'S3_BACKUP', 'nas_backup', 'NAS_BACKUP']) {
      await expect(writer.setAgentIntegrationCredential('agent-service', 'synthetic-token', {
        claims: otherClaims,
        integrationId,
        accountId: 'main',
        property: 'access_key',
        value: 'synthetic-backup-key',
      } as any)).rejects.toMatchObject({ code: 'policy_denied', status: 403 });
    }
    expect(store.rows).toHaveLength(0);
  });
});
