// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => {
  const app = { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false, on: vi.fn(), once: vi.fn() };
  const ipcMain = { handle: vi.fn(), on: vi.fn(), removeHandler: vi.fn() };
  const BrowserWindow = { getAllWindows: () => [] };
  const shell = { openExternal: vi.fn() };
  const safeStorage = { isEncryptionAvailable: () => false };
  const session = { defaultSession: {} };
  const webContents = { getAllWebContents: () => [] };
  return {
    default: { app, ipcMain, BrowserWindow, shell, safeStorage, session, webContents },
    app,
    ipcMain,
    BrowserWindow,
    shell,
    safeStorage,
    session,
    webContents,
  };
});

import {
  BirchAccountResolver,
  BirchAuthTransport,
  BirchErrorSanitizer,
  BirchMcpClient,
  BirchSessionStore,
  type BirchBrokerPort,
  type BirchIntegrationAccountPort,
  type BirchMcpTool,
  type BirchOAuthRefreshPort,
} from '../../../integrations/birch/index';
import type { IntegrationAccount } from '../../../services/IntegrationService';
import { ToolInputValidationError } from '../../../tools/base';
import { BirchCallWorker } from '../../../tools/birch/BirchCallWorker';
import { BirchListAccountsWorker } from '../../../tools/birch/BirchListAccountsWorker';
import { BirchListToolsWorker } from '../../../tools/birch/BirchListToolsWorker';
import { BirchStatusWorker } from '../../../tools/birch/BirchStatusWorker';
import type { BirchToolClientProvider } from '../../../tools/birch/BirchToolBase';
import type { ToolExecutionContext } from '../../../tools/executionContext';
import { toolDecisionPort, type ToolDecisionPort } from '../../../tools/toolDecisionPort';
import type { BrokerExecuteRequest } from '../../../../vault-broker';

interface RecordedToolCall {
  accountId: string;
  tool: string;
  arguments: Record<string, unknown>;
}

function makeExecutionContext(overrides: Partial<ToolExecutionContext> = {}): ToolExecutionContext {
  return {
    v:          1,
    iss:        'sulla-desktop',
    aud:        'sulla-tools',
    sub:        'agent-birch-test',
    agent_id:   'agent-birch-test',
    pod_id:     'pod-1',
    thread_id:  'thread-birch-1',
    request_id: 'req-birch-1',
    scopes:     ['tools:execute'],
    iat:        1_700_000_000,
    exp:        1_700_003_600,
    jti:        'jti-birch-1',
    ...overrides,
  };
}

function makeAccount(
  accountId: string,
  options: { label?: string; connected?: boolean; active?: boolean } = {},
): IntegrationAccount {
  return {
    integration_id: 'birch',
    account_id:     accountId,
    label:          options.label ?? accountId,
    connected:      options.connected ?? true,
    active:         options.active ?? false,
  };
}

interface FakeBirchHarness {
  accounts: IntegrationAccount[];
  activeAccountId: string | null;
  toolsByAccount: Map<string, BirchMcpTool[]>;
  recordedCalls: RecordedToolCall[];
  toolsListFetchesByAccount: Map<string, number>;
  accountPort: {
    getAccounts: ReturnType<typeof vi.fn<BirchIntegrationAccountPort['getAccounts']>>;
    getActiveAccountId: ReturnType<typeof vi.fn<BirchIntegrationAccountPort['getActiveAccountId']>>;
    setActiveAccount: ReturnType<typeof vi.fn<() => Promise<void>>>;
  };
  brokerErrorOverride: ((accountId: string, method: string) => Response | Error | null) | null;
  callResultOverride: ((accountId: string, tool: string, args: Record<string, unknown>) => Record<string, unknown> | null) | null;
  client: BirchMcpClient;
  provider: BirchToolClientProvider;
}

