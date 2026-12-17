// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  credentialIntegrationForTool,
  scopeToolExecutionContext as scopeCatalogToolExecutionContext,
  type CatalogTool,
} from '../../../../../../services/sulla-tools/src/catalog';
import {
  BirchAccountResolver,
  type BirchIntegrationAccountPort,
} from '../../../integrations/birch/BirchAccountResolver';
import { getIntegrationService, type IntegrationAccount } from '../../../services/IntegrationService';
import {
  BirchExecutionContextScopeError,
  BirchExecutionContextScoper,
} from '../../../tools/birch/BirchExecutionContextScoper';
import { scopeToolExecutionContextToAccount } from '../../../tools/credentialScope';
import type { ToolExecutionContext } from '../../../tools/executionContext';

vi.mock('../../../services/IntegrationService', () => ({
  getIntegrationService: vi.fn(),
}));
vi.mock('../../../../vault-broker', () => ({
  configuredVaultBrokerProvider: { requireConfiguredCredentialBroker: vi.fn() },
}));

function baseContext(overrides: Partial<ToolExecutionContext> = {}): ToolExecutionContext {
  return {
    v:          1,
    iss:        'sulla-desktop',
    aud:        'sulla-tools',
    sub:        'agent-birch-scope',
    agent_id:   'agent-birch-scope',
    pod_id:     'pod-1',
    thread_id:  'thread-birch-scope',
    request_id: 'req-birch-scope',
    scopes:     ['tools:execute'],
    iat:        1_700_000_000,
    exp:        1_700_003_600,
    jti:        'jti-birch-scope',
    ...overrides,
  };
}

function makeBirchTool(name: string, operationTypes: string[] = ['read']): CatalogTool {
  return {
    name,
    category:        'birch',
    description:     `Birch tool ${ name }`,
    schemaDef:       {},
    executionTarget: 'desktop-local',
    operationTypes,
  };
}

function makeIntegrationAccounts(): IntegrationAccount[] {
  return [
    {
      integration_id: 'birch',
      account_id:     'org-alpha',
      label:          'Alpha Org',
      active:         true,
      connected:      true,
    },
    {
      integration_id: 'birch',
      account_id:     'org-beta',
      label:          'Beta Org',
      active:         false,
      connected:      true,
    },
    {
      integration_id: 'birch',
      account_id:     'org-disconnected',
      label:          'Disconnected Org',
      active:         false,
      connected:      false,
    },
  ];
}

