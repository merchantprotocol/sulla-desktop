// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';

import type { VaultItemPlaintext } from '@sulla/vault-crypto';

import type { BrokerExecuteRequest, BrokerExecuteResponse } from '../../../../../../services/sulla-vault/src/contracts.js';
import { BrokerExecutionService } from '../../../../../../services/sulla-vault/src/localAuthority/BrokerExecutionService.js';
import { BrokerRequestPreparer } from '../../../../../../services/sulla-vault/src/localAuthority/BrokerRequestPreparer.js';
import { IntegrationAccountService } from '../../../../../../services/sulla-vault/src/localAuthority/IntegrationAccountService.js';
import type { LocalAuthorityHost } from '../../../../../../services/sulla-vault/src/localAuthority/LocalAuthorityHost.js';
import type { ItemRow } from '../../../../../../services/sulla-vault/src/localAuthority/LocalAuthorityTypes.js';
import { LocalVaultError } from '../../../../../../services/sulla-vault/src/localAuthority/LocalVaultError.js';
import { OAuthTokenStore } from '../../../../../../services/sulla-vault/src/localAuthority/OAuthTokenStore.js';
import { isNativeOAuthIntegration } from '../../../../../../services/sulla-vault/src/oauthPolicy.js';
import { TrustedIntegrationOrigins } from '../../../../../../services/sulla-vault/src/operationPolicies/TrustedIntegrationOrigins.js';

const USER_ID = '00000000-0000-4000-8000-000000000010';
const DESKTOP_CALLER_ID = 'approval';
const DESKTOP_TOKEN = 'synthetic-desktop-token';
const BROKER_CALLER_ID = 'broker';
const BROKER_TOKEN = 'synthetic-broker-token';
const SYNTHETIC_ACCESS_TOKEN = 'synthetic_birch_access_token_xyz';
const SYNTHETIC_REFRESH_TOKEN = 'synthetic_birch_refresh_token_abc';

interface CapturedUpstreamCall {
  url:     string;
  method:  string;
  headers: Record<string, string>;
  body:    unknown;
}

class SyntheticBirchVaultHost {
  readonly generation = 1;
  readonly profileContext = { profileId: 'synthetic-profile', generation: { value: 1 } };
  readonly oauthRefreshQueues = new Map<string, Promise<void>>();
  readonly approvals = new Map<string, { digest: string; expiresAt: number }>();
  readonly pendingApprovals = new Map<string, number>();
  readonly insertedItems: Array<{
    itemId:         string;
    integrationRef: string;
    policy:         Record<string, unknown>;
    plaintext:      VaultItemPlaintext;
  }> = [];
  readonly auditEvents: Array<{ action: string; itemId: string; label?: string }> = [];
  readonly upstreamCalls: CapturedUpstreamCall[] = [];
  readonly db = {};
  readonly credentialReadCache = {
    getOrLoad: async<T>(_key: string, load: () => Promise<T>) => ({ value: await load(), cacheHit: false }),
    isEnabled: () => false,
  };

  private readonly itemsByRef = new Map<string, { row: ItemRow; plaintext: VaultItemPlaintext }>();
  private readonly itemsById = new Map<string, { row: ItemRow; plaintext: VaultItemPlaintext }>();
  private upstreamBehavior: (call: CapturedUpstreamCall) => Promise<BrokerExecuteResponse> = async() => ({
    status:  200,
    headers: { 'content-type': 'application/json' },
    body:    { ok: true },
  });

