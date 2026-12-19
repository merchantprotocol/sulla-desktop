// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { EventEmitter } from 'node:events';

import { describe, expect, it, vi } from 'vitest';

import { BrokerAuditRecorder } from '../../../../../../services/sulla-vault/src/localAuthority/BrokerAuditRecorder.js';
import { BrokerExecutionService } from '../../../../../../services/sulla-vault/src/localAuthority/BrokerExecutionService.js';
import { BrokerRequestPreparer } from '../../../../../../services/sulla-vault/src/localAuthority/BrokerRequestPreparer.js';
import { BufferedBrokerResponseReader } from '../../../../../../services/sulla-vault/src/localAuthority/BufferedBrokerResponseReader.js';
import { IntegrationAccountMetadataReader } from '../../../../../../services/sulla-vault/src/localAuthority/IntegrationAccountMetadataReader.js';
import { IntegrationAccountService } from '../../../../../../services/sulla-vault/src/localAuthority/IntegrationAccountService.js';
import {
  APPROVAL_TTL_MS,
  MAX_STREAM_BYTES,
  PENDING_APPROVAL_TTL_MS,
} from '../../../../../../services/sulla-vault/src/localAuthority/LocalAuthorityLimits.js';
import { LocalVaultError } from '../../../../../../services/sulla-vault/src/localAuthority/LocalVaultError.js';
import { TwilioAccountMetadata } from '../../../../../../services/sulla-vault/src/localAuthority/TwilioAccountMetadata.js';
import { TwilioAuthority } from '../../../../../../services/sulla-vault/src/localAuthority/TwilioAuthority.js';
import { TwilioCredentialFormat } from '../../../../../../services/sulla-vault/src/localAuthority/TwilioCredentialFormat.js';
import { TwilioHostPolicy } from '../../../../../../services/sulla-vault/src/localAuthority/TwilioHostPolicy.js';
import { TrustedIntegrationOrigins } from '../../../../../../services/sulla-vault/src/operationPolicies/TrustedIntegrationOrigins.js';

import type { IncomingMessage } from 'node:http';
import type { BrokerExecuteRequest, BrokerExecuteResponse } from '../../../../../../services/sulla-vault/src/contracts.js';
import type { LocalAuthorityHost } from '../../../../../../services/sulla-vault/src/localAuthority/LocalAuthorityHost.js';
import type { BrokerStreamSink, ItemRow } from '../../../../../../services/sulla-vault/src/localAuthority/LocalAuthorityTypes.js';

const USER_ID = '00000000-0000-4000-8000-000000000001';
const SERVICE_ID = 'synthetic-broker-service';
const SERVICE_TOKEN = 'synthetic-broker-token';
const DESKTOP_ID = 'synthetic-desktop-service';
const DESKTOP_TOKEN = 'synthetic-desktop-token';

const ALPHA_SID = 'AC11111111111111111111111111111111';
const ALPHA_KEY_SID = `${ 'SK' }${ '1'.repeat(32) }`;
const ALPHA_KEY_SECRET = 'SyntheticAlphaKeySecret1234567890';
const ALPHA_AUTH_TOKEN = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4';

const BETA_SID = 'AC22222222222222222222222222222222';
const BETA_AUTH_TOKEN = 'b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5';

const PHONE_SID = 'PN33333333333333333333333333333333';
const SUBACCOUNT_SID = 'AC44444444444444444444444444444444';

const TWILIO_TRUSTED_ORIGINS = ['twilio.com'];
const RECORDING_SID = 'RE55555555555555555555555555555555';

const MOCK_NOW = Date.parse('2026-12-17T12:00:00Z');

interface CapturedUpstreamCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
  responseType: string | undefined;
  allowPreTlsRetries: boolean | undefined;
  maxResponseBytes: number | undefined;
}

interface StoredTwilioAccount {
  item: ItemRow & { integration_ref: string };
  plaintext: Record<string, unknown>;
}

function defaultPolicy(overrides: Record<string, unknown> = {}) {
  return {
    mode: 'agents',
    level: 'autofill',
    agents: [] as string[],
    sites: [...TWILIO_TRUSTED_ORIGINS],
    expiresAt: null,
    askFirst: false,
    allowServerAgents: false,
    ...overrides,
  };
}

function makeAccount(
  accountId: string,
  properties: Record<string, unknown>,
  options: {
    itemPolicy?: Record<string, unknown> | null;
    plaintextPolicy?: Record<string, unknown>;
    name?: string;
    password?: string;
    revision?: number;
  } = {},
): StoredTwilioAccount {
  const effectivePolicy = options.itemPolicy === undefined ? defaultPolicy() : options.itemPolicy;
  const item = {
    id: `synthetic-twilio-${ accountId }`,
    owner_user_id: USER_ID,
    collection_id: null,
    ciphertext: { version: 1, ciphertext: `cipher-${ accountId }` },
    encrypted_item_key: { version: 1, ciphertext: `key-${ accountId }` },
    agent_policy: effectivePolicy,
    revision: options.revision ?? 1,
    integration_ref: `twilio/${ accountId }`,
  } as unknown as ItemRow & { integration_ref: string };

  const plaintext: Record<string, unknown> = {
    type: 'apiKey',
    name: options.name ?? `Twilio ${ accountId }`,
    ...(options.plaintextPolicy ? { agentPolicy: options.plaintextPolicy } : { agentPolicy: effectivePolicy }),
    ...(options.password ? { password: options.password } : {}),
    integration: {
      integrationId: 'twilio',
      accountId,
      properties,
    },
  };

  return { item, plaintext };
}

class SyntheticTwilioUpstream {
  readonly requests: CapturedUpstreamCall[] = [];
  nextResponse: BrokerExecuteResponse | ((call: CapturedUpstreamCall) => BrokerExecuteResponse | Promise<BrokerExecuteResponse>) =
    (call) => ({ status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ok: true, path: new URL(call.url).pathname }) });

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
    responseType?: string,
    _generation?: number,
    _maxRequestBytes?: number,
    _timeline?: unknown,
    _signal?: AbortSignal,
    allowPreTlsRetries?: boolean,
    _beforeAttempt?: () => void,
    maxResponseBytes?: number,
  ): Promise<BrokerExecuteResponse> {
    const call: CapturedUpstreamCall = {
      url: target.toString(),
      method,
      headers,
      body,
      responseType,
      allowPreTlsRetries,
      maxResponseBytes,
    };
    this.requests.push(call);
    return typeof this.nextResponse === 'function' ? await this.nextResponse(call) : this.nextResponse;
  }
}

class SyntheticTwilioVaultHost {
  readonly generation = 1;
  readonly profileContext = { profileId: 'default', generation: { value: 1 } };
  readonly upstream = new SyntheticTwilioUpstream();
  readonly auditRows: Record<string, unknown>[] = [];
  readonly openCalls: string[] = [];
  readonly accounts = new Map<string, StoredTwilioAccount>();
  readonly pendingApprovals = new Map<string, number>();
  readonly approvals = new Map<string, { digest: string; expiresAt: number }>();
  readonly config = {
    approvalServiceId: DESKTOP_ID,
    approvalServiceToken: DESKTOP_TOKEN,
  };
  activeAccountId: string | null = 'alpha';
  readonly itemRepository: LocalAuthorityHost['itemRepository'];
  readonly localStore: LocalAuthorityHost['localStore'];
  readonly integrationStateRepository: LocalAuthorityHost['integrationStateRepository'];
  readonly outboundAudit: LocalAuthorityHost['outboundAudit'];
  readonly db: LocalAuthorityHost['db'];
  readonly credentialReadCache: LocalAuthorityHost['credentialReadCache'];
  readonly parts: LocalAuthorityHost['parts'];
  sealedItems: Array<{ itemId: string; text: string }> = [];