describe('Birch multi-account credential scoping (sulla-tools catalog)', () => {
  let getAccountsMock: ReturnType<typeof vi.fn<BirchIntegrationAccountPort['getAccounts']>>;
  let getActiveAccountIdMock: ReturnType<typeof vi.fn<BirchIntegrationAccountPort['getActiveAccountId']>>;
  let setActiveAccountMock: ReturnType<typeof vi.fn<() => Promise<void>>>;

  beforeEach(() => {
    vi.clearAllMocks();
    getAccountsMock = vi.fn<BirchIntegrationAccountPort['getAccounts']>(async() => makeIntegrationAccounts());
    getActiveAccountIdMock = vi.fn<BirchIntegrationAccountPort['getActiveAccountId']>(async() => 'org-alpha');
    setActiveAccountMock = vi.fn<() => Promise<void>>(async() => {
      throw new Error('Credential scoping must remain strictly read-only');
    });

    vi.mocked(getIntegrationService).mockReturnValue({
      getAccounts:        getAccountsMock,
      getActiveAccountId: getActiveAccountIdMock,
      setActiveAccount:   setActiveAccountMock,
    } as unknown as ReturnType<typeof getIntegrationService>);
  });

  // Story: birch_list_accounts stays metadata-only in sulla-tools so agents can inspect configured orgs without needing credential scope
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md & ACCEPTANCE-birch-integration.md (AC-3)
  // Catches: sulla-tools requiring a Birch credential scope for birch_list_accounts or mutating context on metadata listing
  it('skips credential scoping for birch_list_accounts and requires birch integration for status, list_tools, and call', async() => {
    const listTool = makeBirchTool('birch_list_accounts');
    expect(credentialIntegrationForTool(listTool, {})).toBeUndefined();
    expect(credentialIntegrationForTool(makeBirchTool('list_accounts'), {})).toBeUndefined();
    expect(credentialIntegrationForTool(makeBirchTool('birch_status'), {})).toBe('birch');
    expect(credentialIntegrationForTool(makeBirchTool('birch_list_tools'), {})).toBe('birch');
    expect(credentialIntegrationForTool(makeBirchTool('birch_call', ['execute']), {})).toBe('birch');

    const ctx = baseContext();
    const scoped = await scopeCatalogToolExecutionContext(ctx, listTool, {});
    expect(scoped).toBe(ctx);
    expect(scoped.credential_scope).toBeUndefined();
    expect(getAccountsMock).not.toHaveBeenCalled();
    expect(getActiveAccountIdMock).not.toHaveBeenCalled();
  });

  // Story: sulla-tools binds explicit trimmed account_id or active Birch account read-only without changing the active account
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md & ACCEPTANCE-birch-integration.md (AC-3)
  // Catches: explicit account_id ignored, whitespace not trimmed, active account mutated, or default call not binding active account
  it('binds explicit trimmed account_id or active account read-only in sulla-tools catalog', async() => {
    const callTool = makeBirchTool('birch_call', ['execute']);
    const statusTool = makeBirchTool('birch_status');

    const explicitScoped = await scopeCatalogToolExecutionContext(
      baseContext(),
      callTool,
      { tool: 'list_campaigns', account_id: '  org-beta  ' },
    );
    expect(explicitScoped.credential_scope).toEqual({
      integration_id: 'birch',
      account_id:     'org-beta',
    });

    const activeScoped = await scopeCatalogToolExecutionContext(baseContext(), statusTool, {});
    expect(activeScoped.credential_scope).toEqual({
      integration_id: 'birch',
      account_id:     'org-alpha',
    });
    expect(getActiveAccountIdMock).toHaveBeenLastCalledWith('birch', { strict: true });

    const nullAccountScoped = await scopeCatalogToolExecutionContext(baseContext(), statusTool, { account_id: null });
    expect(nullAccountScoped.credential_scope).toEqual({
      integration_id: 'birch',
      account_id:     'org-alpha',
    });
    expect(getActiveAccountIdMock).toHaveBeenLastCalledWith('birch', { strict: true });

    expect(setActiveAccountMock).not.toHaveBeenCalled();
  });

  // Story: A verified credential scope for one Birch org or another integration can never be re-pointed to a different Birch org
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md & ACCEPTANCE-birch-integration.md (AC-3)
  // Catches: cross-account or cross-integration credential scope escalation slipping through sulla-tools
  it('fails closed on Verified credential scope mismatch in sulla-tools catalog', async() => {
    const callTool = makeBirchTool('birch_call', ['execute']);

    const orgACtx = baseContext({
      credential_scope: { integration_id: 'birch', account_id: 'org-alpha' },
    });
    await expect(
      scopeCatalogToolExecutionContext(orgACtx, callTool, { tool: 'list_campaigns', account_id: 'org-beta' }),
    ).rejects.toThrow(/Verified credential scope does not match/i);

    const githubCtx = baseContext({
      credential_scope: { integration_id: 'github', account_id: 'org-alpha' },
    });
    await expect(
      scopeCatalogToolExecutionContext(githubCtx, callTool, { tool: 'list_campaigns', account_id: 'org-alpha' }),
    ).rejects.toThrow(/Verified credential scope does not match/i);

    // When active account differs from pre-bound scope on an omitted account_id call, also fail closed.
    getActiveAccountIdMock.mockResolvedValueOnce('org-beta');
    await expect(
      scopeCatalogToolExecutionContext(orgACtx, makeBirchTool('birch_status'), {}),
    ).rejects.toThrow(/Verified credential scope does not match/i);

    // Matching existing scope passes through cleanly.
    const matching = await scopeCatalogToolExecutionContext(orgACtx, callTool, {
      tool:       'list_campaigns',
      account_id: 'org-alpha',
    });
    expect(matching.credential_scope).toEqual({ integration_id: 'birch', account_id: 'org-alpha' });
  });

  // Story: Missing, unknown, zero-account, or malformed account_id passes through unscoped in sulla-tools so Birch tools return structured JSON errors
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md & ACCEPTANCE-birch-integration.md (AC-3, AC-9)
  // Catches: opaque 403/500 errors replacing structured Birch validation and reconnect errors when accounts are missing or unknown
  it('passes through unscoped for unknown account, zero accounts, or blank/non-string account_id in sulla-tools catalog', async() => {
    const statusTool = makeBirchTool('birch_status');
    const ctx = baseContext();

    // Unknown explicit account_id
    const unknownScoped = await scopeCatalogToolExecutionContext(ctx, statusTool, { account_id: 'org-nonexistent' });
    expect(unknownScoped).toBe(ctx);
    expect(unknownScoped.credential_scope).toBeUndefined();

    // Blank / non-string account_id
    for (const badArgs of [{ account_id: '' }, { account_id: '   ' }, { account_id: 123 }]) {
      const res = await scopeCatalogToolExecutionContext(ctx, statusTool, badArgs);
      expect(res).toBe(ctx);
      expect(res.credential_scope).toBeUndefined();
    }

    // Zero configured Birch accounts (no active account under strict: true)
    getAccountsMock.mockResolvedValueOnce([]);
    getActiveAccountIdMock.mockRejectedValueOnce(new Error('No active birch account'));
    const emptyScoped = await scopeCatalogToolExecutionContext(ctx, statusTool, {});
    expect(emptyScoped).toBe(ctx);
    expect(emptyScoped.credential_scope).toBeUndefined();
    expect(getActiveAccountIdMock).toHaveBeenLastCalledWith('birch', { strict: true });

    // Strict active account check rejects disconnected default account -> pass through unscoped for structured tool error
    getActiveAccountIdMock.mockRejectedValueOnce(new Error('Active birch account is not connected'));
    const strictRejectedScoped = await scopeCatalogToolExecutionContext(ctx, statusTool, {});
    expect(strictRejectedScoped).toBe(ctx);
    expect(strictRejectedScoped.credential_scope).toBeUndefined();
    expect(getActiveAccountIdMock).toHaveBeenLastCalledWith('birch', { strict: true });
  });
});