  readonly itemRepository = {
    existsByIntegrationRefForOAuth: async([_userId, ref]: unknown[]) => ({
      rowCount: this.itemsByRef.has(String(ref)) ? 1 : 0,
      rows:     [],
    }),
    insertOAuthAccount: async([itemId, userId, ciphertext, encryptedItemKey, policy, integrationRef]: unknown[]) => {
      const parsedCipher = ciphertext as { plaintext: string };
      const plaintext = JSON.parse(parsedCipher.plaintext) as VaultItemPlaintext;
      const row = {
        id:                 String(itemId),
        owner_user_id:      String(userId),
        collection_id:      null,
        ciphertext,
        encrypted_item_key: encryptedItemKey,
        agent_policy:       policy,
        revision:           1,
        integration_ref:    String(integrationRef),
      } as unknown as ItemRow;
      this.insertedItems.push({
        itemId:         String(itemId),
        integrationRef: String(integrationRef),
        policy:         policy as Record<string, unknown>,
        plaintext,
      });
      const entry = { row, plaintext };
      this.itemsByRef.set(String(integrationRef), entry);
      this.itemsById.set(String(itemId), entry);
      return { rowCount: 1, rows: [row] };
    },
    findBrokerCredential: async([_userId, itemId, integrationRef]: unknown[]) => {
      const entry = integrationRef
        ? this.itemsByRef.get(String(integrationRef))
        : itemId
          ? this.itemsById.get(String(itemId))
          : undefined;
      return { rows: entry ? [entry.row] : [] };
    },
    updateOAuthCiphertextIfRevision: async([ciphertext, encryptedItemKey, itemId, revision]: unknown[]) => {
      const entry = this.itemsById.get(String(itemId));
      if (!entry || entry.row.revision !== Number(revision)) {
        return { rowCount: 0, rows: [] };
      }
      const nextRevision = entry.row.revision + 1;
      const parsedCipher = ciphertext as { plaintext: string };
      entry.row.ciphertext = ciphertext as ItemRow['ciphertext'];
      entry.row.encrypted_item_key = encryptedItemKey as ItemRow['encrypted_item_key'];
      entry.row.revision = nextRevision;
      entry.plaintext = JSON.parse(parsedCipher.plaintext) as VaultItemPlaintext;
      return { rowCount: 1, rows: [{ revision: nextRevision }] };
    },
    listIntegrationMetadata: async([_userId, integrationId, accountFilter]: unknown[]) => {
      const prefix = `${ String(integrationId) }/`;
      const rows = [...this.itemsByRef.entries()]
        .filter(([ref]) => ref.startsWith(prefix) && (!accountFilter || ref === `${ prefix }${ String(accountFilter) }`))
        .map(([, entry]) => entry.row);
      return { rows };
    },
  };

  readonly localStore = {
    findActiveAccount: async() => ({ rows: [] }),
  };

  readonly parts: LocalAuthorityHost['parts'];

  constructor() {
    const host = this as unknown as LocalAuthorityHost;
    this.parts = {
      brokerRequests: new BrokerRequestPreparer(host),
      oauthTokens:    new OAuthTokenStore(host),
      upstream:       {
        validateTarget: async(raw: string) => Object.assign(new URL(raw), {
          pinnedAddress:   '93.184.216.34',
          pinnedFamily:    4 as const,
          pinnedAddresses: [{ address: '93.184.216.34', family: 4 as const }],
        }),
        send: async(
          target: URL,
          method: string,
          headers: Record<string, string>,
          body: unknown,
        ): Promise<BrokerExecuteResponse> => {
          const call: CapturedUpstreamCall = { url: target.toString(), method, headers, body };
          this.upstreamCalls.push(call);
          return this.upstreamBehavior(call);
        },
      },
      brokerAudit: {
        audit: async(input: BrokerExecuteRequest, item: ItemRow) => {
          this.auditEvents.push({ action: input.operation, itemId: item.id });
        },
        auditBrokerDenial: async(input: BrokerExecuteRequest, code: string) => {
          this.auditEvents.push({ action: `denied:${ code }:${ input.operation }`, itemId: '' });
        },
      },
    } as unknown as LocalAuthorityHost['parts'];
  }

  setUpstreamBehavior(fn: (call: CapturedUpstreamCall) => Promise<BrokerExecuteResponse>): void {
    this.upstreamBehavior = fn;
  }