function createBirchHarness(initialAccounts: IntegrationAccount[], initialActiveId: string | null): FakeBirchHarness {
  const harness: FakeBirchHarness = {
    accounts:                  initialAccounts,
    activeAccountId:           initialActiveId,
    toolsByAccount:            new Map<string, BirchMcpTool[]>([
      [
        'org-alpha',
        [
          {
            name:        'list_campaigns',
            description: 'List Meta and Google ad campaigns for Alpha Org',
            inputSchema: { type: 'object', properties: { status: { type: 'string' } } },
          },
          {
            name:        'update_campaign_budget',
            description: 'Update live daily budget for a campaign',
            inputSchema: { type: 'object', properties: { campaign_id: { type: 'string' }, daily_budget_cents: { type: 'number' } } },
          },
          {
            name:        'list_automation_rules',
            description: 'List automated bidding and pause rules',
            inputSchema: { type: 'object', properties: {} },
          },
        ],
      ],
      [
        'org-beta',
        [
          {
            name:        'list_tiktok_launches',
            description: 'List TikTok ad launches for Beta Org',
            inputSchema: { type: 'object', properties: {} },
          },
          {
            name:        'pause_ad_set',
            description: 'Pause a live ad set immediately',
            inputSchema: { type: 'object', properties: { ad_set_id: { type: 'string' } } },
          },
        ],
      ],
    ]),
    recordedCalls:             [],
    toolsListFetchesByAccount: new Map<string, number>(),
    accountPort:               null as unknown as FakeBirchHarness['accountPort'],
    brokerErrorOverride:       null,
    callResultOverride:        null,
    client:                    null as unknown as BirchMcpClient,
    provider:                  null as unknown as BirchToolClientProvider,
  };

  harness.accountPort = {
    getAccounts:        vi.fn<BirchIntegrationAccountPort['getAccounts']>(async() => harness.accounts.map(account => ({ ...account }))),
    getActiveAccountId: vi.fn<BirchIntegrationAccountPort['getActiveAccountId']>(async() => {
      if (!harness.activeAccountId) {
        throw new Error('No active birch account');
      }
      return harness.activeAccountId;
    }),
    setActiveAccount: vi.fn<() => Promise<void>>(async() => {
      throw new Error('Birch CLI tools must never mutate the active account pointer');
    }),
  };

  const sessionStore = new BirchSessionStore();
  const sanitizer = new BirchErrorSanitizer();

  const brokerPort: BirchBrokerPort = {
    requestFor(ctx, request) {
      return {
        ...request,
        claims: {
          sub:    ctx.sub,
          aud:    ctx.aud,
          iss:    ctx.iss,
          jti:    ctx.jti,
          iat:    ctx.iat,
          exp:    ctx.exp,
          scopes: ctx.scopes,
          ...(ctx.credential_scope ? { credential_scope: ctx.credential_scope } : {}),
        },
      } as unknown as BrokerExecuteRequest;
    },
    async executeStream(request) {
      const accountId = ('accountId' in request.ref && request.ref.accountId) ? request.ref.accountId : 'unknown';
      const body = (request.body ?? {}) as { id?: number | string; method?: string; params?: Record<string, unknown> };
      const method = body.method ?? '';

      if (harness.brokerErrorOverride) {
        const override = harness.brokerErrorOverride(accountId, method);
        if (override instanceof Error) throw override;
        if (override instanceof Response) return override;
      }

      if (method === 'initialize') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id:      body.id,
            result:  { protocolVersion: BirchMcpClient.PROTOCOL_VERSION, capabilities: {} },
          }),
          {
            status:  200,
            headers: {
              'content-type':         'application/json',
              'mcp-session-id':       `sess-${ accountId }`,
              'mcp-protocol-version': BirchMcpClient.PROTOCOL_VERSION,
            },
          },
        );
      }

      if (method === 'notifications/initialized') {
        return new Response(null, { status: 202 });
      }

      if (method === 'tools/list') {
        harness.toolsListFetchesByAccount.set(
          accountId,
          (harness.toolsListFetchesByAccount.get(accountId) ?? 0) + 1,
        );
        const tools = harness.toolsByAccount.get(accountId) ?? [];
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id:      body.id,
            result:  { tools },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (method === 'tools/call') {
        const toolName = String(body.params?.name ?? '');
        const toolArgs = (body.params?.arguments ?? {}) as Record<string, unknown>;
        harness.recordedCalls.push({ accountId, tool: toolName, arguments: toolArgs });

        const customResult = harness.callResultOverride?.(accountId, toolName, toolArgs);
        const resultPayload = customResult ?? {
          content:           [{ type: 'text', text: `${ accountId }:${ toolName }:ok` }],
          structuredContent: { account_id: accountId, tool: toolName, echoed_args: toolArgs },
          isError:           false,
        };

        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id:      body.id,
            result:  resultPayload,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'Method not found' } }), {
        status:  200,
        headers: { 'content-type': 'application/json' },
      });
    },
  };

  const oauthRefreshPort: BirchOAuthRefreshPort = {
    ensureVaultTokenFresh: vi.fn(async() => {}),
    forceVaultRefresh:     vi.fn(async() => false),
  };

  const accountResolver = new BirchAccountResolver(harness.accountPort, sanitizer);
  const transport = new BirchAuthTransport(brokerPort, oauthRefreshPort, sessionStore, sanitizer);
  harness.client = new BirchMcpClient({
    accountResolver,
    sessionStore,
    transport,
    sanitizer,
  });
  harness.provider = { getClient: () => harness.client };

  return harness;
}