  constructor(initialAccounts: Array<[string, StoredTwilioAccount]> = []) {
    for (const [id, account] of initialAccounts) {
      this.accounts.set(id, account);
    }

    const host = this as unknown as LocalAuthorityHost;

    this.itemRepository = {
      findOwnedIntegrationAccount: async(params: [string, string]) => {
        const [, ref] = params;
        const accountId = ref.startsWith('twilio/') ? ref.slice('twilio/'.length) : ref;
        const found = this.accounts.get(accountId);
        return found ? { rows: [found.item], rowCount: 1 } : { rows: [], rowCount: 0 };
      },
      findBrokerCredential: async(params: [string, string | null, string | null]) => {
        const [, itemId, ref] = params;
        for (const stored of this.accounts.values()) {
          if ((itemId && stored.item.id === itemId) || (ref && stored.item.integration_ref === ref)) {
            return { rows: [stored.item], rowCount: 1 };
          }
        }
        return { rows: [], rowCount: 0 };
      },
      listIntegrationMetadata: async(params: [string, string, string | null]) => {
        const [, integrationId, filter] = params;
        const rows = [...this.accounts.entries()]
          .filter(([accountId]) => integrationId === 'twilio' && (!filter || accountId === filter))
          .map(([, stored]) => stored.item);
        return { rows, rowCount: rows.length };
      },
      insertIntegrationAccount: vi.fn(async() => ({ rowCount: 1 })),
      updateIntegrationCiphertextIfRevision: vi.fn(async() => ({ rowCount: 1 })),
      updateIntegrationCiphertextAndPolicyIfRevision: vi.fn(async() => ({ rowCount: 1 })),
    } as unknown as LocalAuthorityHost['itemRepository'];

    this.localStore = {
      findActiveAccount: async() => ({
        rows: this.activeAccountId ? [{ active_account_id: this.activeAccountId }] : [],
      }),
    } as unknown as LocalAuthorityHost['localStore'];

    this.integrationStateRepository = {
      upsert: vi.fn(async() => {}),
      upsertImported: vi.fn(async() => {}),
    } as unknown as LocalAuthorityHost['integrationStateRepository'];

    this.outboundAudit = {
      record: (row: Record<string, unknown>) => {
        this.auditRows.push(row);
      },
    } as unknown as LocalAuthorityHost['outboundAudit'];

    this.db = {} as LocalAuthorityHost['db'];
    this.credentialReadCache = {
      isEnabled: () => false,
      getOrLoad: async(_key: string, load: () => Promise<unknown>) => ({ value: await load(), cacheHit: false }),
    } as unknown as LocalAuthorityHost['credentialReadCache'];

    this.parts = {
      brokerRequests: new BrokerRequestPreparer(host),
      itemRepository: this.itemRepository,
      upstream: this.upstream,
      brokerAudit: new BrokerAuditRecorder(host),
      streams: { sendStream: vi.fn() },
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

  assertProfileCurrent(): void {}

  requireBrokerIdentity(callerId: string, token: string | undefined): void {
    if (callerId !== SERVICE_ID || token !== SERVICE_TOKEN) {
      throw new LocalVaultError('invalid_service_identity', 401, 'Broker service identity is invalid');
    }
  }

  requireDesktopIdentity(callerId: string, token: string | undefined): void {
    if (callerId !== DESKTOP_ID || token !== DESKTOP_TOKEN) {
      throw new LocalVaultError('invalid_service_identity', 401, 'Desktop service identity is invalid');
    }
  }

  async openItemText(_encrypted: unknown, _key: unknown, context: { itemId: string }): Promise<string> {
    this.openCalls.push(context.itemId);
    for (const stored of this.accounts.values()) {
      if (stored.item.id === context.itemId) {
        return JSON.stringify(stored.plaintext);
      }
    }
    throw new Error(`Unknown synthetic item ${ context.itemId }`);
  }

  async sealItem(text: string, _key: unknown, context: { itemId: string }) {
    this.sealedItems.push({ itemId: context.itemId, text });
    return { ciphertext: { version: 1, ciphertext: 'sealed' }, encryptedItemKey: { version: 1, ciphertext: 'sealed-key' } };
  }

  async runSecurityOperation<T>(op: () => Promise<T>): Promise<T> {
    return op();
  }

  async runTransaction<T>(op: (client: unknown) => Promise<T>): Promise<T> {
    return op({});
  }

  async auditHumanAction(): Promise<void> {}

  asHost(): LocalAuthorityHost {
    return this as unknown as LocalAuthorityHost;
  }
}

function makeTwilioRequest(overrides: Partial<BrokerExecuteRequest> = {}): BrokerExecuteRequest {
  const accountId = overrides.ref?.accountId ?? 'alpha';
  return {
    claims: {
      sub: USER_ID,
      agent_id: 'synthetic-agent',
      pod_id: 'synthetic-pod',
      credential_scope: { integration_id: 'twilio', account_id: accountId },
    },
    operation: 'twilio.api',
    ref: { integrationId: 'twilio', accountId },
    url: `https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/Messages.json`,
    method: 'GET',
    injections: [],
    responseType: 'json',
    twilio: { action: 'list_messages', deadlineAt: MOCK_NOW + 10_000 },
    ...overrides,
  };
}

function defaultTwoAccountHost() {
  return new SyntheticTwilioVaultHost([
    ['alpha', makeAccount('alpha', {
      account_sid: ALPHA_SID,
      api_key_sid: ALPHA_KEY_SID,
      api_key_secret: ALPHA_KEY_SECRET,
      auth_token: ALPHA_AUTH_TOKEN,
      default_from_number: '+15551110001',
      friendly_name: 'Alpha Workspace',
      region: 'us1',
      connection_status: 'connected',
    })],
    ['beta', makeAccount('beta', {
      account_sid: BETA_SID,
      auth_token: BETA_AUTH_TOKEN,
      default_from_number: '+15552220002',
      friendly_name: 'Beta Workspace',
      region: 'us1',
      connection_status: 'connected',
    })],
  ]);
}

describe('Vault TwilioAuthority broker execution', () => {
  // Story: Agents execute Twilio API calls against multiple Vault accounts with Vault-injected HTTP Basic Auth (preferring API key over Auth Token) so secrets stay sealed inside Vault
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Criteria 2, 3, 5)
  // Catches: wrong account credential lookup, Auth Token used instead of preferred API Key, or missing Basic Auth header injection
  it('resolves multi-account Twilio credentials from Vault, prefers API key over auth_token, and injects Basic Auth strictly in Vault', async() => {
    const host = defaultTwoAccountHost();
    const authority = new TwilioAuthority(host.asHost(), async() => {}, () => MOCK_NOW);

    const alphaRes = await authority.execute(makeTwilioRequest({
      ref: { integrationId: 'twilio', accountId: 'alpha' },
      url: `https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/Messages.json`,
    }));

    expect(alphaRes.status).toBe(200);
    expect(alphaRes.headers['x-sulla-twilio-account-id']).toBe('alpha');
    expect(alphaRes.headers['x-sulla-twilio-account-sid']).toBe(ALPHA_SID);
    expect(host.upstream.requests).toHaveLength(1);
    const expectedAlphaBasic = `Basic ${ Buffer.from(`${ ALPHA_KEY_SID }:${ ALPHA_KEY_SECRET }`).toString('base64') }`;
    expect(host.upstream.requests[0].headers.authorization).toBe(expectedAlphaBasic);

    const betaRes = await authority.execute(makeTwilioRequest({
      ref: { integrationId: 'twilio', accountId: 'beta' },
      url: `https://api.twilio.com/2010-04-01/Accounts/${ BETA_SID }/Calls.json`,
    }));

    expect(betaRes.status).toBe(200);
    expect(betaRes.headers['x-sulla-twilio-account-id']).toBe('beta');
    expect(betaRes.headers['x-sulla-twilio-account-sid']).toBe(BETA_SID);
    expect(host.upstream.requests).toHaveLength(2);
    const expectedBetaBasic = `Basic ${ Buffer.from(`${ BETA_SID }:${ BETA_AUTH_TOKEN }`).toString('base64') }`;
    expect(host.upstream.requests[1].headers.authorization).toBe(expectedBetaBasic);
  });

  // Story: Unknown accounts or incomplete Twilio credentials fail cleanly with 404 without leaking credential values
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Criteria 2, 5)
  // Catches: silent fallback to another account or echoing partial/invalid credential values in errors
  it('returns 404 without leaking field values when account or credentials are missing or invalid', async() => {
    const partialSecret = 'BadSecretTooShort';
    const host = new SyntheticTwilioVaultHost([
      ['incomplete', makeAccount('incomplete', {
        account_sid: ALPHA_SID,
        api_key_sid: 'SK_NOT_HEX',
        api_key_secret: partialSecret,
      })],
      ['disconnected', makeAccount('disconnected', {
        account_sid: ALPHA_SID,
        auth_token: ALPHA_AUTH_TOKEN,
        connection_status: 'disconnected',
      })],
    ]);
    const authority = new TwilioAuthority(host.asHost(), async() => {}, () => MOCK_NOW);

    await expect(authority.execute(makeTwilioRequest({
      ref: { integrationId: 'twilio', accountId: 'nonexistent' },
    }))).rejects.toMatchObject({ code: 'credential_field_missing', status: 404 });

    let incompleteError: LocalVaultError | undefined;
    try {
      await authority.execute(makeTwilioRequest({
        ref: { integrationId: 'twilio', accountId: 'incomplete' },
      }));
    } catch (error) {
      incompleteError = error as LocalVaultError;
    }
    expect(incompleteError).toMatchObject({ code: 'credential_field_missing', status: 404 });
    expect(incompleteError?.message).not.toContain(partialSecret);
    expect(incompleteError?.message).not.toContain('SK_NOT_HEX');

    await expect(authority.execute(makeTwilioRequest({
      ref: { integrationId: 'twilio', accountId: 'disconnected' },
    }))).rejects.toMatchObject({ code: 'credential_field_missing', status: 404 });

    expect(host.upstream.requests).toHaveLength(0);
  });

  // Story: Valid Twilio regions matching [a-z]{2}\d (ie1, au1, de1, sg1) succeed while malformed regions fail closed with 400 before any upstream call
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Brief Amendment 2026-12-17 4:27 PM PT, Criterion 3)
  // Catches: rejecting valid regional accounts like ie1/au1 or accepting malformed regions like eu-west-1 or US1
  it('accepts valid [a-z]{2}\\d regions (ie1, au1, de1, sg1) and fails closed with 400 on malformed regions', async() => {
    const host = new SyntheticTwilioVaultHost([
      ['ie', makeAccount('ie', { account_sid: ALPHA_SID, auth_token: ALPHA_AUTH_TOKEN, region: 'ie1' })],
      ['au', makeAccount('au', { account_sid: ALPHA_SID, auth_token: ALPHA_AUTH_TOKEN, region: 'au1' })],
      ['bad-upper', makeAccount('bad-upper', { account_sid: ALPHA_SID, auth_token: ALPHA_AUTH_TOKEN, region: 'US1' })],
      ['bad-long', makeAccount('bad-long', { account_sid: ALPHA_SID, auth_token: ALPHA_AUTH_TOKEN, region: 'eu-west-1' })],
      ['bad-two-digits', makeAccount('bad-two-digits', { account_sid: ALPHA_SID, auth_token: ALPHA_AUTH_TOKEN, region: 'us10' })],
    ]);
    const authority = new TwilioAuthority(host.asHost(), async() => {}, () => MOCK_NOW);

    const ieRes = await authority.execute(makeTwilioRequest({
      ref: { integrationId: 'twilio', accountId: 'ie' },
      url: `https://api.ie1.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/Messages.json`,
    }));
    expect(ieRes.status).toBe(200);

    const auRes = await authority.execute(makeTwilioRequest({
      ref: { integrationId: 'twilio', accountId: 'au' },
      url: 'https://messaging.au1.twilio.com/v1/Services',
    }));
    expect(auRes.status).toBe(200);

    for (const badId of ['bad-upper', 'bad-long', 'bad-two-digits']) {
      await expect(authority.execute(makeTwilioRequest({
        ref: { integrationId: 'twilio', accountId: badId },
      }))).rejects.toMatchObject({ code: 'invalid_operation', status: 400 });
    }
    expect(host.upstream.requests).toHaveLength(2);
  });