  seedBirchOAuthAccount(accountId: string, properties: Record<string, string>): void {
    const integrationRef = `birch/${ accountId }`;
    const policy = {
      mode:              'agents' as const,
      level:             'autofill' as const,
      agents:            [],
      sites:             ['mcp.bir.ch', 'app.bir.ch'],
      expiresAt:         null,
      askFirst:          false,
      allowServerAgents: false,
    };
    const plaintext: VaultItemPlaintext = {
      type:        'apiKey',
      name:        `Birch ${ accountId }`,
      agentPolicy: policy,
      integration: {
        integrationId: 'birch',
        accountId,
        properties:    { ...properties },
      },
    };
    const itemId = `item-${ accountId }`;
    const row = {
      id:                 itemId,
      owner_user_id:      USER_ID,
      collection_id:      null,
      ciphertext:         { version: 1, plaintext: JSON.stringify(plaintext) },
      encrypted_item_key: { version: 1, ciphertext: 'synthetic-key' },
      agent_policy:       policy,
      revision:           1,
      integration_ref:    integrationRef,
    } as unknown as ItemRow;
    const entry = { row, plaintext };
    this.itemsByRef.set(integrationRef, entry);
    this.itemsById.set(itemId, entry);
  }

  getStoredProperties(integrationRef: string): Record<string, string> {
    const entry = this.itemsByRef.get(integrationRef);
    if (!entry) return {};
    const parsed = JSON.parse((entry.row.ciphertext as unknown as { plaintext: string }).plaintext) as VaultItemPlaintext;
    return { ...(parsed.integration?.properties ?? {}) };
  }

  requireKeys() {
    return {
      userId:     USER_ID,
      publicKey:  'synthetic-public-key',
      userKey:    new Uint8Array([1, 2, 3]),
      privateKey: new Uint8Array([4, 5, 6]),
    };
  }

  requireGeneration(generation: number): void {
    if (generation !== this.generation) {
      throw new LocalVaultError('vault_locked', 423, 'Vault generation changed');
    }
  }

  assertProfileCurrent(profileId: string, generation: { value: number }): void {
    if (profileId !== this.profileContext.profileId || generation.value !== this.profileContext.generation.value) {
      throw new LocalVaultError('vault_locked', 423, 'Profile changed');
    }
  }

  requireDesktopIdentity(callerId: string, token: string | undefined): void {
    if (callerId !== DESKTOP_CALLER_ID || token !== DESKTOP_TOKEN) {
      throw new LocalVaultError('invalid_service_identity', 401, 'Desktop identity mismatch');
    }
  }

  requireBrokerIdentity(callerId: string, token: string | undefined): void {
    if (callerId !== BROKER_CALLER_ID || token !== BROKER_TOKEN) {
      throw new LocalVaultError('invalid_service_identity', 401, 'Broker identity mismatch');
    }
  }

  async sealItem(plaintext: string): Promise<{ ciphertext: unknown; encryptedItemKey: unknown }> {
    return {
      ciphertext:       { version: 1, plaintext },
      encryptedItemKey: { version: 1, ciphertext: 'synthetic-key' },
    };
  }

  async openItemText(encrypted: { ciphertext: unknown }): Promise<string> {
    return (encrypted.ciphertext as { plaintext: string }).plaintext;
  }

  async runSecurityOperation<T>(fn: () => Promise<T>): Promise<T> {
    return fn();
  }

  async runTransaction<T>(fn: (client: unknown) => Promise<T>): Promise<T> {
    return fn({});
  }

  async auditHumanAction(_client: unknown, _userId: string, action: string, itemId: string, label?: string): Promise<void> {
    this.auditEvents.push({ action, itemId, label });
  }
}