function parseToolPayload(result: { result?: unknown }): Record<string, unknown> {
  return JSON.parse(String(result.result ?? '{}')) as Record<string, unknown>;
}

describe('Birch CLI tools (sulla birch/*)', () => {
  let previousDecisionPort: ToolDecisionPort;
  let decisionRequestSpy: ReturnType<typeof vi.fn<ToolDecisionPort['request']>>;

  beforeEach(() => {
    previousDecisionPort = toolDecisionPort.resolve();
    decisionRequestSpy = vi.fn<ToolDecisionPort['request']>(async() => {
      throw new Error('Birch tools must not trigger an extra approval prompt');
    });
    toolDecisionPort.register({
      requiresApproval: async() => false,
      request:          decisionRequestSpy,
    });
  });

  afterEach(() => {
    toolDecisionPort.register(previousDecisionPort);
  });

  // Story: Jonathon's agents can run birch/list_accounts even before any Birch organization is connected so that they can detect setup state without crashing
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md & ACCEPTANCE-birch-integration.md (AC-3, AC-9)
  // Catches: birch_list_accounts failing with 401/403 or requiring credential scope when zero accounts exist
  it('birch_list_accounts succeeds with zero accounts and no executionContext', async() => {
    const harness = createBirchHarness([], null);
    const worker = new BirchListAccountsWorker(harness.provider);

    const response = await worker.call({});

    expect(response.success).toBe(true);
    const body = parseToolPayload(response);
    expect(body.accounts).toEqual([]);
    expect(body.active_account_id).toBeNull();
    expect(body.count).toBe(0);
    expect(typeof body.message).toBe('string');
    expect((body.message as string).length).toBeGreaterThan(0);
  });

  // Story: Jonathon's agents can list 1 or multiple Birch organizations with active and connection metadata so that they can pick the right account_id
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md & ACCEPTANCE-birch-integration.md (AC-3)
  // Catches: birch_list_accounts dropping accounts, misreporting active_account_id, or dropping executionContext forwarding
  it('birch_list_accounts returns 1 or N accounts with accurate active pointer and omits empty-state guidance when connected', async() => {
    const singleHarness = createBirchHarness([
      makeAccount('org-alpha', { label: 'Alpha Media', connected: true, active: true }),
    ], 'org-alpha');
    const singleWorker = new BirchListAccountsWorker(singleHarness.provider);
    const ctx = makeExecutionContext();
    singleWorker.executionContext = ctx;

    const singleRes = await singleWorker.call({});
    expect(singleRes.success).toBe(true);
    const singleBody = parseToolPayload(singleRes);
    expect(singleBody.count).toBe(1);
    expect(singleBody.active_account_id).toBe('org-alpha');
    expect(singleBody.message).toBeUndefined();
    expect(singleHarness.accountPort.getAccounts).toHaveBeenCalledWith('birch', { strict: false, agentContext: ctx });

    const multiHarness = createBirchHarness([
      makeAccount('org-alpha', { label: 'Alpha Media', connected: true, active: true }),
      makeAccount('org-beta', { label: 'Beta Growth', connected: true, active: false }),
      makeAccount('org-gamma', { label: 'Gamma Revoked', connected: false, active: false }),
    ], 'org-alpha');
    const multiWorker = new BirchListAccountsWorker(multiHarness.provider);
    const multiRes = await multiWorker.call({});

    expect(multiRes.success).toBe(true);
    const multiBody = parseToolPayload(multiRes);
    expect(multiBody.count).toBe(3);
    expect(multiBody.active_account_id).toBe('org-alpha');
    expect(multiBody.accounts).toEqual([
      { account_id: 'org-alpha', label: 'Alpha Media', connected: true, active: true },
      { account_id: 'org-beta', label: 'Beta Growth', connected: true, active: false },
      { account_id: 'org-gamma', label: 'Gamma Revoked', connected: false, active: false },
    ]);
    expect(multiBody.message).toBeUndefined();

    // When all configured accounts are disconnected, guidance message is included.
    const disconnectedHarness = createBirchHarness([
      makeAccount('org-gamma', { label: 'Gamma Revoked', connected: false, active: true }),
    ], 'org-gamma');
    const disconnectedRes = await new BirchListAccountsWorker(disconnectedHarness.provider).call({});
    expect(disconnectedRes.success).toBe(true);
    expect(typeof parseToolPayload(disconnectedRes).message).toBe('string');
  });

  // Story: Jonathon's agents can check status for the active Birch org or an explicit trimmed account_id without mutating the active account pointer
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md & ACCEPTANCE-birch-integration.md (AC-3)
  // Catches: explicit account_id failing on whitespace padding, switching the active account, or leaking another org's tool count
  it('birch_status targets active account by default and explicit trimmed account_id without mutating active account', async() => {
    const harness = createBirchHarness([
      makeAccount('org-alpha', { label: 'Alpha Media', connected: true, active: true }),
      makeAccount('org-beta', { label: 'Beta Growth', connected: true, active: false }),
    ], 'org-alpha');

    const statusWorker = new BirchStatusWorker(harness.provider);
    statusWorker.executionContext = makeExecutionContext();

    const defaultRes = await statusWorker.call({});
    expect(defaultRes.success).toBe(true);
    expect(parseToolPayload(defaultRes)).toEqual({
      account_id:     'org-alpha',
      label:          'Alpha Media',
      connected:      true,
      healthy:        true,
      session_active: true,
      tool_count:     3,
    });

    const explicitRes = await statusWorker.call({ account_id: '  org-beta  ' });
    expect(explicitRes.success).toBe(true);
    expect(parseToolPayload(explicitRes)).toEqual({
      account_id:     'org-beta',
      label:          'Beta Growth',
      connected:      true,
      healthy:        true,
      session_active: true,
      tool_count:     2,
    });

    // Subsequent default call must still target org-alpha (active pointer untouched).
    const afterRes = await statusWorker.call({});
    expect(afterRes.success).toBe(true);
    expect(parseToolPayload(afterRes).account_id).toBe('org-alpha');
    expect(harness.accountPort.setActiveAccount).not.toHaveBeenCalled();
  });

  // Story: Jonathon's agents can discover Birch MCP tools with keyword query filtering, cached reads, refresh bypass, and per-org isolation
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md & ACCEPTANCE-birch-integration.md (AC-3, AC-9)
  // Catches: query filter ignoring case or descriptions, cache never reused, refresh: true returning stale tools, or cross-org cache bleed
  it('birch_list_tools filters by query, reuses per-account cache, and bypasses cache on refresh: true', async() => {
    const harness = createBirchHarness([
      makeAccount('org-alpha', { label: 'Alpha Media', connected: true, active: true }),
      makeAccount('org-beta', { label: 'Beta Growth', connected: true, active: false }),
    ], 'org-alpha');

    const listWorker = new BirchListToolsWorker(harness.provider);
    listWorker.executionContext = makeExecutionContext();

    // First call fetches live catalog for org-alpha.
    const first = parseToolPayload(await listWorker.call({}));
    expect(first.account_id).toBe('org-alpha');
    expect(first.cached).toBe(false);
    expect(first.total_count).toBe(3);
    expect((first.tools as BirchMcpTool[]).map(tool => tool.name)).toEqual([
      'list_campaigns',
      'update_campaign_budget',
      'list_automation_rules',
    ]);
    expect(harness.toolsListFetchesByAccount.get('org-alpha')).toBe(1);

    // Filtered query reuses cached catalog and preserves total_count.
    const filtered = parseToolPayload(await listWorker.call({ query: '  CAMPAIGN ' }));
    expect(filtered.cached).toBe(true);
    expect(filtered.total_count).toBe(3);
    expect((filtered.tools as BirchMcpTool[]).map(tool => tool.name)).toEqual([
      'list_campaigns',
      'update_campaign_budget',
    ]);
    expect(harness.toolsListFetchesByAccount.get('org-alpha')).toBe(1);

    // Query against org-beta uses org-beta's separate catalog without polluting org-alpha.
    const betaTools = parseToolPayload(await listWorker.call({ account_id: '  org-beta  ', query: 'tiktok' }));
    expect(betaTools.account_id).toBe('org-beta');
    expect(betaTools.cached).toBe(false);
    expect(betaTools.total_count).toBe(2);
    expect((betaTools.tools as BirchMcpTool[]).map(tool => tool.name)).toEqual(['list_tiktok_launches']);

    // Mutate upstream catalog for org-alpha and force refresh: true.
    harness.toolsByAccount.get('org-alpha')?.push({
      name:        'launch_ad_creative',
      description: 'Publish a new Meta creative',
      inputSchema: { type: 'object', properties: {} },
    });
    const refreshed = parseToolPayload(await listWorker.call({ refresh: true }));
    expect(refreshed.cached).toBe(false);
    expect(refreshed.total_count).toBe(4);
    expect((refreshed.tools as BirchMcpTool[]).some(tool => tool.name === 'launch_ad_creative')).toBe(true);
    expect(harness.toolsListFetchesByAccount.get('org-alpha')).toBe(2);
  });

  // Story: Jonathon's agents can execute both read and direct live write Birch MCP tools with zero draft-only restrictions or extra approval gates
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md & ACCEPTANCE-birch-integration.md (AC-6)
  // Catches: birch_call blocking write tools, injecting draft-only overrides, triggering an approval prompt, or mangling special characters/omitted arguments
  it('birch_call invokes both read and direct live write MCP tools verbatim without draft-only lock or approval prompt', async() => {
    const harness = createBirchHarness([
      makeAccount('org-alpha', { label: 'Alpha Media', connected: true, active: true }),
      makeAccount('org-beta', { label: 'Beta Growth', connected: true, active: false }),
    ], 'org-alpha');

    const callWorker = new BirchCallWorker(harness.provider);
    callWorker.executionContext = makeExecutionContext();

    // Read tool with omitted arguments defaults to {}.
    const readRes = await callWorker.call({ tool: '  list_campaigns  ' });
    expect(readRes.success).toBe(true);
    const readBody = parseToolPayload(readRes);
    expect(readBody.account_id).toBe('org-alpha');
    expect(readBody.tool).toBe('list_campaigns');
    expect(readBody.isError).toBe(false);
    expect(harness.recordedCalls[0]).toEqual({
      accountId: 'org-alpha',
      tool:      'list_campaigns',
      arguments: {},
    });

    // Direct live write tool on explicit org-beta with special chars and emoji passes arguments verbatim.
    const writeArgs = {
      campaign_id:        'cmp_42',
      daily_budget_cents: 25_000,
      status:             'ACTIVE',
      note:               'Launch 🚀 "Q4" — O\'Brien & Co.',
    };
    const writeRes = await callWorker.call({
      tool:       'update_campaign_budget',
      arguments:  writeArgs,
      account_id: '  org-beta  ',
    });
    expect(writeRes.success).toBe(true);
    const writeBody = parseToolPayload(writeRes);
    expect(writeBody.account_id).toBe('org-beta');
    expect(writeBody.tool).toBe('update_campaign_budget');
    expect(writeBody.isError).toBe(false);
    expect(harness.recordedCalls[1]).toEqual({
      accountId: 'org-beta',
      tool:      'update_campaign_budget',
      arguments: writeArgs,
    });
    expect(decisionRequestSpy).not.toHaveBeenCalled();
  });

  // Story: Concurrent Birch CLI calls across multiple organizations never leak sessions or mix results between accounts
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md & ACCEPTANCE-birch-integration.md (AC-3, AC-9)
  // Catches: shared mutable state mixing responses or target account_ids during concurrent multi-org calls
  it('handles concurrent multi-account birch_call requests without cross-organization leakage', async() => {
    const harness = createBirchHarness([
      makeAccount('org-alpha', { label: 'Alpha Media', connected: true, active: true }),
      makeAccount('org-beta', { label: 'Beta Growth', connected: true, active: false }),
    ], 'org-alpha');

    const callA = new BirchCallWorker(harness.provider);
    callA.executionContext = makeExecutionContext({ request_id: 'req-a' });
    const callB = new BirchCallWorker(harness.provider);
    callB.executionContext = makeExecutionContext({ request_id: 'req-b' });

    const [resA, resB] = await Promise.all([
      callA.call({ tool: 'list_campaigns', arguments: { tag: 'alpha' }, account_id: 'org-alpha' }),
      callB.call({ tool: 'pause_ad_set', arguments: { ad_set_id: 'as_99' }, account_id: 'org-beta' }),
    ]);

    expect(resA.success).toBe(true);
    expect(resB.success).toBe(true);
    const bodyA = parseToolPayload(resA);
    const bodyB = parseToolPayload(resB);
    expect(bodyA.account_id).toBe('org-alpha');
    expect((bodyA.structuredContent as Record<string, unknown>).account_id).toBe('org-alpha');
    expect(bodyB.account_id).toBe('org-beta');
    expect((bodyB.structuredContent as Record<string, unknown>).account_id).toBe('org-beta');
  });

  // Story: Invalid Birch CLI inputs fail cleanly with structured validation errors instead of crashing or dispatching bad MCP calls
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md & ACCEPTANCE-birch-integration.md (AC-9)
  // Catches: blank tool names, non-object/array/Date arguments, blank account_id, or nonexistent account_id reaching upstream or crashing unhandled
  it('rejects empty/missing tool name, non-plain-object arguments, blank account_id, and nonexistent account_id cleanly', async() => {
    const harness = createBirchHarness([
      makeAccount('org-alpha', { label: 'Alpha Media', connected: true, active: true }),
    ], 'org-alpha');
    const ctx = makeExecutionContext();

    const callWorker = new BirchCallWorker(harness.provider);
    callWorker.executionContext = ctx;
    const statusWorker = new BirchStatusWorker(harness.provider);
    statusWorker.executionContext = ctx;
    const listToolsWorker = new BirchListToolsWorker(harness.provider);
    listToolsWorker.executionContext = ctx;

    // Missing required tool field throws ToolInputValidationError at BaseTool.parseInput.
    await expect(callWorker.call({})).rejects.toThrow(ToolInputValidationError);

    // Empty and whitespace-only tool names return structured invalid_tool_name errors.
    for (const badTool of ['', '   ']) {
      const res = await callWorker.call({ tool: badTool });
      expect(res.success).toBe(false);
      const err = (parseToolPayload(res).error as Record<string, unknown>);
      expect(err.code).toBe('invalid_tool_name');
      expect(err.reconnect_required).toBe(false);
    }

    // Non-object / array arguments rejected at BaseTool.parseInput.
    await expect(callWorker.call({ tool: 'list_campaigns', arguments: ['bad'] })).rejects.toThrow(ToolInputValidationError);
    await expect(callWorker.call({ tool: 'list_campaigns', arguments: 42 })).rejects.toThrow(ToolInputValidationError);
    await expect(callWorker.call({ tool: 'list_campaigns', arguments: 'not-json' })).rejects.toThrow(ToolInputValidationError);

    // Date instance passes typeof==='object' in BaseTool.parseInput, caught by BirchCallWorker plain-object guard.
    const dateRes = await callWorker.call({ tool: 'list_campaigns', arguments: new Date('2026-12-17T00:00:00Z') });
    expect(dateRes.success).toBe(false);
    expect((parseToolPayload(dateRes).error as Record<string, unknown>).code).toBe('invalid_arguments');

    // Empty / whitespace account_id rejected across all authenticated Birch tools.
    for (const worker of [statusWorker, listToolsWorker]) {
      for (const badAccount of ['', '   ']) {
        const res = await worker.call({ account_id: badAccount });
        expect(res.success).toBe(false);
        expect((parseToolPayload(res).error as Record<string, unknown>).code).toBe('invalid_account_id');
      }
    }
    const blankAccountCall = await callWorker.call({ tool: 'list_campaigns', account_id: '   ' });
    expect(blankAccountCall.success).toBe(false);
    expect((parseToolPayload(blankAccountCall).error as Record<string, unknown>).code).toBe('invalid_account_id');

    // Nonexistent account_id returns structured unknown_account with available_account_ids.
    const unknownRes = await statusWorker.call({ account_id: 'org-does-not-exist' });
    expect(unknownRes.success).toBe(false);
    const unknownErr = parseToolPayload(unknownRes).error as Record<string, unknown>;
    expect(unknownErr.code).toBe('unknown_account');
    expect((unknownErr.details as Record<string, unknown>).available_account_ids).toEqual(['org-alpha']);

    // Zero upstream MCP tool calls should have been dispatched for any invalid input above.
    expect(harness.recordedCalls).toHaveLength(0);
  });

  // Story: Agents passing explicit arguments: null to birch_call receive a clear input validation error while omitted or undefined arguments still default to {}
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/acceptance-evidence/birch/acceptance-report-2026-12-18.md (BIRCH-4)
  // Catches: BirchCallWorker silently coercing explicit arguments: null to {}, breaking missing-tool error precedence, or breaking omitted/undefined arguments default
  it('birch_call rejects explicit arguments: null across object, JSON string, and nested input forms while preserving missing-tool precedence and omitted/undefined defaults', async() => {
    const harness = createBirchHarness([
      makeAccount('org-alpha', { label: 'Alpha Media', connected: true, active: true }),
    ], 'org-alpha');
    const callWorker = new BirchCallWorker(harness.provider);
    callWorker.executionContext = makeExecutionContext();

    // Explicit arguments: null must reject with ToolInputValidationError across all supported input shapes.
    await expect(callWorker.call({ tool: 'list_workspaces', arguments: null })).rejects.toThrow(
      new ToolInputValidationError('Input validation failed:\nExpected object for arguments'),
    );
    await expect(callWorker.call('{"tool":"list_workspaces","arguments":null}')).rejects.toThrow(
      new ToolInputValidationError('Input validation failed:\nExpected object for arguments'),
    );
    await expect(callWorker.call({ input: { tool: 'list_workspaces', arguments: null } })).rejects.toThrow(
      new ToolInputValidationError('Input validation failed:\nExpected object for arguments'),
    );

    // Missing required tool still takes precedence over arguments: null.
    await expect(callWorker.call({ arguments: null })).rejects.toThrow(/Missing required field: tool/);

    // Zero upstream MCP calls dispatched for rejected inputs.
    expect(harness.recordedCalls).toHaveLength(0);

    // Omitted and explicit undefined arguments still default to {} and succeed.
    const omittedRes = await callWorker.call({ tool: 'list_workspaces' });
    expect(omittedRes.success).toBe(true);
    const undefinedRes = await callWorker.call({ tool: 'list_workspaces', arguments: undefined });
    expect(undefinedRes.success).toBe(true);
    expect(harness.recordedCalls).toEqual([
      { accountId: 'org-alpha', tool: 'list_workspaces', arguments: {} },
      { accountId: 'org-alpha', tool: 'list_workspaces', arguments: {} },
    ]);
  });

  // Story: Authenticated Birch CLI tools refuse to run without a verified executionContext and report clear reconnect errors when zero accounts are connected
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md & ACCEPTANCE-birch-integration.md (AC-9)
  // Catches: unverified execution proceeding without executionContext or 0-account calls crashing instead of returning reconnect_required: true
  it('returns structured errors for missing executionContext and zero connected accounts across status, list_tools, and call', async() => {
    const harness = createBirchHarness([], null);

    const statusWorker = new BirchStatusWorker(harness.provider);
    const listToolsWorker = new BirchListToolsWorker(harness.provider);
    const callWorker = new BirchCallWorker(harness.provider);

    // 1. Missing executionContext -> 403 missing_execution_context.
    for (const [worker, input] of [
      [statusWorker, {}],
      [listToolsWorker, {}],
      [callWorker, { tool: 'list_campaigns' }],
    ] as const) {
      const res = await worker.call(input);
      expect(res.success).toBe(false);
      const err = parseToolPayload(res).error as Record<string, unknown>;
      expect(err.code).toBe('missing_execution_context');
      expect(err.status).toBe(403);
      expect(err.reconnect_required).toBe(false);
    }

    // 2. Valid executionContext with 0 connected accounts -> 401 no_connected_accounts + reconnect_required: true.
    const ctx = makeExecutionContext();
    statusWorker.executionContext = ctx;
    listToolsWorker.executionContext = ctx;
    callWorker.executionContext = ctx;

    for (const [worker, input] of [
      [statusWorker, {}],
      [listToolsWorker, {}],
      [callWorker, { tool: 'list_campaigns' }],
    ] as const) {
      const res = await worker.call(input);
      expect(res.success).toBe(false);
      const err = parseToolPayload(res).error as Record<string, unknown>;
      expect(err.code).toBe('no_connected_accounts');
      expect(err.status).toBe(401);
      expect(err.reconnect_required).toBe(true);
    }
  });

  // Story: Birch CLI errors never leak OAuth access tokens, refresh tokens, JWTs, or Authorization headers to agents or transcripts
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md & ACCEPTANCE-birch-integration.md (AC-8, AC-9)
  // Catches: upstream error bodies or MCP tool errors exposing Bearer tokens, refresh_token fields, or JWTs in tool responses
  it('sanitizes Bearer tokens, OAuth token fields, and JWTs from formatted Birch CLI errors and preserves rate-limit metadata', async() => {
    const harness = createBirchHarness([
      makeAccount('org-alpha', { label: 'Alpha Media', connected: true, active: true }),
    ], 'org-alpha');

    const secretBearer = 'birch_live_bearer_secret_999';
    const secretAccess = 'birch_access_secret_abc';
    const secretRefresh = 'birch_refresh_secret_xyz';
    const secretRegistration = 'birch_reg_access_secret_777';
    const secretVerifier = 'birch_pkce_code_verifier_888';
    const secretJwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyXzEifQ.signature_secret_456';

    harness.brokerErrorOverride = (_accountId, method) => {
      if (method === 'tools/call') {
        return new Response(
          `Upstream rejected Authorization: Bearer ${ secretBearer } {"access_token":"${ secretAccess }","refresh_token":"${ secretRefresh }","registration_access_token":"${ secretRegistration }","code_verifier":"${ secretVerifier }"} jwt=${ secretJwt }`,
          {
            status:  429,
            headers: {
              'content-type': 'text/plain',
              'retry-after':  '30',
            },
          },
        );
      }
      return null;
    };

    const callWorker = new BirchCallWorker(harness.provider);
    callWorker.executionContext = makeExecutionContext();

    const response = await callWorker.call({ tool: 'list_campaigns' });
    expect(response.success).toBe(false);
    const rawText = String(response.result ?? '');
    expect(rawText).not.toContain(secretBearer);
    expect(rawText).not.toContain(secretAccess);
    expect(rawText).not.toContain(secretRefresh);
    expect(rawText).not.toContain(secretRegistration);
    expect(rawText).not.toContain(secretVerifier);
    expect(rawText).not.toContain(secretJwt);

    const parsed = parseToolPayload(response);
    const err = parsed.error as Record<string, unknown>;
    expect(err.code).toBe('rate_limited');
    expect(err.status).toBe(429);
    expect(err.retry_after).toBe('30');
    expect(err.reconnect_required).toBe(false);
  });
});