  // Story: Vault enforces AgentPolicyGate autofill access (failing closed on metadata-only/unauthorized agents) and returns digest-bound HTTP 428 approval_required with zero-secret approvalContext for askFirst: true
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Brief Amendment 2026-12-17 4:27 PM PT, Criteria 2, 8, Break-it Charter)
  // Catches: allowing metadata-only/unauthorized egress, failing to enforce askFirst 428 approval, leaking secrets into approvalContext, or allowing approvalId replay/tampering/expiry bypass
  it('rejects metadata-only/unauthorized policies with 403 and enforces single-use digest-bound 428 approval_required for askFirst: true', async() => {
    let currentNow = MOCK_NOW;
    const host = new SyntheticTwilioVaultHost([
      ['meta-only', makeAccount('meta-only', {
        account_sid: ALPHA_SID,
        auth_token: ALPHA_AUTH_TOKEN,
      }, { itemPolicy: defaultPolicy({ level: 'metadata' }) })],
      ['meta-ask-first', makeAccount('meta-ask-first', {
        account_sid: ALPHA_SID,
        auth_token: ALPHA_AUTH_TOKEN,
      }, { itemPolicy: defaultPolicy({ level: 'metadata', askFirst: true }) })],
      ['ask-first', makeAccount('ask-first', {
        account_sid: ALPHA_SID,
        api_key_sid: ALPHA_KEY_SID,
        api_key_secret: ALPHA_KEY_SECRET,
        auth_token: ALPHA_AUTH_TOKEN,
      }, { itemPolicy: defaultPolicy({ level: 'autofill', askFirst: true }) })],
      ['other-agent', makeAccount('other-agent', {
        account_sid: ALPHA_SID,
        auth_token: ALPHA_AUTH_TOKEN,
      }, { itemPolicy: defaultPolicy({ agents: ['only-this-agent'] }) })],
      ['col-overrides-plaintext', makeAccount('col-overrides-plaintext', {
        account_sid: ALPHA_SID,
        auth_token: ALPHA_AUTH_TOKEN,
      }, {
        itemPolicy: defaultPolicy({ level: 'metadata' }),
        plaintextPolicy: defaultPolicy({ level: 'autofill' }),
      })],
    ]);
    const authority = new TwilioAuthority(host.asHost(), async() => {}, () => currentNow);
    const executionService = new BrokerExecutionService(host.asHost(), () => currentNow);

    // 1. Metadata-only (including metadata + askFirst), unauthorized agent, and column-policy override stay 403 policy_denied.
    for (const accountId of ['meta-only', 'meta-ask-first', 'other-agent', 'col-overrides-plaintext']) {
      await expect(authority.execute(makeTwilioRequest({
        ref: { integrationId: 'twilio', accountId },
      }))).rejects.toMatchObject({ code: 'policy_denied', status: 403 });
    }
    expect(host.upstream.requests).toHaveLength(0);

    // 2. askFirst: true on autofill account returns 428 approval_required with pending operationId (10 min TTL) and zero-secret approvalContext.
    const askReq = makeTwilioRequest({
      ref: { integrationId: 'twilio', accountId: 'ask-first' },
      method: 'POST',
      url: `https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/Messages.json?ApiKey=${ ALPHA_KEY_SECRET }&FriendlyName=SafeLabel`,
      body: { To: '+15559990000', From: '+15551110001', Body: `Msg ${ ALPHA_KEY_SECRET }`, AuthToken: ALPHA_AUTH_TOKEN },
      headers: { 'Idempotency-Key': 'idem-ask-1' },
      twilio: { action: 'send_message', deadlineAt: currentNow + 30_000 },
    });
    let challenge: LocalVaultError | undefined;
    try {
      await authority.execute(askReq);
    } catch (error) {
      challenge = error as LocalVaultError;
    }
    expect(challenge).toMatchObject({ code: 'approval_required', status: 428 });
    const operationId = challenge!.message;
    expect(operationId.length).toBeGreaterThan(20);
    expect(host.pendingApprovals.get(operationId)).toBe(currentNow + PENDING_APPROVAL_TTL_MS);
    expect(challenge?.approvalContext).toMatchObject({
      integrationId: 'twilio',
      accountId: 'ask-first',
      host: 'api.twilio.com',
      method: 'POST',
      requesterAgentId: 'synthetic-agent',
      action: 'send_message',
      changes: expect.objectContaining({ to: '+15559990000', from: '+15551110001' }),
    });
    const serializedContext = JSON.stringify(challenge?.approvalContext);
    expect(serializedContext).not.toContain(ALPHA_KEY_SECRET);
    expect(serializedContext).not.toContain(ALPHA_AUTH_TOKEN);
    expect(challenge?.approvalContext?.query).toContain('ApiKey=[REDACTED]');
    expect(host.upstream.requests).toHaveLength(0);

    // 3. Approve via BrokerExecutionService.approve() -> mints single-use approvalId (2 min TTL), cannot be approved twice.
    currentNow += 45_000; // Simulate >30s human think time!
    const minted = executionService.approve(DESKTOP_ID, DESKTOP_TOKEN, operationId);
    expect(minted.expiresAt).toBe(currentNow + APPROVAL_TTL_MS);
    expect(() => executionService.approve(DESKTOP_ID, DESKTOP_TOKEN, operationId))
      .toThrowError(expect.objectContaining({ code: 'approval_not_pending', status: 404 }));

    // 4. Retrying with approvalId AND a fresh deadlineAt (>30s later, excluded from digest) succeeds!
    const approvedRes = await authority.execute({
      ...askReq,
      approvalId: minted.approvalId,
      twilio: { action: 'send_message', deadlineAt: currentNow + 30_000 },
    });
    expect(approvedRes.status).toBe(200);
    expect(host.upstream.requests).toHaveLength(1);

    // 5. Replaying the consumed approvalId is rejected with 428 and zero upstream calls.
    await expect(authority.execute({
      ...askReq,
      approvalId: minted.approvalId,
      twilio: { action: 'send_message', deadlineAt: currentNow + 30_000 },
    })).rejects.toMatchObject({ code: 'approval_required', status: 428 });
    expect(host.upstream.requests).toHaveLength(1);

    // 6. Tampering with URL, method, body, headers, or agent_id after approval fails with 428 and invalidates the approvalId.
    const tamperCases: Array<{ label: string; mutate: (req: BrokerExecuteRequest) => BrokerExecuteRequest }> = [
      { label: 'mutated url', mutate: r => ({ ...r, url: `https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/Calls.json` }) },
      { label: 'mutated method', mutate: r => ({ ...r, method: 'PUT' }) },
      { label: 'mutated body', mutate: r => ({ ...r, body: { To: '+15558887777', From: '+15551110001', Body: 'Tampered' } }) },
      { label: 'mutated headers', mutate: r => ({ ...r, headers: { 'Idempotency-Key': 'idem-tampered' } }) },
      { label: 'mutated agent_id', mutate: r => ({ ...r, claims: { ...r.claims, agent_id: 'other-synthetic-agent' } }) },
    ];
    for (const tc of tamperCases) {
      let pendingOp = '';
      try { await authority.execute({ ...askReq, twilio: { action: 'send_message', deadlineAt: currentNow + 30_000 } }); } catch (e) {
        pendingOp = (e as LocalVaultError).message;
      }
      const approval = executionService.approve(DESKTOP_ID, DESKTOP_TOKEN, pendingOp);
      await expect(
        authority.execute(tc.mutate({
          ...askReq,
          approvalId: approval.approvalId,
          twilio: { action: 'send_message', deadlineAt: currentNow + 30_000 },
        })),
        tc.label,
      ).rejects.toMatchObject({ code: 'approval_required', status: 428 });
      // Approval was burned on mismatch.
      expect(host.approvals.has(approval.approvalId)).toBe(false);
    }
    expect(host.upstream.requests).toHaveLength(1);

    // 7. Expired minted approvalId (>2 min) is rejected with 428.
    let expOp = '';
    try { await authority.execute({ ...askReq, twilio: { action: 'send_message', deadlineAt: currentNow + 30_000 } }); } catch (e) {
      expOp = (e as LocalVaultError).message;
    }
    const expApproval = executionService.approve(DESKTOP_ID, DESKTOP_TOKEN, expOp);
    currentNow += APPROVAL_TTL_MS + 1;
    await expect(authority.execute({
      ...askReq,
      approvalId: expApproval.approvalId,
      twilio: { action: 'send_message', deadlineAt: currentNow + 30_000 },
    })).rejects.toMatchObject({ code: 'approval_required', status: 428 });
    expect(host.upstream.requests).toHaveLength(1);
  });

  // Story: TwilioAuthority enforces caller credential_scope matching integration_id "twilio" and account_id
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Criteria 3, 5)
  // Catches: cross-account or cross-integration broker calls bypassing caller scope claims
  it('rejects mismatched principal or credential_scope with 403 invalid_caller_identity before decrypting', async() => {
    const host = defaultTwoAccountHost();
    const authority = new TwilioAuthority(host.asHost(), async() => {}, () => MOCK_NOW);

    await expect(authority.execute(makeTwilioRequest({
      claims: {
        sub: USER_ID,
        agent_id: 'synthetic-agent',
        pod_id: 'synthetic-pod',
        credential_scope: { integration_id: 'clerk', account_id: 'alpha' },
      },
    }))).rejects.toMatchObject({ code: 'invalid_caller_identity', status: 403 });

    await expect(authority.execute(makeTwilioRequest({
      ref: { integrationId: 'twilio', accountId: 'beta' },
      claims: {
        sub: USER_ID,
        agent_id: 'synthetic-agent',
        pod_id: 'synthetic-pod',
        credential_scope: { integration_id: 'twilio', account_id: 'alpha' },
      },
    }))).rejects.toMatchObject({ code: 'invalid_caller_identity', status: 403 });

    expect(host.openCalls).toHaveLength(0);
    expect(host.upstream.requests).toHaveLength(0);
  });

  // Story: TwilioAuthority allows all official *.twilio.com and regional *.<region>.twilio.com HTTPS hosts, PATCH, JSON bodies, safe custom headers, and binary recording downloads while blocking SSRF, path/header smuggling, and non-Twilio origins
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Brief Amendment 2026-12-17 4:27 PM PT, Criterion 3, Break-it Charter)
  // Catches: SSRF, non-Twilio hosts, path traversal, encoded slashes, method overrides, blocked headers (Authorization/Cookie/Host/Proxy-Authorization/CRLF), or blocking official Twilio products/regions
  it('allows all official *.twilio.com and regional HTTPS origins, safe custom headers, and PATCH while rejecting non-Twilio hosts, traversal, method overrides, and blocked headers before decrypt or network', async() => {
    const hostPolicy = new TwilioHostPolicy();
    expect(hostPolicy.isAllowedHost('monitor.twilio.com')).toBe(true);
    expect(hostPolicy.isAllowedHost('studio.ie1.twilio.com')).toBe(true);
    expect(hostPolicy.isAllowedHost('twilio.com.evil.example')).toBe(false);
    expect(hostPolicy.isAllowedHost('twilio.com')).toBe(false);
    expect(hostPolicy.candidateHostsFromSites(['twilio.com', 'monitor.twilio.com', 'evil.example'])).toEqual([
      'api.twilio.com',
      'monitor.twilio.com',
    ]);

    const host = defaultTwoAccountHost();
    const authority = new TwilioAuthority(host.asHost(), async() => {}, () => MOCK_NOW);

    const allowedUrls = [
      `https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/Messages.json`,
      `https://api.ie1.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/Messages.json`,
      'https://messaging.twilio.com/v1/Services',
      'https://messaging.au1.twilio.com/v1/Services',
      'https://voice.twilio.com/v1/DialingPermissions/Countries',
      'https://trusthub.twilio.com/v1/TrustProducts',
      'https://lookups.twilio.com/v2/PhoneNumbers/+15551234567',
      'https://lookups.de1.twilio.com/v2/PhoneNumbers/%2B15551234567',
      'https://monitor.twilio.com/v1/Alerts',
      'https://monitor.ie1.twilio.com/v1/Alerts',
      'https://studio.twilio.com/v2/Flows',
      'https://verify.twilio.com/v2/Services',
      'https://conversations.twilio.com/v1/Conversations',
      'https://serverless.twilio.com/v1/Services',
      'https://sip.twilio.com/v1/Domains',
      'https://taskrouter.twilio.com/v1/Workspaces',
      'https://video.twilio.com/v1/Rooms',
      'https://events.twilio.com/v1/Subscriptions',
    ];
    for (const url of allowedUrls) {
      const response = await authority.execute(makeTwilioRequest({ url }));
      expect(response.status).toBe(200);
    }
    expect(host.upstream.requests).toHaveLength(allowedUrls.length);

    // Safe custom headers + PATCH + JSON bodyEncoding succeed and still inject Vault Basic Auth.
    const patchRes = await authority.execute(makeTwilioRequest({
      method: 'PATCH',
      url: 'https://conversations.sg1.twilio.com/v1/Conversations/CH11111111111111111111111111111111',
      bodyEncoding: 'json',
      body: { friendly_name: 'Updated', nested: { enabled: true } },
      headers: { 'Idempotency-Key': 'idem-vault-1', 'X-Twilio-Webhook-Enabled': 'true' },
    }));
    expect(patchRes.status).toBe(200);
    const patchCall = host.upstream.requests[host.upstream.requests.length - 1];
    expect(patchCall.method).toBe('PATCH');
    expect(patchCall.body).toEqual({ friendly_name: 'Updated', nested: { enabled: true } });
    expect(patchCall.headers['idempotency-key']).toBe('idem-vault-1');
    expect(patchCall.headers['x-twilio-webhook-enabled']).toBe('true');
    expect(patchCall.headers.authorization).toMatch(/^Basic /);

    host.upstream.requests.length = 0;
    host.openCalls.length = 0;

    const tooManyHeaders: Record<string, string> = {};
    for (let i = 0; i < 17; i++) tooManyHeaders[`X-Safe-${ i }`] = 'ok';

    const forbiddenRequests: Array<Partial<BrokerExecuteRequest>> = [
      { url: 'https://evil.example/2010-04-01/Accounts.json' },
      { url: 'https://twilio.com.evil.example/v1/Alerts' },
      { url: 'https://api.us10.twilio.com/2010-04-01/Accounts.json' },
      { url: `http://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/Messages.json` },
      { url: `https://user:pass@api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/Messages.json` },
      { url: `https://api.twilio.com:443/2010-04-01/Accounts/${ ALPHA_SID }/Messages.json` },
      { url: `https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/../Accounts.json` },
      { url: `https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }%2f..%2fAccounts.json` },
      { url: `https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }%5cMessages.json` },
      { url: `https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/%2e%2e/Messages.json` },
      { url: `https://api.twilio.com/2010-04-01/Accounts//${ ALPHA_SID }/Messages.json` },
      { url: `https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/Messages.json?_method=DELETE` },
      { url: `https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/Messages.json?X-HTTP-Method-Override=DELETE` },
      {
        method: 'POST',
        url: `https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/Messages.json`,
        body: { _method: 'DELETE', To: '+15550001111' },
      },
      {
        method: 'POST',
        url: `https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/Messages.json`,
        body: { 'X-HTTP-Method-Override': 'DELETE', To: '+15550001111' },
      },
      { headers: { Authorization: 'Basic ZmFrZQ==' } },
      { headers: { Cookie: 'session=abc' } },
      { headers: { Host: 'evil.example' } },
      { headers: { 'Proxy-Authorization': 'Basic ZmFrZQ==' } },
      { headers: { 'X-Forwarded-For': '127.0.0.1' } },
      { headers: { Forwarded: 'for=192.0.2.60;proto=https' } },
      { headers: { 'X-HTTP-Method-Override': 'DELETE' } },
      { headers: { 'X-Method-Override': 'DELETE' } },
      { headers: { 'X-HTTP-Method': 'DELETE' } },
      { headers: { 'Content-Type': 'application/json' } },
      { headers: { 'Idempotency-Key': 'ok', 'idempotency-key': 'dup' } },
      { headers: { 'X-Custom-Header': 'first', 'x-custom-header': 'second' } },
      { headers: { 'Idempotency-Key': 'val\r\nX-Injected: 1' } },
      { headers: { 'Idempotency-Key': 'a'.repeat(2_049) } },
      { headers: tooManyHeaders },
      { injections: [{ field: 'auth_token', target: 'header', name: 'Authorization', scheme: 'Bearer' }] },
      { method: 'HEAD' },
    ];

    for (const bad of forbiddenRequests) {
      await expect(authority.execute(makeTwilioRequest(bad))).rejects.toMatchObject({
        code: 'invalid_operation',
        status: 400,
      });
    }
    expect(host.openCalls).toHaveLength(0);
    expect(host.upstream.requests).toHaveLength(0);
  });

  // Story: TwilioAuthority serializes POST/PUT/PATCH form and JSON bodies up to 256 KiB and supports bounded 25 MiB binary recording downloads (.mp3/.wav)
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Brief Amendment 2026-12-17 4:27 PM PT, Criteria 2, 3)
  // Catches: mangling repeated Twilio form keys, rejecting >64 KiB valid bodies under 256 KiB, allowing >256 KiB bodies, or failing binary recording download / >25 MiB response cap
  it('encodes form and JSON bodies up to 256 KiB, downloads .mp3/.wav recordings with 25 MiB cap, and enforces BufferedBrokerResponseReader byte limits', async() => {
    const host = defaultTwoAccountHost();
    const authority = new TwilioAuthority(host.asHost(), async() => {}, () => MOCK_NOW);

    // 1. Repeated-key URLSearchParams form body (including >64 KiB within 256 KiB).
    await authority.execute(makeTwilioRequest({
      method: 'POST',
      url: `https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/Messages.json`,
      body: {
        To: '+15559990000',
        From: '+15551110001',
        Body: 'b'.repeat(70_000),
        MediaUrl: ['https://example.invalid/one.jpg', 'https://example.invalid/two.jpg'],
        StatusCallbackEvent: ['initiated', 'answered', 'completed'],
      },
    }));

    expect(host.upstream.requests).toHaveLength(1);
    const wireBody = host.upstream.requests[0].body;
    expect(wireBody).toBeInstanceOf(URLSearchParams);
    const params = wireBody as URLSearchParams;
    expect(params.getAll('MediaUrl')).toEqual([
      'https://example.invalid/one.jpg',
      'https://example.invalid/two.jpg',
    ]);
    expect(params.getAll('StatusCallbackEvent')).toEqual(['initiated', 'answered', 'completed']);

    await expect(authority.execute(makeTwilioRequest({
      method: 'GET',
      body: { To: '+15559990000' },
    }))).rejects.toMatchObject({ code: 'invalid_operation', status: 400 });

    await expect(authority.execute(makeTwilioRequest({
      method: 'DELETE',
      url: `https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/IncomingPhoneNumbers/${ PHONE_SID }.json`,
      body: { Force: 'true' },
      twilio: { confirm: true, deadlineAt: MOCK_NOW + 10_000 },
    }))).rejects.toMatchObject({ code: 'invalid_operation', status: 400 });

    await expect(authority.execute(makeTwilioRequest({
      method: 'POST',
      url: `https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/Messages.json`,
      body: { Body: 'a'.repeat(256 * 1024 + 1) },
    }))).rejects.toMatchObject({ code: 'invalid_operation', status: 400 });

    await expect(authority.execute(makeTwilioRequest({
      method: 'POST',
      url: 'https://events.twilio.com/v1/Subscriptions',
      bodyEncoding: 'json',
      body: { payload: 'a'.repeat(256 * 1024 + 1) },
    }))).rejects.toMatchObject({ code: 'invalid_operation', status: 400 });

    // 2. Binary recording download (.mp3 and .wav) passes responseType: 'base64' and maxResponseBytes: MAX_STREAM_BYTES (25 MiB).
    const audioBase64 = Buffer.from('synthetic-mp3-audio').toString('base64');
    host.upstream.nextResponse = {
      status: 200,
      headers: { 'content-type': 'audio/mpeg', 'content-length': '19' },
      body: audioBase64,
    };
    const recRes = await authority.execute(makeTwilioRequest({
      method: 'GET',
      url: `https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/Recordings/${ RECORDING_SID }.mp3`,
      responseType: 'base64',
      twilio: { action: 'download_recording', deadlineAt: MOCK_NOW + 60_000 },
    }));
    expect(recRes.status).toBe(200);
    expect(recRes.body).toBe(audioBase64);
    expect(recRes.headers['content-type']).toBe('audio/mpeg');
    expect(recRes.headers['content-length']).toBe('19');
    const recCall = host.upstream.requests[host.upstream.requests.length - 1];
    expect(recCall.responseType).toBe('base64');
    expect(recCall.headers.accept).toBe('audio/mpeg');
    expect(recCall.maxResponseBytes).toBe(MAX_STREAM_BYTES);

    // Non-2xx recording error body is decoded and redacted of any echoed secrets.
    host.upstream.nextResponse = {
      status: 404,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify({ message: `Not found ${ ALPHA_KEY_SECRET }` })).toString('base64'),
    };
    const recErr = await authority.execute(makeTwilioRequest({
      method: 'GET',
      url: `https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/Recordings/${ RECORDING_SID }.wav`,
      responseType: 'base64',
      twilio: { action: 'download_recording', deadlineAt: MOCK_NOW + 60_000 },
    }));
    expect(recErr.status).toBe(404);
    expect(JSON.stringify(recErr.body)).not.toContain(ALPHA_KEY_SECRET);
    expect(host.upstream.requests[host.upstream.requests.length - 1].headers.accept).toBe('audio/wav');

    // Accepts all valid audio/* and application/octet-stream Content-Types for 2xx binary recordings and rejects unexpected Content-Types with 502 invalid_upstream_response (TWILIO-R2-MF-1).
    for (const validType of ['audio/wav', 'audio/x-wav; charset=binary', 'audio/wave', 'application/octet-stream']) {
      host.upstream.nextResponse = {
        status: 200,
        headers: { 'content-type': validType },
        body: audioBase64,
      };
      const okTypeRes = await authority.execute(makeTwilioRequest({
        method: 'GET',
        url: `https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/Recordings/${ RECORDING_SID }.wav`,
        responseType: 'base64',
        twilio: { action: 'download_recording', deadlineAt: MOCK_NOW + 60_000 },
      }));
      expect(okTypeRes.status, validType).toBe(200);
      expect(okTypeRes.body).toBe(audioBase64);
    }

    for (const badHeaders of [
      { 'content-type': 'text/html; charset=utf-8' },
      { 'content-type': 'application/json' },
      {},
    ] as Array<Record<string, string>>) {
      host.upstream.nextResponse = {
        status: 200,
        headers: badHeaders,
        body: audioBase64,
      };
      await expect(authority.execute(makeTwilioRequest({
        method: 'GET',
        url: `https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/Recordings/${ RECORDING_SID }.mp3`,
        responseType: 'base64',
        twilio: { action: 'download_recording', deadlineAt: MOCK_NOW + 60_000 },
      })), `headers=${ JSON.stringify(badHeaders) }`).rejects.toMatchObject({
        code: 'invalid_upstream_response',
        status: 502,
      });
    }

    // Rejects base64 on non-recording paths and non-GET on recording audio paths.
    await expect(authority.execute(makeTwilioRequest({
      method: 'GET',
      url: `https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/Messages.json`,
      responseType: 'base64',
    }))).rejects.toMatchObject({ code: 'invalid_operation', status: 400 });
    await expect(authority.execute(makeTwilioRequest({
      method: 'POST',
      url: `https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/Recordings/${ RECORDING_SID }.mp3`,
    }))).rejects.toMatchObject({ code: 'invalid_operation', status: 400 });

    // 3. BufferedBrokerResponseReader fails closed with 413 response_too_large on declared or streamed overflow.
    const reader = new BufferedBrokerResponseReader();
    const declaredOverflow = await new Promise<Error>((resolveError) => {
      const fakeRes = Object.assign(new EventEmitter(), {
        headers: { 'content-length': String(MAX_STREAM_BYTES + 1) },
        destroy: vi.fn(),
      }) as unknown as IncomingMessage;
      reader.read(fakeRes, {
        maxResponseBytes: MAX_STREAM_BYTES,
        onBody: () => resolveError(new Error('unexpected body')),
        onError: resolveError,
      });
    });
    expect(declaredOverflow).toMatchObject({ code: 'response_too_large', status: 413 });

    const chunkedOverflow = await new Promise<Error>((resolveError) => {
      const fakeRes = Object.assign(new EventEmitter(), {
        headers: {},
        destroy: vi.fn(),
      }) as unknown as IncomingMessage;
      reader.read(fakeRes, {
        maxResponseBytes: 10,
        onBody: () => resolveError(new Error('unexpected body')),
        onError: resolveError,
      });
      fakeRes.emit('data', Buffer.alloc(6));
      fakeRes.emit('data', Buffer.alloc(6));
    });
    expect(chunkedOverflow).toMatchObject({ code: 'response_too_large', status: 413 });
  });

  // Story: Destructive and chargeable Twilio actions require strict raw JSON boolean confirm: true at Vault before credential decrypt or network dispatch
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Criterion 4, Break-it Charter)
  // Catches: buying/releasing/transferring phone numbers, closing subaccounts, or issuing DELETE requests without raw boolean confirm: true (or coercing "true"/1)
  it('enforces pre-decrypt strict raw-boolean confirm: true on destructive actions while allowing non-destructive writes without confirm', async() => {
    const host = defaultTwoAccountHost();
    const authority = new TwilioAuthority(host.asHost(), async() => {}, () => MOCK_NOW);

    const destructiveCases: Array<{ label: string; request: Partial<BrokerExecuteRequest> }> = [
      {
        label: 'buy_number root',
        request: {
          method: 'POST',
          url: `https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/IncomingPhoneNumbers.json`,
          body: { PhoneNumber: '+15550009999' },
        },
      },
      {
        label: 'buy_number Local',
        request: {
          method: 'POST',
          url: `https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/IncomingPhoneNumbers/Local.json`,
          body: { PhoneNumber: '+15550009999' },
        },
      },
      {
        label: 'buy_number TollFree',
        request: {
          method: 'POST',
          url: `https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/IncomingPhoneNumbers/TollFree.json`,
          body: { PhoneNumber: '+18005550199' },
        },
      },
      {
        label: 'buy_number Mobile',
        request: {
          method: 'POST',
          url: `https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/IncomingPhoneNumbers/Mobile.json`,
          body: { PhoneNumber: '+15550009998' },
        },
      },
      {
        label: 'release_number DELETE',
        request: {
          method: 'DELETE',
          url: `https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/IncomingPhoneNumbers/${ PHONE_SID }.json`,
        },
      },
      {
        label: 'close subaccount case-insensitive',
        request: {
          method: 'POST',
          url: `https://api.twilio.com/2010-04-01/Accounts/${ SUBACCOUNT_SID }.json`,
          body: { status: 'ClOsEd' },
        },
      },
      {
        label: 'transfer number AccountSid',
        request: {
          method: 'POST',
          url: `https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/IncomingPhoneNumbers/${ PHONE_SID }.json`,
          body: { AccountSid: SUBACCOUNT_SID },
        },
      },
      {
        label: 'DELETE raw_request on messaging host',
        request: {
          method: 'DELETE',
          url: 'https://messaging.twilio.com/v1/Services/MG11111111111111111111111111111111',
        },
      },
    ];

    const invalidConfirms: unknown[] = [undefined, false, 'true', 1, {}];

    for (const testCase of destructiveCases) {
      for (const badConfirm of invalidConfirms) {
        const twilioOpts = badConfirm === undefined
          ? { action: 'destructive_test', deadlineAt: MOCK_NOW + 10_000 }
          : { action: 'destructive_test', confirm: badConfirm, deadlineAt: MOCK_NOW + 10_000 };
        await expect(
          authority.execute(makeTwilioRequest({ ...testCase.request, twilio: twilioOpts })),
          `${ testCase.label } with confirm=${ JSON.stringify(badConfirm) }`,
        ).rejects.toMatchObject({ code: 'invalid_operation', status: 400 });
      }
    }

    // Strict pre-decrypt guarantee: zero items decrypted and zero upstream requests sent.
    expect(host.openCalls).toHaveLength(0);
    expect(host.upstream.requests).toHaveLength(0);

    // Raw boolean confirm: true succeeds for destructive operations.
    for (const testCase of destructiveCases) {
      const response = await authority.execute(makeTwilioRequest({
        ...testCase.request,
        twilio: { action: 'confirmed_test', confirm: true, deadlineAt: MOCK_NOW + 10_000 },
      }));
      expect(response.status).toBe(200);
    }
    expect(host.upstream.requests).toHaveLength(destructiveCases.length);

    // Non-destructive operations succeed without confirm.
    const nonDestructive = [
      makeTwilioRequest({
        method: 'POST',
        url: `https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/Calls.json`,
        body: { To: '+15559990000', From: '+15551110001', Url: 'https://example.invalid/twiml' },
        twilio: { action: 'make_call', deadlineAt: MOCK_NOW + 10_000 },
      }),
      makeTwilioRequest({
        method: 'POST',
        url: `https://api.twilio.com/2010-04-01/Accounts/${ SUBACCOUNT_SID }.json`,
        body: { Status: 'suspended', FriendlyName: 'Paused' },
        twilio: { action: 'update_subaccount', deadlineAt: MOCK_NOW + 10_000 },
      }),
      makeTwilioRequest({
        method: 'POST',
        url: `https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/IncomingPhoneNumbers/${ PHONE_SID }.json`,
        body: { VoiceUrl: 'https://example.invalid/voice' },
        twilio: { action: 'update_number', deadlineAt: MOCK_NOW + 10_000 },
      }),
    ];
    for (const req of nonDestructive) {
      const res = await authority.execute(req);
      expect(res.status).toBe(200);
    }
  });

  // Story: Vault confirmation guards resist mixed-case paths, PUT writes, and query-string destructive triggers before decrypting credentials or contacting Twilio
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Epic D, Criterion 4, Opus TWILIO-MF-1)
  // Catches: bypassing Vault confirm: true via mixed-case IncomingPhoneNumbers/pn... paths, PUT instead of POST, or Status=closed / AccountSid in query strings without a body
  it('enforces pre-decrypt confirm: true across mixed-case paths, PUT destructive writes, and bodyless query-string triggers (TWILIO-MF-1)', async() => {
    const host = defaultTwoAccountHost();
    const authority = new TwilioAuthority(host.asHost(), async() => {}, () => MOCK_NOW);
    const mixedCaseSubaccountSid = 'AC44444444444444444444444444aBcDeF';
    const lowerPhoneSid = PHONE_SID.toLowerCase();

    const confirmableDestructiveCases: Array<{ label: string; request: Partial<BrokerExecuteRequest> }> = [
      {
        label: 'POST mixed-case incomingphonenumbers.json',
        request: {
          method: 'POST',
          url: `https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/incomingphonenumbers.json`,
          body: { PhoneNumber: '+15550009999' },
        },
      },
      {
        label: 'POST mixed-case IncomingPhoneNumbers/local.json',
        request: {
          method: 'POST',
          url: `https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/IncomingPhoneNumbers/local.json`,
          body: { PhoneNumber: '+15550009999' },
        },
      },
      {
        label: 'POST mixed-case IncomingPhoneNumbers/tollfree.json',
        request: {
          method: 'POST',
          url: `https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/IncomingPhoneNumbers/tollfree.json`,
          body: { PhoneNumber: '+18005550199' },
        },
      },
      {
        label: 'POST mixed-case IncomingPhoneNumbers/mobile.json',
        request: {
          method: 'POST',
          url: `https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/IncomingPhoneNumbers/mobile.json`,
          body: { PhoneNumber: '+15550009998' },
        },
      },
      {
        label: 'POST mixed-case pn... number transfer with AccountSid',
        request: {
          method: 'POST',
          url: `https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/IncomingPhoneNumbers/${ lowerPhoneSid }.json`,
          body: { AccountSid: SUBACCOUNT_SID },
        },
      },
      {
        label: 'POST mixed-case hex AC... subaccount close with Status=closed',
        request: {
          method: 'POST',
          url: `https://api.twilio.com/2010-04-01/Accounts/${ mixedCaseSubaccountSid }.json`,
          body: { Status: 'closed' },
        },
      },
      {
        label: 'PUT buy number',
        request: {
          method: 'PUT',
          url: `https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/IncomingPhoneNumbers.json`,
          body: { PhoneNumber: '+15550009999' },
        },
      },
      {
        label: 'PUT close subaccount with Status=closed',
        request: {
          method: 'PUT',
          url: `https://api.twilio.com/2010-04-01/Accounts/${ SUBACCOUNT_SID }.json`,
          body: { Status: 'closed' },
        },
      },
      {
        label: 'PUT number transfer with AccountSid',
        request: {
          method: 'PUT',
          url: `https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/IncomingPhoneNumbers/${ PHONE_SID }.json`,
          body: { AccountSid: SUBACCOUNT_SID },
        },
      },
      {
        label: 'POST bodyless query-string Status=CLOSED subaccount close',
        request: {
          method: 'POST',
          url: `https://api.twilio.com/2010-04-01/Accounts/${ SUBACCOUNT_SID }.json?Status=CLOSED`,
        },
      },
      {
        label: 'PUT bodyless query-string case-insensitive status=closed subaccount close',
        request: {
          method: 'PUT',
          url: `https://api.twilio.com/2010-04-01/Accounts/${ SUBACCOUNT_SID }.json?sTaTuS=closed`,
        },
      },
      {
        label: 'POST bodyless query-string accountsid number transfer',
        request: {
          method: 'POST',
          url: `https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/IncomingPhoneNumbers/${ PHONE_SID }.json?accountsid=${ SUBACCOUNT_SID }`,
        },
      },
      {
        label: 'PUT bodyless query-string AccountSid number transfer on lowercase pn...',
        request: {
          method: 'PUT',
          url: `https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/IncomingPhoneNumbers/${ lowerPhoneSid }.json?AccountSid=${ SUBACCOUNT_SID }`,
        },
      },
    ];

    const invalidConfirms: unknown[] = [undefined, false, 'true', 1, {}];

    for (const testCase of confirmableDestructiveCases) {
      for (const badConfirm of invalidConfirms) {
        const twilioOpts = badConfirm === undefined
          ? { action: 'destructive_regression', deadlineAt: MOCK_NOW + 10_000 }
          : { action: 'destructive_regression', confirm: badConfirm, deadlineAt: MOCK_NOW + 10_000 };
        await expect(
          authority.execute(makeTwilioRequest({ ...testCase.request, twilio: twilioOpts })),
          `${ testCase.label } with confirm=${ JSON.stringify(badConfirm) }`,
        ).rejects.toMatchObject({ code: 'invalid_operation', status: 400 });
      }
    }

    // Lowercase ac... subaccount path with Status=closed fails closed with 400 before decrypt/wire send.
    for (const confirmVal of [...invalidConfirms, true]) {
      const twilioOpts = confirmVal === undefined
        ? { action: 'destructive_regression', deadlineAt: MOCK_NOW + 10_000 }
        : { action: 'destructive_regression', confirm: confirmVal, deadlineAt: MOCK_NOW + 10_000 };
      await expect(
        authority.execute(makeTwilioRequest({
          method: 'POST',
          url: `https://api.twilio.com/2010-04-01/Accounts/${ SUBACCOUNT_SID.toLowerCase() }.json`,
          body: { Status: 'closed' },
          twilio: twilioOpts,
        })),
        `POST lowercase ac... subaccount close with confirm=${ JSON.stringify(confirmVal) }`,
      ).rejects.toMatchObject({ code: 'invalid_operation', status: 400 });
    }

    // Strict pre-decrypt guarantee: zero credential decryptions and zero wire dispatches.
    expect(host.openCalls).toHaveLength(0);
    expect(host.upstream.requests).toHaveLength(0);

    // Strict raw boolean confirm: true permits all valid mixed-case / PUT / query-string destructive requests.
    for (const testCase of confirmableDestructiveCases) {
      const response = await authority.execute(makeTwilioRequest({
        ...testCase.request,
        twilio: { action: 'confirmed_regression', confirm: true, deadlineAt: MOCK_NOW + 10_000 },
      }));
      expect(response.status).toBe(200);
    }
    expect(host.upstream.requests).toHaveLength(confirmableDestructiveCases.length);

    // Non-destructive POST/PUT updates still succeed without confirm.
    const nonDestructiveUpdates = [
      makeTwilioRequest({
        method: 'PUT',
        url: `https://api.twilio.com/2010-04-01/Accounts/${ SUBACCOUNT_SID }.json`,
        body: { FriendlyName: 'Renamed Subaccount' },
        twilio: { action: 'update_subaccount', deadlineAt: MOCK_NOW + 10_000 },
      }),
      makeTwilioRequest({
        method: 'POST',
        url: `https://api.twilio.com/2010-04-01/Accounts/${ SUBACCOUNT_SID }.json?FriendlyName=ActiveSub`,
        twilio: { action: 'update_subaccount', deadlineAt: MOCK_NOW + 10_000 },
      }),
      makeTwilioRequest({
        method: 'PUT',
        url: `https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/IncomingPhoneNumbers/${ PHONE_SID }.json`,
        body: { FriendlyName: 'Synthetic Line' },
        twilio: { action: 'update_number', deadlineAt: MOCK_NOW + 10_000 },
      }),
    ];
    for (const req of nonDestructiveUpdates) {
      const res = await authority.execute(req);
      expect(res.status).toBe(200);
    }
    expect(host.upstream.requests).toHaveLength(confirmableDestructiveCases.length + nonDestructiveUpdates.length);
  });

  // Story: Vault URL hygiene allows valid percent-encoded pagination and filter query values while blocking path smuggling, fragments, and raw backslashes
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Epic D, Criterion 3, Opus TWILIO-MF-2)
  // Catches: rejecting valid Twilio PageToken/FriendlyName query strings with %2F/%5C/%2E/;, or permitting path traversal/%00/fragments/backslashes through target()
  it('permits encoded %2F/%5C/%2E and semicolons in query strings while rejecting them in paths and blocking # or \\ anywhere (TWILIO-MF-2)', async() => {
    const host = defaultTwoAccountHost();
    const authority = new TwilioAuthority(host.asHost(), async() => {}, () => MOCK_NOW);

    const allowedQueryUrls = [
      `https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/Messages.json?PageToken=abc%2Fdef%2E1`,
      `https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/IncomingPhoneNumbers.json?FriendlyName=Ops+%2F+Main%3Btest`,
      `https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/Messages.json?PageToken=tok%5C1;v2`,
      'https://messaging.twilio.com/v1/Services?PageToken=next%2Fpage%2E2%5C3',
    ];

    for (const url of allowedQueryUrls) {
      const response = await authority.execute(makeTwilioRequest({ url }));
      expect(response.status).toBe(200);
    }
    expect(host.upstream.requests).toHaveLength(allowedQueryUrls.length);
    expect(host.upstream.requests.map(req => req.url)).toEqual(allowedQueryUrls);

    host.upstream.requests.length = 0;
    host.openCalls.length = 0;

    const blockedUrls = [
      // Forbidden sequences in the path (before ?)
      `https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }%2fMessages.json`,
      `https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }%5cMessages.json`,
      `https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/%2e%2e/Messages.json`,
      `https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/Messages%00.json`,
      `https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID };matrix=1/Messages.json`,
      `https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/../Messages.json`,
      `https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/Messages%00.json?PageSize=5`,
      // Fragments (#) and raw backslashes (\) anywhere in URL, including query string
      `https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/Messages.json#frag`,
      `https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/Messages.json?PageToken=abc#frag`,
      `https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }\\Messages.json`,
      `https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/Messages.json?PageToken=abc\\def`,
    ];

    for (const url of blockedUrls) {
      await expect(
        authority.execute(makeTwilioRequest({ url })),
        `blocked URL: ${ url }`,
      ).rejects.toMatchObject({ code: 'invalid_operation', status: 400 });
    }
    expect(host.openCalls).toHaveLength(0);
    expect(host.upstream.requests).toHaveLength(0);
  });

  // Story: Twilio secrets and Basic Auth headers are redacted from upstream responses, errors, and audit records
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Criterion 2, Break-it Charter)
  // Catches: upstream echo or Vault error/audit logging leaking api_key_secret, auth_token, or base64 Basic Auth credentials
  it('redacts secrets and Basic Auth from responses, headers, errors, and keeps audit records secret-free', async() => {
    const host = defaultTwoAccountHost();
    const basicPayload = Buffer.from(`${ ALPHA_KEY_SID }:${ ALPHA_KEY_SECRET }`).toString('base64');
    host.upstream.nextResponse = {
      status: 200,
      headers: {
        'content-type': `application/json; leaked=${ ALPHA_KEY_SECRET }`,
        'twilio-request-id': `RQ-${ ALPHA_AUTH_TOKEN }`,
      },
      body: JSON.stringify({
        echoSecret: ALPHA_KEY_SECRET,
        echoToken: ALPHA_AUTH_TOKEN,
        echoAuth: `Basic ${ basicPayload }`,
      }),
    };

    const authority = new TwilioAuthority(host.asHost(), async() => {}, () => MOCK_NOW);
    const response = await authority.execute(makeTwilioRequest({
      twilio: { action: 'list_messages', deadlineAt: MOCK_NOW + 10_000 },
    }));

    const serializedResponse = JSON.stringify(response);
    expect(serializedResponse).not.toContain(ALPHA_KEY_SECRET);
    expect(serializedResponse).not.toContain(ALPHA_AUTH_TOKEN);
    expect(serializedResponse).not.toContain(basicPayload);
    expect(response.body).toEqual({
      echoSecret: '[REDACTED]',
      echoToken: '[REDACTED]',
      echoAuth: 'Basic [REDACTED]',
    });

    // Audit record captures non-secret provenance only.
    expect(host.auditRows).toHaveLength(1);
    const serializedAudit = JSON.stringify(host.auditRows[0]);
    expect(serializedAudit).not.toContain(ALPHA_KEY_SECRET);
    expect(serializedAudit).not.toContain(ALPHA_AUTH_TOKEN);
    expect(serializedAudit).not.toContain(basicPayload);
    expect(host.auditRows[0]).toMatchObject({
      actorUserId: USER_ID,
      agentId: 'synthetic-agent',
      podId: 'synthetic-pod',
      itemId: 'synthetic-twilio-alpha',
      operation: 'twilio.api',
      destination: 'https://api.twilio.com',
      blocked: false,
      metadata: { accountId: 'alpha', action: 'list_messages', write: false },
    });

    // Pre-dispatch error echoing a secret is redacted before reaching callers.
    host.upstream.validateTarget = async() => {
      throw new LocalVaultError('destination_denied', 403, `Rejected secret ${ ALPHA_KEY_SECRET } / ${ basicPayload }`);
    };
    let caught: LocalVaultError | undefined;
    try {
      await authority.execute(makeTwilioRequest());
    } catch (error) {
      caught = error as LocalVaultError;
    }
    expect(caught).toMatchObject({ code: 'destination_denied', status: 403 });
    expect(caught?.message).not.toContain(ALPHA_KEY_SECRET);
    expect(caught?.message).not.toContain(basicPayload);
  });

  // Story: IntegrationAccountMetadataReader returns safe Twilio metadata only and never leaks api_key_secret or auth_token even at full access level
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Criterion 2, Break-it Charter)
  // Catches: metadata projection exposing Twilio secrets when an item is marked level: 'full' or when friendly_name contains a secret
  it('returns sealed Twilio metadata only and never leaks secrets even at full access level', async() => {
    const fullAccount = makeAccount('alpha', {
      account_sid: ALPHA_SID,
      api_key_sid: ALPHA_KEY_SID,
      api_key_secret: ALPHA_KEY_SECRET,
      auth_token: ALPHA_AUTH_TOKEN,
      default_from_number: '+15551110001',
      friendly_name: `Alpha ${ ALPHA_KEY_SECRET }`,
      region: 'us1',
      connection_status: 'connected',
    }, {
      itemPolicy: defaultPolicy({ level: 'full' }),
      password: 'LegacyPasswordSecret1234',
    });
    const hiddenAccount = makeAccount('hidden', {
      account_sid: BETA_SID,
      auth_token: BETA_AUTH_TOKEN,
      connection_status: 'connected',
    }, {
      itemPolicy: defaultPolicy({ level: 'metadata', agents: ['other-agent'] }),
    });
    const askFirstAccount = makeAccount('ask-first', {
      account_sid: SUBACCOUNT_SID,
      auth_token: BETA_AUTH_TOKEN,
      connection_status: 'connected',
    }, {
      itemPolicy: defaultPolicy({ level: 'autofill', askFirst: true }),
    });

    const host = new SyntheticTwilioVaultHost([
      ['alpha', fullAccount],
      ['hidden', hiddenAccount],
      ['ask-first', askFirstAccount],
    ]);
    host.activeAccountId = 'alpha';

    const reader = new IntegrationAccountMetadataReader(host.asHost());

    // Desktop-mode read (no requestingAgentId): even at level 'full', zero secrets leak.
    const desktopMeta = await reader.read('twilio');
    const serializedDesktop = JSON.stringify(desktopMeta);
    expect(serializedDesktop).not.toContain(ALPHA_KEY_SECRET);
    expect(serializedDesktop).not.toContain(ALPHA_AUTH_TOKEN);
    expect(serializedDesktop).not.toContain(BETA_AUTH_TOKEN);
    expect(serializedDesktop).not.toContain('LegacyPasswordSecret1234');

    const alphaProjection = desktopMeta.accounts.find(a => a.accountId === 'alpha')!;
    expect(alphaProjection.properties).toMatchObject({
      account_sid: ALPHA_SID,
      api_key_sid: ALPHA_KEY_SID,
      default_from_number: '+15551110001',
      region: 'us1',
      has_api_key: 'true',
      has_auth_token: 'true',
      llm_access: 'full',
    });
    expect(alphaProjection.properties).not.toHaveProperty('api_key_secret');
    expect(alphaProjection.properties).not.toHaveProperty('auth_token');
    expect(alphaProjection.properties).not.toHaveProperty('password');

    // Agent-mode read via IntegrationAccountService: filters out hidden accounts, marks askFirst (at autofill) usable: 'true', and marks metadata-only usable: 'false'.
    const metaOnlyAccount = makeAccount('meta-only', {
      account_sid: ALPHA_SID,
      auth_token: BETA_AUTH_TOKEN,
      connection_status: 'connected',
    }, {
      itemPolicy: defaultPolicy({ level: 'metadata' }),
    });
    host.accounts.set('meta-only', metaOnlyAccount);
    const accountService = new IntegrationAccountService(host.asHost(), reader);
    const agentMeta = await accountService.integrationMetadataForAgent(
      SERVICE_ID,
      SERVICE_TOKEN,
      {
        sub: USER_ID,
        agent_id: 'synthetic-agent',
        pod_id: 'synthetic-pod',
        credential_scope: { integration_id: 'twilio' },
      },
      'twilio',
    );
    expect(agentMeta.activeAccountId).toBe('alpha');
    expect(agentMeta.accounts.map(a => a.accountId)).toEqual(['alpha', 'ask-first', 'meta-only']);
    expect(agentMeta.accounts.find(a => a.accountId === 'alpha')?.properties.usable).toBe('true');
    expect(agentMeta.accounts.find(a => a.accountId === 'ask-first')?.properties.usable).toBe('true');
    expect(agentMeta.accounts.find(a => a.accountId === 'meta-only')?.properties.usable).toBe('false');
    expect(JSON.stringify(agentMeta)).not.toContain(ALPHA_KEY_SECRET);
    expect(JSON.stringify(agentMeta)).not.toContain(ALPHA_AUTH_TOKEN);
  });

  // Story: Desktop Twilio account import validates credential shapes without echoing secrets and grants the twilio.com trusted origin domain
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Brief Amendment 2026-12-17 4:27 PM PT, Criteria 2, 3, 7)
  // Catches: saving malformed Twilio credentials, leaking secret values in validation errors, or pinning stale narrow Twilio origins
  it('validates imported Twilio accounts without echoing secret values and pins twilio.com trusted origin', async() => {
    expect(new TrustedIntegrationOrigins().originsFor('twilio')).toEqual(TWILIO_TRUSTED_ORIGINS);

    const host = new SyntheticTwilioVaultHost([]);
    const service = new IntegrationAccountService(host.asHost());

    const invalidSecret = 'bad!secret$value';
    let validationError: LocalVaultError | undefined;
    try {
      await service.importDesktopIntegrationAccount(DESKTOP_ID, DESKTOP_TOKEN, 'twilio', {
        accountId: 'new-acct',
        values: {
          account_sid: ALPHA_SID,
          api_key_sid: ALPHA_KEY_SID,
          api_key_secret: invalidSecret,
        },
      });
    } catch (error) {
      validationError = error as LocalVaultError;
    }
    expect(validationError).toMatchObject({ code: 'invalid_operation', status: 400 });
    expect(validationError?.message).not.toContain(invalidSecret);

    // Valid import seals the item with twilio.com in agentPolicy.sites so all official *.twilio.com hosts are covered.
    await service.importDesktopIntegrationAccount(DESKTOP_ID, DESKTOP_TOKEN, 'twilio', {
      accountId: 'new-acct',
      label: 'New Twilio',
      values: {
        account_sid: ALPHA_SID,
        api_key_sid: ALPHA_KEY_SID,
        api_key_secret: ALPHA_KEY_SECRET,
        region: 'ie1',
      },
      connected: true,
      active: true,
    });
    expect(host.sealedItems).toHaveLength(1);
    const saved = JSON.parse(host.sealedItems[0].text) as { agentPolicy: { sites: string[] } };
    expect(saved.agentPolicy.sites).toEqual(TWILIO_TRUSTED_ORIGINS);
  });

  // Story: Vault honors claims.on_server against allowServerAgents across TwilioAuthority, IntegrationAccountService, and BrokerRequestPreparer (plus askFirst 428 approvalContext on generic broker paths)
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Brief Amendment 2026-12-17 4:27 PM PT, Criteria 8, 9)
  // Catches: hardcoding onServer: false in Vault policy checks, allowing server agents on allowServerAgents: false items, or omitting VaultApprovalContext on generic askFirst 428s
  it('enforces real onServer against allowServerAgents across Twilio and generic BrokerRequestPreparer and builds zero-secret approvalContext on generic askFirst', async() => {
    const host = new SyntheticTwilioVaultHost([
      ['local-only', makeAccount('local-only', {
        account_sid: ALPHA_SID,
        auth_token: ALPHA_AUTH_TOKEN,
        connection_status: 'connected',
      }, { itemPolicy: defaultPolicy({ allowServerAgents: false }) })],
      ['server-ok', makeAccount('server-ok', {
        account_sid: BETA_SID,
        auth_token: BETA_AUTH_TOKEN,
        connection_status: 'connected',
      }, { itemPolicy: defaultPolicy({ allowServerAgents: true }) })],
    ]);
    const authority = new TwilioAuthority(host.asHost(), async() => {}, () => MOCK_NOW);
    const reader = new IntegrationAccountMetadataReader(host.asHost());
    const accountService = new IntegrationAccountService(host.asHost(), reader);

    // 1. Server agent (on_server: true) is denied on allowServerAgents: false and allowed on allowServerAgents: true.
    await expect(authority.execute(makeTwilioRequest({
      ref: { integrationId: 'twilio', accountId: 'local-only' },
      claims: {
        sub: USER_ID,
        agent_id: 'remote-agent',
        pod_id: 'remote-pod',
        on_server: true,
        credential_scope: { integration_id: 'twilio', account_id: 'local-only' },
      },
    }))).rejects.toMatchObject({ code: 'policy_denied', status: 403 });

    const serverAllowed = await authority.execute(makeTwilioRequest({
      ref: { integrationId: 'twilio', accountId: 'server-ok' },
      url: `https://api.twilio.com/2010-04-01/Accounts/${ BETA_SID }/Messages.json`,
      claims: {
        sub: USER_ID,
        agent_id: 'remote-agent',
        pod_id: 'remote-pod',
        on_server: true,
        credential_scope: { integration_id: 'twilio', account_id: 'server-ok' },
      },
    }));
    expect(serverAllowed.status).toBe(200);

    // 2. Server-agent metadata listing hides allowServerAgents: false accounts and exposes allowServerAgents: true accounts.
    const serverMeta = await accountService.integrationMetadataForAgent(
      SERVICE_ID,
      SERVICE_TOKEN,
      {
        sub: USER_ID,
        agent_id: 'remote-agent',
        pod_id: 'remote-pod',
        on_server: true,
        credential_scope: { integration_id: 'twilio' },
      },
      'twilio',
    );
    expect(serverMeta.accounts.map(a => a.accountId)).toEqual(['server-ok']);

    // 3. Generic BrokerRequestPreparer enforces onServer AND emits zero-secret VaultApprovalContext on askFirst: true.
    const slackSecret = 'xoxb-synthetic-slack-bot-secret-999';
    const slackItem = {
      id: 'synthetic-slack-askfirst',
      owner_user_id: USER_ID,
      collection_id: null,
      ciphertext: { version: 1, ciphertext: 'cipher-slack' },
      encrypted_item_key: { version: 1, ciphertext: 'key-slack' },
      agent_policy: {
        mode: 'agents',
        level: 'autofill',
        agents: [],
        sites: ['slack.com'],
        expiresAt: null,
        askFirst: true,
        allowServerAgents: false,
      },
      revision: 1,
      integration_ref: 'slack/team-a',
    } as unknown as ItemRow & { integration_ref: string };
    host.accounts.set('slack-team-a', {
      item: slackItem,
      plaintext: {
        type: 'apiKey',
        name: `Slack Team ${ slackSecret }`,
        agentPolicy: slackItem.agent_policy,
        integration: {
          integrationId: 'slack',
          accountId: 'team-a',
          properties: { bot_token: slackSecret },
        },
      },
    });
    const preparer = new BrokerRequestPreparer(host.asHost());

    // on_server: true denied on allowServerAgents: false.
    await expect(preparer.prepareBrokerRequest({
      claims: { sub: USER_ID, agent_id: 'remote-agent', pod_id: 'remote-pod', on_server: true },
      operation: 'slack.web-api',
      ref: { integrationId: 'slack', accountId: 'team-a' },
      url: 'https://slack.com/api/chat.postMessage',
      method: 'POST',
      injections: [{ field: 'bot_token', target: 'header', name: 'authorization', scheme: 'Bearer' }],
    }, SERVICE_ID, SERVICE_TOKEN)).rejects.toMatchObject({ code: 'policy_denied', status: 403 });

    // Local agent hits 428 approval_required with zero-secret approvalContext.
    let genericChallenge: LocalVaultError | undefined;
    try {
      await preparer.prepareBrokerRequest({
        claims: { sub: USER_ID, agent_id: 'synthetic-agent', pod_id: 'desktop-main', thread_id: 'thread-slack-1' },
        operation: 'slack.web-api',
        ref: { integrationId: 'slack', accountId: 'team-a' },
        url: `https://slack.com/api/chat.postMessage?token=${ slackSecret }&channel=C123`,
        method: 'POST',
        injections: [{ field: 'bot_token', target: 'header', name: 'authorization', scheme: 'Bearer' }],
      }, SERVICE_ID, SERVICE_TOKEN);
    } catch (error) {
      genericChallenge = error as LocalVaultError;
    }
    expect(genericChallenge).toMatchObject({ code: 'approval_required', status: 428 });
    expect(genericChallenge?.approvalContext).toMatchObject({
      integrationId: 'slack',
      accountId: 'team-a',
      host: 'slack.com',
      method: 'POST',
      path: '/api/chat.postMessage',
      requesterAgentId: 'synthetic-agent',
      threadId: 'thread-slack-1',
    });
    expect(JSON.stringify(genericChallenge?.approvalContext)).not.toContain(slackSecret);
    expect(genericChallenge?.approvalContext?.query).toContain('token=[REDACTED]');
  });

  // Story: Generic Vault broker paths refuse Twilio credentials so every Twilio request must pass through TwilioAuthority
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Criterion 3)
  // Catches: bypassing TwilioAuthority's host pinning, confirm gate, or at-most-once write rules via generic broker/item.http/executeStream endpoints
  it('refuses Twilio credentials on generic BrokerRequestPreparer and BrokerExecutionService.executeStream paths', async() => {
    const host = defaultTwoAccountHost();
    const preparer = new BrokerRequestPreparer(host.asHost());
    const executionService = new BrokerExecutionService(host.asHost());

    // 1. Generic ref.integrationId === 'twilio' refused before lookup.
    await expect(preparer.prepareBrokerRequest({
      claims: { sub: USER_ID, agent_id: 'synthetic-agent', pod_id: 'synthetic-pod' },
      operation: 'provider.http',
      ref: { integrationId: 'twilio', accountId: 'alpha' },
      url: `https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/Messages.json`,
      method: 'GET',
      injections: [],
    }, SERVICE_ID, SERVICE_TOKEN)).rejects.toMatchObject({ code: 'invalid_operation', status: 400 });

    // 2. item.http pointing directly at a Twilio itemId refused after decrypting integrationId === 'twilio'.
    await expect(preparer.prepareBrokerRequest({
      claims: { sub: USER_ID, agent_id: 'synthetic-agent', pod_id: 'synthetic-pod' },
      operation: 'item.http',
      ref: { itemId: 'synthetic-twilio-alpha' },
      url: `https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/Messages.json`,
      method: 'GET',
      injections: [],
    }, SERVICE_ID, SERVICE_TOKEN)).rejects.toMatchObject({ code: 'invalid_operation', status: 400 });

    // 3. executeStream refuses twilio.api and ref.integrationId === 'twilio'.
    const sink: BrokerStreamSink = {
      start: vi.fn(),
      write: vi.fn(() => true),
      onceDrain: vi.fn(),
      end: vi.fn(),
      destroy: vi.fn(),
      onAbort: vi.fn(),
    };
    await expect(executionService.executeStream(
      makeTwilioRequest(),
      SERVICE_ID,
      SERVICE_TOKEN,
      sink,
    )).rejects.toMatchObject({ code: 'invalid_operation', status: 400 });

    await expect(executionService.executeStream({
      claims: { sub: USER_ID, agent_id: 'synthetic-agent', pod_id: 'synthetic-pod' },
      operation: 'provider.http',
      ref: { integrationId: 'twilio', accountId: 'alpha' },
      url: `https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/Messages.json`,
      method: 'GET',
      injections: [],
    }, SERVICE_ID, SERVICE_TOKEN, sink)).rejects.toMatchObject({ code: 'invalid_operation', status: 400 });

    // 4. BrokerExecutionService.execute routes operation 'twilio.api' directly to TwilioAuthority.
    const result = await executionService.execute(
      makeTwilioRequest({ twilio: { action: 'list_messages' } }),
      SERVICE_ID,
      SERVICE_TOKEN,
    );
    expect(result.status).toBe(200);
    expect(host.upstream.requests).toHaveLength(1);
  });
});