describe('BirchExecutionContextScoper (Desktop /v1/tools and /internal/desktop-executor)', () => {
  let accounts: IntegrationAccount[];
  let activeAccountId: string | null;
  let accountPort: {
    getAccounts: ReturnType<typeof vi.fn<BirchIntegrationAccountPort['getAccounts']>>;
    getActiveAccountId: ReturnType<typeof vi.fn<BirchIntegrationAccountPort['getActiveAccountId']>>;
    setActiveAccount: ReturnType<typeof vi.fn<() => Promise<void>>>;
  };
  let scoper: BirchExecutionContextScoper;

  beforeEach(() => {
    vi.clearAllMocks();
    accounts = makeIntegrationAccounts();
    activeAccountId = 'org-alpha';

    accountPort = {
      getAccounts:        vi.fn<BirchIntegrationAccountPort['getAccounts']>(async() => accounts.map(account => ({ ...account }))),
      getActiveAccountId: vi.fn<BirchIntegrationAccountPort['getActiveAccountId']>(async() => {
        if (!activeAccountId) throw new Error('No active birch account');
        return activeAccountId;
      }),
      setActiveAccount: vi.fn<() => Promise<void>>(async() => {
        throw new Error('BirchExecutionContextScoper must never mutate active account');
      }),
    };

    vi.mocked(getIntegrationService).mockReturnValue({
      getAccounts:        accountPort.getAccounts,
      getActiveAccountId: accountPort.getActiveAccountId,
      setActiveAccount:   accountPort.setActiveAccount,
    } as unknown as ReturnType<typeof getIntegrationService>);

    scoper = new BirchExecutionContextScoper(
      new BirchAccountResolver(accountPort),
      scopeToolExecutionContextToAccount,
    );
  });

  // Story: Desktop tool endpoints skip scoping for birch_list_accounts and reject missing executionContext on authenticated Birch tools
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md & ACCEPTANCE-birch-integration.md (AC-3, AC-9)
  // Catches: birch_list_accounts failing without executionContext or authenticated Birch tools running without verified executionContext
  it('skips scoping for birch_list_accounts and throws 403 when executionContext is missing on authenticated Birch tools', async() => {
    expect(scoper.requiresScopedContext('birch_list_accounts')).toBe(false);
    expect(scoper.requiresScopedContext('list_accounts')).toBe(false);
    expect(scoper.requiresScopedContext('birch_status')).toBe(true);
    expect(scoper.requiresScopedContext('status')).toBe(true);
    expect(scoper.requiresScopedContext('birch_list_tools')).toBe(true);
    expect(scoper.requiresScopedContext('birch_call')).toBe(true);

    expect(await scoper.scope('birch_list_accounts', {}, undefined)).toBeUndefined();
    expect(await scoper.scope('list_accounts', {}, undefined)).toBeUndefined();
    expect(accountPort.getAccounts).not.toHaveBeenCalled();

    for (const toolName of ['birch_status', 'birch_list_tools', 'birch_call', 'call']) {
      await expect(scoper.scope(toolName, {}, undefined)).rejects.toMatchObject({
        name:       'BirchExecutionContextScopeError',
        statusCode: 403,
      });
    }
  });

  // Story: Desktop tool endpoints bind explicit trimmed account_id or active Birch account read-only without changing active account
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md & ACCEPTANCE-birch-integration.md (AC-3)
  // Catches: explicit account_id not scoped, whitespace padding breaking scoping, or active account pointer being mutated
  it('binds explicit trimmed account_id or active account read-only without mutating active account', async() => {
    const explicitScoped = await scoper.scope(
      'birch_call',
      { tool: 'update_campaign_budget', account_id: '  org-beta  ' },
      baseContext(),
    );
    expect(explicitScoped?.credential_scope).toEqual({
      integration_id: 'birch',
      account_id:     'org-beta',
    });

    const activeScoped = await scoper.scope('birch_status', {}, baseContext());
    expect(activeScoped?.credential_scope).toEqual({
      integration_id: 'birch',
      account_id:     'org-alpha',
    });

    const nullScoped = await scoper.scope('birch_list_tools', { account_id: null }, baseContext());
    expect(nullScoped?.credential_scope).toEqual({
      integration_id: 'birch',
      account_id:     'org-alpha',
    });

    expect(accountPort.setActiveAccount).not.toHaveBeenCalled();
  });

  // Story: Desktop tool endpoints fail closed with 403 when an incoming verified credential scope does not match the target Birch account
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md & ACCEPTANCE-birch-integration.md (AC-3)
  // Catches: cross-account or cross-integration scope mismatch being silently overwritten or allowed through
  it('fails closed with 403 BirchExecutionContextScopeError on scope mismatch', async() => {
    const orgACtx = baseContext({
      credential_scope: { integration_id: 'birch', account_id: 'org-alpha' },
    });

    try {
      await scoper.scope('birch_call', { tool: 'list_campaigns', account_id: 'org-beta' }, orgACtx);
      expect.unreachable('Expected cross-account scope mismatch to fail closed');
    } catch (error) {
      expect(error).toBeInstanceOf(BirchExecutionContextScopeError);
      expect((error as BirchExecutionContextScopeError).statusCode).toBe(403);
      expect((error as Error).message).toMatch(/Verified credential scope does not match/i);
    }

    const slackCtx = baseContext({
      credential_scope: { integration_id: 'slack', account_id: 'org-alpha' },
    });
    try {
      await scoper.scope('birch_status', {}, slackCtx);
      expect.unreachable('Expected cross-integration scope mismatch to fail closed');
    } catch (error) {
      expect(error).toBeInstanceOf(BirchExecutionContextScopeError);
      expect((error as BirchExecutionContextScopeError).statusCode).toBe(403);
      expect((error as Error).message).toMatch(/Verified credential scope does not match/i);
    }
  });

  // Story: Zero, unknown, disconnected, or invalid account_id passes through unscoped on Desktop endpoints so Birch tools emit structured JSON errors
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md & ACCEPTANCE-birch-integration.md (AC-3, AC-9)
  // Catches: opaque 403 errors hiding actionable unknown_account, account_disconnected, invalid_account_id, or no_connected_accounts responses
  it('leaves context unscoped for zero, unknown, disconnected, blank, or non-string account_id while failing closed on unexpected Vault errors', async() => {
    const ctx = baseContext();

    // Unknown explicit account_id
    expect(await scoper.scope('birch_status', { account_id: 'org-missing' }, ctx)).toBe(ctx);

    // Disconnected explicit account_id
    expect(await scoper.scope('birch_status', { account_id: 'org-disconnected' }, ctx)).toBe(ctx);

    // Blank / non-string account_id
    expect(await scoper.scope('birch_call', { account_id: '   ' }, ctx)).toBe(ctx);
    expect(await scoper.scope('birch_call', { account_id: 999 }, ctx)).toBe(ctx);

    // Zero configured accounts
    accounts = [];
    activeAccountId = null;
    expect(await scoper.scope('birch_status', {}, ctx)).toBe(ctx);

    // Unexpected resolver / Vault transport error must still fail closed with 403.
    accountPort.getAccounts.mockRejectedValueOnce(new Error('Vault daemon unreachable'));
    await expect(scoper.scope('birch_status', {}, ctx)).rejects.toMatchObject({
      name:       'BirchExecutionContextScopeError',
      statusCode: 403,
    });
  });
});