function makeBirchRevokeRequest(accountId: string, url = 'https://app.bir.ch/oauth/revoke'): BrokerExecuteRequest {
  return {
    claims: {
      sub:              USER_ID,
      agent_id:         'oauth-revoke',
      pod_id:           'desktop-main',
      credential_scope: { integration_id: 'birch', account_id: accountId },
    },
    operation:  'oauth.revoke',
    ref:        { integrationId: 'birch', accountId },
    url,
    method:     'POST',
    headers:    { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
    body:       { client_id: 'synthetic-dcr-client' },
    injections: [{ field: 'access_token', target: 'form', name: 'token', scheme: 'raw' }],
  };
}

describe('Birch Vault Policy, Origin Pinning, and Best-Effort Revocation', () => {
  // Story: Birch is allowed to create first-time Vault OAuth accounts and is pinned strictly to mcp.bir.ch and app.bir.ch
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md / ACCEPTANCE-birch-integration.md (AC-8)
  // Catches: Birch rejected by oauthPolicy or missing trusted origins in Vault Broker policy
  it('allows Birch in native OAuth policy and pins trusted origins strictly to mcp.bir.ch and app.bir.ch', () => {
    expect(isNativeOAuthIntegration('birch')).toBe(true);
    expect(isNativeOAuthIntegration('unknown-untrusted-oauth')).toBe(false);

    const origins = new TrustedIntegrationOrigins();
    const birchOrigins = origins.originsFor('birch');
    expect(birchOrigins).toEqual(['mcp.bir.ch', 'app.bir.ch']);

    // Mutating the returned array must not corrupt the policy table.
    birchOrigins.push('evil.example.com');
    expect(origins.originsFor('birch')).toEqual(['mcp.bir.ch', 'app.bir.ch']);
  });

  // Story: First-time Birch OAuth sign-in creates a Vault account pinned to Birch origins while keeping E9 grok/codex/openai parity
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md / ACCEPTANCE-birch-integration.md (AC-8)
  // Catches: Birch OAuth accounts created with unpinned sites: [] or breaking E9 non-pinned defaults for grok/codex/openai
  it('pins sites on Birch ensureOAuthAccount while preserving empty sites for grok, codex, and openai', async() => {
    const host = new SyntheticBirchVaultHost();
    const accountService = new IntegrationAccountService(host as unknown as LocalAuthorityHost);

    await accountService.ensureOAuthAccount(DESKTOP_CALLER_ID, DESKTOP_TOKEN, 'birch', {
      accountId: 'org-acme',
      label:     'Acme Paid Ads',
    });
    for (const nonPinned of ['grok', 'codex', 'openai'] as const) {
      await accountService.ensureOAuthAccount(DESKTOP_CALLER_ID, DESKTOP_TOKEN, nonPinned, {
        accountId: 'main',
      });
    }

    const birchInsert = host.insertedItems.find(item => item.integrationRef === 'birch/org-acme');
    expect(birchInsert).toBeDefined();
    expect(birchInsert?.policy.sites).toEqual(['mcp.bir.ch', 'app.bir.ch']);
    expect(birchInsert?.policy.mode).toBe('agents');
    expect(birchInsert?.policy.level).toBe('autofill');
    expect(birchInsert?.policy.askFirst).toBe(false);
    expect(birchInsert?.plaintext.integration?.properties.account_label).toBe('Acme Paid Ads');

    for (const nonPinned of ['grok', 'codex', 'openai'] as const) {
      const insert = host.insertedItems.find(item => item.integrationRef === `${ nonPinned }/main`);
      expect(insert?.policy.sites).toEqual([]);
    }

    await expect(
      accountService.ensureOAuthAccount(DESKTOP_CALLER_ID, DESKTOP_TOKEN, 'not_a_native_oauth', {
        accountId: 'default',
      }),
    ).rejects.toMatchObject({ code: 'policy_denied', status: 403 });
  });

  // Story: Vault Broker allows Birch credentials only to mcp.bir.ch and app.bir.ch and blocks exfiltration to arbitrary hosts
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md / ACCEPTANCE-birch-integration.md (AC-8)
  // Catches: Birch access_token being injected into requests targeting untrusted hosts or caller-supplied Authorization surviving injection
  it('injects access_token Bearer for mcp.bir.ch and denies Birch credential egress to untrusted hosts', async() => {
    const host = new SyntheticBirchVaultHost();
    host.seedBirchOAuthAccount('org-alpha', {
      access_token:  SYNTHETIC_ACCESS_TOKEN,
      refresh_token: SYNTHETIC_REFRESH_TOKEN,
      token_type:    'Bearer',
    });
    const preparer = host.parts.brokerRequests;

    const preparedMcp = await preparer.prepareBrokerRequest(
      {
        claims: {
          sub:              USER_ID,
          agent_id:         'birch-agent',
          pod_id:           'pod-1',
          credential_scope: { integration_id: 'birch', account_id: 'org-alpha' },
        },
        operation:  'birch.mcp',
        ref:        { integrationId: 'birch', accountId: 'org-alpha' },
        url:        'https://mcp.bir.ch/mcp',
        method:     'POST',
        headers:    {
          accept:        'application/json, text/event-stream',
          Authorization: 'Bearer spoofed-caller-token',
        },
        body:       { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
        injections: [{ field: 'access_token', target: 'header', name: 'authorization', scheme: 'Bearer' }],
      },
      BROKER_CALLER_ID,
      BROKER_TOKEN,
    );

    expect(preparedMcp.target.hostname).toBe('mcp.bir.ch');
    expect(preparedMcp.headers.authorization).toBe(`Bearer ${ SYNTHETIC_ACCESS_TOKEN }`);
    expect(preparedMcp.headers.Authorization).toBeUndefined();

    for (const evilUrl of [
      'https://evil.example.com/mcp',
      'https://mcp.bir.ch.evil.com/mcp',
    ]) {
      await expect(
        preparer.prepareBrokerRequest(
          {
            claims: {
              sub:              USER_ID,
              agent_id:         'birch-agent',
              pod_id:           'pod-1',
              credential_scope: { integration_id: 'birch', account_id: 'org-alpha' },
            },
            operation:  'birch.mcp',
            ref:        { integrationId: 'birch', accountId: 'org-alpha' },
            url:        evilUrl,
            method:     'POST',
            headers:    { accept: 'application/json' },
            injections: [{ field: 'access_token', target: 'header', name: 'authorization', scheme: 'Bearer' }],
          },
          BROKER_CALLER_ID,
          BROKER_TOKEN,
        ),
      ).rejects.toMatchObject({ code: 'policy_denied', status: 403 });
    }

    // Even OAuth operations on a Birch account cannot egress to non-Birch origins.
    await expect(
      preparer.prepareBrokerRequest(
        makeBirchRevokeRequest('org-alpha', 'https://evil.example.com/oauth/revoke'),
        BROKER_CALLER_ID,
        BROKER_TOKEN,
      ),
    ).rejects.toMatchObject({ code: 'policy_denied', status: 403 });
  });

  // Story: Disconnecting Birch clears local Vault OAuth tokens on upstream 200 and preserves non-token metadata
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md / ACCEPTANCE-birch-integration.md (AC-7)
  // Catches: oauth.revoke leaving access_token or refresh_token persisted in Vault after a successful upstream revoke
  it('clears Birch OAuth tokens in Vault on upstream 200 revoke while keeping account_label', async() => {
    const host = new SyntheticBirchVaultHost();
    host.seedBirchOAuthAccount('org-alpha', {
      account_label:   'Acme Ads',
      oauth_client_id: 'synthetic-dcr-client',
      access_token:    SYNTHETIC_ACCESS_TOKEN,
      refresh_token:   SYNTHETIC_REFRESH_TOKEN,
      expires_in:      '3600',
      expires_at:      String(Date.now() + 3600_000),
      scope:           'mcp_read mcp_write',
      token_type:      'Bearer',
    });
    host.setUpstreamBehavior(async() => ({
      status:  200,
      headers: { 'content-type': 'application/json' },
      body:    {},
    }));

    const brokerService = new BrokerExecutionService(host as unknown as LocalAuthorityHost);
    const response = await brokerService.execute(makeBirchRevokeRequest('org-alpha'), BROKER_CALLER_ID, BROKER_TOKEN);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ revoked: true });
    expect(host.upstreamCalls).toHaveLength(1);
    const sentBody = host.upstreamCalls[0].body as URLSearchParams;
    expect(sentBody.get('token')).toBe(SYNTHETIC_ACCESS_TOKEN);
    expect(sentBody.get('client_id')).toBe('synthetic-dcr-client');

    const remaining = host.getStoredProperties('birch/org-alpha');
    expect(remaining.access_token).toBeUndefined();
    expect(remaining.refresh_token).toBeUndefined();
    expect(remaining.expires_at).toBeUndefined();
    expect(remaining.token_type).toBeUndefined();
    expect(remaining.account_label).toBe('Acme Ads');
    expect(host.auditEvents.some(e => e.action === 'oauth.revoke')).toBe(true);
  });

  // Story: Disconnecting Birch still clears local Vault tokens even when Birch /oauth/revoke returns 403, 5xx, or times out
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md / ACCEPTANCE-birch-integration.md (AC-7)
  // Catches: upstream RFC 7009 revoke failures leaving Jonathon unable to disconnect a Birch account locally
  it.each([
    {
      label:          'upstream HTTP 403',
      behavior:       async(): Promise<BrokerExecuteResponse> => ({ status: 403, headers: {}, body: { error: 'access_denied' } }),
      expectedBody:   { revoked: true, upstreamRevoked: false, upstreamStatus: 403 },
    },
    {
      label:          'upstream HTTP 503',
      behavior:       async(): Promise<BrokerExecuteResponse> => ({ status: 503, headers: {}, body: { error: 'unavailable' } }),
      expectedBody:   { revoked: true, upstreamRevoked: false, upstreamStatus: 503 },
    },
    {
      label:          'upstream timeout error',
      behavior:       async(): Promise<BrokerExecuteResponse> => {
        throw new LocalVaultError('upstream_timeout', 504, 'Birch revoke timed out');
      },
      expectedBody:   { revoked: true, upstreamRevoked: false },
    },
    {
      label:          'upstream network unavailable error',
      behavior:       async(): Promise<BrokerExecuteResponse> => {
        throw new LocalVaultError('upstream_unavailable', 502, 'Birch revoke unreachable');
      },
      expectedBody:   { revoked: true, upstreamRevoked: false },
    },
  ])('guarantees local Vault token clearing during best-effort revoke on $label', async({ behavior, expectedBody }) => {
    const host = new SyntheticBirchVaultHost();
    host.seedBirchOAuthAccount('org-resilient', {
      account_label: 'Resilient Org',
      access_token:  SYNTHETIC_ACCESS_TOKEN,
      refresh_token: SYNTHETIC_REFRESH_TOKEN,
      token_type:    'Bearer',
    });
    host.setUpstreamBehavior(behavior);

    const brokerService = new BrokerExecutionService(host as unknown as LocalAuthorityHost);
    const response = await brokerService.execute(makeBirchRevokeRequest('org-resilient'), BROKER_CALLER_ID, BROKER_TOKEN);

    expect(response.status).toBe(200);
    expect(response.body).toEqual(expectedBody);

    const remaining = host.getStoredProperties('birch/org-resilient');
    expect(remaining.access_token).toBeUndefined();
    expect(remaining.refresh_token).toBeUndefined();
    expect(remaining.token_type).toBeUndefined();
    expect(remaining.account_label).toBe('Resilient Org');
  });

  // Story: Non-upstream Vault errors (like vault_locked) abort oauth.revoke instead of silently pretending revocation succeeded
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md / ACCEPTANCE-birch-integration.md (AC-7)
  // Catches: best-effort revoke swallowing local Vault security/custody failures
  it('propagates non-upstream LocalVaultError during oauth.revoke without mutating stored tokens', async() => {
    const host = new SyntheticBirchVaultHost();
    host.seedBirchOAuthAccount('org-locked', {
      access_token:  SYNTHETIC_ACCESS_TOKEN,
      refresh_token: SYNTHETIC_REFRESH_TOKEN,
    });
    host.setUpstreamBehavior(async() => {
      throw new LocalVaultError('vault_locked', 423, 'Vault locked mid-operation');
    });

    const brokerService = new BrokerExecutionService(host as unknown as LocalAuthorityHost);
    await expect(
      brokerService.execute(makeBirchRevokeRequest('org-locked'), BROKER_CALLER_ID, BROKER_TOKEN),
    ).rejects.toMatchObject({ code: 'vault_locked', status: 423 });

    expect(host.getStoredProperties('birch/org-locked').access_token).toBe(SYNTHETIC_ACCESS_TOKEN);
  });
});