describe('Epic F Option B — Vault Twilio voice_allowed_callers & voice_forward_to validation, import normalization, and metadata projection', () => {
  // Story: TwilioCredentialFormat validates and normalizes voice_allowed_callers (1..25 deduped E.164s) and optional voice_forward_to without ever echoing phone numbers in validation errors
  // Asked: 2026-12-18 · Source: Epic F Option B Vault-driven voice policy
  // Catches: malformed caller allow-lists saved to Vault, duplicate callers not deduped in order, >25 callers accepted, trailing commas accepted, or phone numbers echoed in error messages
  it('validates and normalizes voice_allowed_callers and voice_forward_to cleanly in TwilioCredentialFormat without echoing phone numbers', () => {
    const fmt = new TwilioCredentialFormat();

    // Single E.164
    expect(fmt.parseAllowedCallers('+15550100100')).toEqual(['+15550100100']);
    expect(fmt.normalizeAllowedCallers('  +15550100100  ')).toBe('+15550100100');

    // Comma-separated multi E.164 with whitespace and duplicates -> trimmed & deduped preserving insertion order.
    expect(fmt.parseAllowedCallers(' +15550100101 , +15550100100, +15550100101 , +15550100102 ')).toEqual([
      '+15550100101',
      '+15550100100',
      '+15550100102',
    ]);
    expect(fmt.normalizeAllowedCallers(' +15550100101 , +15550100100, +15550100101 ')).toBe(
      '+15550100101,+15550100100',
    );

    // Empty / whitespace clears cleanly.
    expect(fmt.parseAllowedCallers('')).toEqual([]);
    expect(fmt.parseAllowedCallers('   ')).toEqual([]);
    expect(fmt.normalizeAllowedCallers('   ')).toBeUndefined();
    expect(fmt.isAllowedCallersList('')).toBe(true);
    expect(fmt.isAllowedCallersList('   ')).toBe(true);

    // Exactly 25 unique E.164 numbers accepted; 26 unique rejected.
    const callers25 = Array.from({ length: 25 }, (_, i) => `+15550100${ String(100 + i) }`);
    expect(fmt.parseAllowedCallers(callers25.join(','))).toHaveLength(25);
    expect(fmt.parseAllowedCallers([...callers25, '+15550100999'].join(','))).toBeNull();

    // Invalid segments and trailing commas rejected.
    expect(fmt.parseAllowedCallers('+15550100100,')).toBeNull();
    expect(fmt.parseAllowedCallers(',+15550100100')).toBeNull();
    expect(fmt.parseAllowedCallers('+15550100100,5550100101')).toBeNull();
    expect(fmt.parseAllowedCallers('+15550100100,,+15550100101')).toBeNull();

    // validateImportValues rejects invalid voice_allowed_callers (invalid segment, trailing comma, >25) WITHOUT echoing phone numbers.
    const validBase = { account_sid: ALPHA_SID, auth_token: ALPHA_AUTH_TOKEN };
    for (const badCallers of [
      '+15550100100,not-a-phone',
      '+15550100100,',
      [...callers25, '+15550100999'].join(','),
    ]) {
      let caught: LocalVaultError | undefined;
      try {
        fmt.validateImportValues({ ...validBase, voice_allowed_callers: badCallers });
      } catch (err) {
        caught = err as LocalVaultError;
      }
      expect(caught).toMatchObject({ code: 'invalid_operation', status: 400 });
      expect(caught?.message).not.toContain('+15550100100');
      expect(caught?.message).not.toContain('+15550100999');
      expect(caught?.message).not.toContain('not-a-phone');
    }

    // voice_forward_to valid E.164, empty/whitespace clears, invalid rejected WITHOUT echoing phone numbers.
    expect(() => fmt.validateImportValues({ ...validBase, voice_forward_to: ' +15550100100 ' })).not.toThrow();
    expect(() => fmt.validateImportValues({ ...validBase, voice_forward_to: '' })).not.toThrow();
    expect(() => fmt.validateImportValues({ ...validBase, voice_forward_to: '   ' })).not.toThrow();
    let badForwardErr: LocalVaultError | undefined;
    try {
      fmt.validateImportValues({ ...validBase, voice_forward_to: '555-0100-199' });
    } catch (err) {
      badForwardErr = err as LocalVaultError;
    }
    expect(badForwardErr).toMatchObject({ code: 'invalid_operation', status: 400 });
    expect(badForwardErr?.message).not.toContain('555-0100-199');

    // normalizeImportValues trims, dedupes preserving order, and clears whitespace-only values to empty string.
    expect(fmt.normalizeImportValues({
      voice_allowed_callers: ' +15550100101 , +15550100100 , +15550100101 ',
      voice_forward_to: ' +15550100100 ',
    })).toEqual({
      voice_allowed_callers: '+15550100101,+15550100100',
      voice_forward_to: '+15550100100',
    });
    expect(fmt.normalizeImportValues({
      voice_allowed_callers: '   ',
      voice_forward_to: '   ',
    })).toEqual({
      voice_allowed_callers: '',
      voice_forward_to: '',
    });
  });

  // Story: IntegrationAccountService normalizes Twilio voice config on import/update and TwilioAccountMetadata projects voice_allowed_callers and voice_forward_to as non-secret fields (omitted when blank or invalid)
  // Asked: 2026-12-18 · Source: Epic F Option B Vault-driven voice policy
  // Catches: persisting unnormalized caller lists, failing to clear whitespace voice fields on update, or leaking invalid/blank voice fields in sealed metadata projection
  it('normalizes voice_allowed_callers and voice_forward_to on IntegrationAccountService import and projects them cleanly via TwilioAccountMetadata', async () => {
    const host = new SyntheticTwilioVaultHost([]);
    const service = new IntegrationAccountService(host.asHost());

    // 1. Create account with unnormalized multi-caller list + whitespace-padded voice_forward_to.
    await service.importDesktopIntegrationAccount(DESKTOP_ID, DESKTOP_TOKEN, 'twilio', {
      accountId: 'voice-acct',
      label: 'Voice Account',
      values: {
        account_sid: ALPHA_SID,
        auth_token: ALPHA_AUTH_TOKEN,
        default_from_number: '+15550100200',
        voice_allowed_callers: ' +15550100101 , +15550100100, +15550100101 ',
        voice_forward_to: ' +15550100100 ',
      },
      connected: true,
      active: true,
    });
    expect(host.sealedItems).toHaveLength(1);
    const createdPlaintext = JSON.parse(host.sealedItems[0].text) as {
      integration: { properties: Record<string, string> };
    };
    expect(createdPlaintext.integration.properties.voice_allowed_callers).toBe('+15550100101,+15550100100');
    expect(createdPlaintext.integration.properties.voice_forward_to).toBe('+15550100100');

    // 2. Update existing account clearing both fields via whitespace-only strings.
    const existingAccount = makeAccount('voice-acct', {
      account_sid: ALPHA_SID,
      auth_token: ALPHA_AUTH_TOKEN,
      default_from_number: '+15550100200',
      voice_allowed_callers: '+15550100101,+15550100100',
      voice_forward_to: '+15550100100',
    });
    host.accounts.set('voice-acct', existingAccount);
    await service.importDesktopIntegrationAccount(DESKTOP_ID, DESKTOP_TOKEN, 'twilio', {
      accountId: 'voice-acct',
      values: {
        voice_allowed_callers: '   ',
        voice_forward_to: '   ',
      },
      connected: true,
    });
    const updatedPlaintext = JSON.parse(host.sealedItems[1].text) as {
      integration: { properties: Record<string, string> };
    };
    expect(updatedPlaintext.integration.properties.voice_allowed_callers).toBe('');
    expect(updatedPlaintext.integration.properties.voice_forward_to).toBe('');

    // 3. TwilioAccountMetadata.projectAccount projects valid non-secret voice fields and omits blank/invalid ones.
    const projector = new TwilioAccountMetadata();
    const validAccount = makeAccount('valid-voice', {
      account_sid: ALPHA_SID,
      auth_token: ALPHA_AUTH_TOKEN,
      default_from_number: '+15550100200',
      voice_allowed_callers: ' +15550100100 , +15550100101 , +15550100100 ',
      voice_forward_to: ' +15550100100 ',
    });
    const projectedValid = projector.projectAccount({
      item: validAccount.item,
      plaintext: validAccount.plaintext as never,
      accountId: 'valid-voice',
      activeAccountId: 'valid-voice',
    });
    expect(projectedValid?.properties.voice_allowed_callers).toBe('+15550100100,+15550100101');
    expect(projectedValid?.properties.voice_forward_to).toBe('+15550100100');
    expect(projectedValid?.properties).not.toHaveProperty('auth_token');

    const blankAndInvalidAccount = makeAccount('blank-voice', {
      account_sid: ALPHA_SID,
      auth_token: ALPHA_AUTH_TOKEN,
      voice_allowed_callers: '   ',
      voice_forward_to: 'not-e164',
    });
    const projectedBlank = projector.projectAccount({
      item: blankAndInvalidAccount.item,
      plaintext: blankAndInvalidAccount.plaintext as never,
      accountId: 'blank-voice',
    });
    expect(projectedBlank?.properties).not.toHaveProperty('voice_allowed_callers');
    expect(projectedBlank?.properties).not.toHaveProperty('voice_forward_to');
  });
});
