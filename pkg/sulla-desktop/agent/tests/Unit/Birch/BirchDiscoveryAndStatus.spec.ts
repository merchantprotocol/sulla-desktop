// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { beforeEach, describe, expect, it, vi } from 'vitest';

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

import toolPlacementsJson from '../../../../../../resources/tool-placements.json';
import {
  BirchAccountResolver,
  BirchAuthTransport,
  BirchClientRegistry,
  BirchErrorSanitizer,
  BirchMcpClient,
  BirchSessionStore,
  type BirchBrokerPort,
  type BirchIntegrationAccountPort,
  type BirchOAuthRefreshPort,
} from '../../../integrations/birch/index';
import { BirchTeardownRegistry, birchTeardownRegistry } from '../../../integrations/oauth/birchTeardownRegistry';
import { getIntegrationService, type IntegrationAccount } from '../../../services/IntegrationService';
import { allToolManifests } from '../../../tools/allManifests';
import { birchToolManifests } from '../../../tools/birch/manifests';
import type { ToolExecutionContext } from '../../../tools/executionContext';
import { BrowseToolsWorker } from '../../../tools/meta/browse_tools';
import {
  IntegrationCredentialStatus,
  LazyIntegrationIdSource,
  type IntegrationIdSource,
} from '../../../tools/meta/IntegrationCredentialStatus';
import { ToolCatalogIndex } from '../../../tools/meta/ToolCatalogIndex';
import { ToolSearchRanker } from '../../../tools/meta/ToolSearchRanker';
import { ToolRegistry } from '../../../tools/registry';
import { ToolCardCompositionRoot } from '../../../tools/toolCardCompositionRoot';
import { requiresApproval, resolveToolPlacement, toolId } from '../../../tools/toolPlacement';
import type { BrokerExecuteRequest } from '../../../../vault-broker';

vi.mock('../../../services/IntegrationService', () => ({
  getIntegrationService: vi.fn(),
}));

function buildRegistryWithAllTools(): ToolRegistry {
  const registry = new ToolRegistry();
  registry.registerManifests(allToolManifests);
  return registry;
}

function staticIdSource(ids: Set<string>): { loadEnabledIntegrationIds: ReturnType<typeof vi.fn<IntegrationIdSource['loadEnabledIntegrationIds']>> } {
  return {
    loadEnabledIntegrationIds: vi.fn<IntegrationIdSource['loadEnabledIntegrationIds']>(async() => ids),
  };
}

async function runBrowse(worker: BrowseToolsWorker, input: Record<string, string>): Promise<{ successBoolean: boolean; responseString: string }> {
  return (worker as unknown as { _validatedCall(arg: Record<string, string>): Promise<{ successBoolean: boolean; responseString: string }> })._validatedCall(input);
}

function makeExecutionContext(): ToolExecutionContext {
  return {
    v:          1,
    iss:        'sulla-desktop',
    aud:        'sulla-tools',
    sub:        'agent-birch-teardown',
    agent_id:   'agent-birch-teardown',
    pod_id:     'pod-1',
    thread_id:  'thread-teardown-1',
    request_id: 'req-teardown-1',
    scopes:     ['tools:execute'],
    iat:        1_700_000_000,
    exp:        1_700_003_600,
    jti:        'jti-teardown-1',
  };
}

function makeBirchAccount(accountId: string, connected: boolean, active = false): IntegrationAccount {
  return {
    integration_id: 'birch',
    account_id:     accountId,
    label:          accountId,
    connected,
    active,
  };
}

describe('Birch discovery, connected status, placements, and teardown wiring', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // Story: Agents can discover all four sulla birch/* tools through browse_tools by category or keyword query with accurate connected status
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md & ACCEPTANCE-birch-integration.md (AC-4)
  // Catches: missing birch category/tools in browse_tools, wrong CLI command formatting, or wrong connected badge
  it('browse_tools discovers all 4 birch tools via category and query and reflects birch connected status', async() => {
    const catalog = new ToolCatalogIndex(buildRegistryWithAllTools());
    const connectedSource = staticIdSource(new Set(['birch']));
    const disconnectedSource = staticIdSource(new Set());

    const connectedWorker = new BrowseToolsWorker({
      catalog,
      credentials: new IntegrationCredentialStatus(connectedSource, 60_000, 500),
      ranker:      new ToolSearchRanker(),
    });
    const disconnectedWorker = new BrowseToolsWorker({
      catalog,
      credentials: new IntegrationCredentialStatus(disconnectedSource, 60_000, 500),
      ranker:      new ToolSearchRanker(),
    });

    const catConnected = await runBrowse(connectedWorker, { category: 'birch' });
    expect(catConnected.successBoolean).toBe(true);
    expect(catConnected.responseString).toContain('## birch ✓ credentials connected');
    expect(catConnected.responseString).toContain('sulla birch/list_accounts');
    expect(catConnected.responseString).toContain('sulla birch/status');
    expect(catConnected.responseString).toContain('sulla birch/list_tools');
    expect(catConnected.responseString).toContain('sulla birch/call');

    const catDisconnected = await runBrowse(disconnectedWorker, { category: 'birch' });
    expect(catDisconnected.successBoolean).toBe(true);
    expect(catDisconnected.responseString).not.toContain('✓ credentials connected');

    const listConnected = await runBrowse(connectedWorker, {});
    expect(listConnected.responseString).toMatch(/- birch \(4 tools\) ✓ credentials connected/);

    const listDisconnected = await runBrowse(disconnectedWorker, {});
    expect(listDisconnected.responseString).toMatch(/- birch \(4 tools\) —/);
    expect(listDisconnected.responseString).not.toMatch(/- birch \(4 tools\) ✓ credentials connected/);

    // Query mode returns all 4 Birch tools without calling credential status lookup.
    const querySource = staticIdSource(new Set(['birch']));
    const queryWorker = new BrowseToolsWorker({
      catalog,
      credentials: new IntegrationCredentialStatus(querySource, 60_000, 500),
      ranker:      new ToolSearchRanker(),
    });
    const queryResult = await runBrowse(queryWorker, { query: 'birch' });
    expect(queryResult.successBoolean).toBe(true);
    expect(queryResult.responseString).toContain('sulla birch/list_accounts');
    expect(queryResult.responseString).toContain('sulla birch/status');
    expect(queryResult.responseString).toContain('sulla birch/list_tools');
    expect(queryResult.responseString).toContain('sulla birch/call');
    expect(querySource.loadEnabledIntegrationIds).not.toHaveBeenCalled();
  });

  // Story: Integrations whose accounts are all disconnected must not show a false connected badge in browse_tools
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md & ACCEPTANCE-birch-integration.md (AC-4)
  // Catches: LazyIntegrationIdSource reporting birch as connected when all Birch accounts have connected: false
  it('LazyIntegrationIdSource excludes integrations whose accounts are all connected: false', async() => {
    vi.mocked(getIntegrationService).mockReturnValue({
      getEnabledIntegrations: vi.fn(async() => [
        {
          integrationId: 'birch',
          accounts:      [
            makeBirchAccount('org-alpha', false, true),
            makeBirchAccount('org-beta', false, false),
          ],
        },
        {
          integrationId: 'github',
          accounts:      [
            { integration_id: 'github', account_id: 'gh-1', label: 'gh-1', connected: false, active: false },
            { integration_id: 'github', account_id: 'gh-2', label: 'gh-2', connected: true, active: true },
          ],
        },
        {
          integrationId: 'slack',
          accounts:      [],
        },
      ]),
    } as unknown as ReturnType<typeof getIntegrationService>);

    const source = new LazyIntegrationIdSource();
    const enabledIds = await source.loadEnabledIntegrationIds();

    expect(enabledIds.has('birch')).toBe(false);
    expect(enabledIds.has('github')).toBe(true);
    expect(enabledIds.has('slack')).toBe(true);
  });

  // Story: Disconnecting Birch immediately clears cached credential status without letting an older in-flight read repopulate stale connected state
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md & ACCEPTANCE-birch-integration.md (AC-4, AC-7)
  // Catches: stale in-flight loadEnabledIntegrationIds overwriting snapshot after invalidate(), or invalidate() failing to bust TTL cache
  it('IntegrationCredentialStatus.invalidate clears TTL cache and ignores stale in-flight reads race-safely', async() => {
    let resolveStale!: (ids: Set<string>) => void;
    const stalePromise = new Promise<Set<string>>((resolve) => {
      resolveStale = resolve;
    });

    let callIndex = 0;
    const source: IntegrationIdSource = {
      loadEnabledIntegrationIds: vi.fn<IntegrationIdSource['loadEnabledIntegrationIds']>(() => {
        callIndex += 1;
        if (callIndex === 1) return Promise.resolve(new Set(['birch']));
        if (callIndex === 2) return stalePromise;
        return Promise.resolve(new Set<string>());
      }),
    };

    const status = new IntegrationCredentialStatus(source, 60_000, 1_000);

    // 1. Cached within TTL.
    expect(await status.stateFor('birch')).toBe('connected');
    expect(await status.stateFor('birch')).toBe('connected');
    expect(source.loadEnabledIntegrationIds).toHaveBeenCalledTimes(1);

    // 2. Invalidate forces a fresh read (which stays in-flight).
    status.invalidate();
    const inFlightRead = status.stateFor('birch');
    expect(source.loadEnabledIntegrationIds).toHaveBeenCalledTimes(2);

    // 3. Another invalidate happens before the stale in-flight read resolves.
    status.invalidate();
    resolveStale(new Set(['birch']));
    await inFlightRead;

    // 4. Next read must NOT see stale cached 'birch'; it must query generation 2 and report not_connected.
    expect(await status.stateFor('birch')).toBe('not_connected');
    expect(source.loadEnabledIntegrationIds).toHaveBeenCalledTimes(3);
  });

  // Story: Disconnecting one Birch account tears down its cached MCP session without disturbing other connected Birch organizations
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md & ACCEPTANCE-birch-integration.md (AC-7)
  // Catches: birchTeardownRegistry.teardown failing to reach BirchClientRegistry/BirchMcpClient or wiping sibling org sessions
  it('birchTeardownRegistry.teardown drops cached MCP session for only the disconnected account via BirchClientRegistry', async() => {
    const teardownRegistry = new BirchTeardownRegistry();
    const sessionStore = new BirchSessionStore();
    const sanitizer = new BirchErrorSanitizer();
    const accounts: IntegrationAccount[] = [
      makeBirchAccount('org-alpha', true, true),
      makeBirchAccount('org-beta', true, false),
    ];
    const accountPort: BirchIntegrationAccountPort = {
      getAccounts:        async() => accounts,
      getActiveAccountId: async() => 'org-alpha',
    };
    const brokerPort: BirchBrokerPort = {
      requestFor: (ctx, request) => ({
        ...request,
        claims: {
          sub:    ctx.sub,
          aud:    ctx.aud,
          iss:    ctx.iss,
          jti:    ctx.jti,
          iat:    ctx.iat,
          exp:    ctx.exp,
          scopes: ctx.scopes,
        },
      }) as unknown as BrokerExecuteRequest,
      executeStream: async(request) => {
        const accountId = ('accountId' in request.ref && request.ref.accountId) ? request.ref.accountId : 'unknown';
        const body = (request.body ?? {}) as { id?: number; method?: string };
        if (body.method === 'initialize') {
          return new Response(
            JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: BirchMcpClient.PROTOCOL_VERSION } }),
            { status: 200, headers: { 'content-type': 'application/json', 'mcp-session-id': `sess-${ accountId }` } },
          );
        }
        if (body.method === 'notifications/initialized') {
          return new Response(null, { status: 202 });
        }
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id:      body.id,
            result:  { tools: [{ name: `tool_${ accountId }`, description: 'test', inputSchema: { type: 'object' } }] },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    };
    const oauthRefreshPort: BirchOAuthRefreshPort = {
      ensureVaultTokenFresh: async() => {},
      forceVaultRefresh:     async() => false,
    };

    const clientRegistry = new BirchClientRegistry(
      () => new BirchMcpClient({
        accountResolver: new BirchAccountResolver(accountPort, sanitizer),
        sessionStore,
        transport:       new BirchAuthTransport(brokerPort, oauthRefreshPort, sessionStore, sanitizer),
        sanitizer,
      }),
      teardownRegistry,
    );

    const ctx = makeExecutionContext();
    const client = clientRegistry.getClient();
    await client.getStatus('org-alpha', ctx);
    await client.getStatus('org-beta', ctx);

    expect(sessionStore.hasActiveSession('org-alpha')).toBe(true);
    expect(sessionStore.getCachedTools('org-alpha')).toHaveLength(1);
    expect(sessionStore.hasActiveSession('org-beta')).toBe(true);
    expect(sessionStore.getCachedTools('org-beta')).toHaveLength(1);

    await teardownRegistry.teardown('org-alpha');

    expect(sessionStore.hasActiveSession('org-alpha')).toBe(false);
    expect(sessionStore.getCachedTools('org-alpha')).toBeNull();
    expect(sessionStore.hasActiveSession('org-beta')).toBe(true);
    expect(sessionStore.getCachedTools('org-beta')).toHaveLength(1);

    // dispose() unsubscribes so later teardown calls do not act on the disposed registry.
    clientRegistry.dispose();
    await teardownRegistry.teardown('org-beta');
    expect(sessionStore.hasActiveSession('org-beta')).toBe(true);
  });

  // Story: Disconnecting Birch immediately clears BrowseToolsWorker's cached connected badge on teardown
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md & ACCEPTANCE-birch-integration.md (AC-4, AC-7)
  // Catches: BrowseToolsWorker continuing to show Birch as connected after disconnect until TTL expires
  it('birchTeardownRegistry.teardown invalidates BrowseToolsWorker default credential cache immediately', async() => {
    let birchConnected = true;
    vi.mocked(getIntegrationService).mockReturnValue({
      getEnabledIntegrations: vi.fn(async() => [
        {
          integrationId: 'birch',
          accounts:      [makeBirchAccount('org-alpha', birchConnected, true)],
        },
      ]),
    } as unknown as ReturnType<typeof getIntegrationService>);

    // Omit deps.credentials so BrowseToolsWorker wires its default IntegrationCredentialStatus + teardown hook.
    const worker = new BrowseToolsWorker({
      catalog: new ToolCatalogIndex(buildRegistryWithAllTools()),
      ranker:  new ToolSearchRanker(),
    });

    const before = await runBrowse(worker, { category: 'birch' });
    expect(before.responseString).toContain('## birch ✓ credentials connected');

    birchConnected = false;
    await birchTeardownRegistry.teardown('org-alpha');

    const after = await runBrowse(worker, { category: 'birch' });
    expect(after.responseString).not.toContain('✓ credentials connected');
  });

  // Story: Birch CLI manifests, lazy loaders, placements (including Mobile/Cloud relay parity for birch_call), and tool card formatting match direct desktop execution and write semantics
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md Addendum & ACCEPTANCE-birch-integration.md (AC-6, AC-11(b))
  // Catches: broken lazy loaders, birch_call wrongly marked non-relayable or irreversible, wrong birch_call schema defaults, or stale resources/tool-placements.json
  it('classifies Birch tool manifests, lazy loaders, placements, and Birch tool card prefix accurately', async() => {
    const names = birchToolManifests.map(manifest => manifest.name);
    expect(names).toEqual(['birch_list_accounts', 'birch_status', 'birch_list_tools', 'birch_call']);

    const generatedTools = toolPlacementsJson.tools as Record<string, {
      category: string;
      name: string;
      placements: string[];
      relayable: boolean;
      sideEffect: string;
      credential: unknown;
    }>;

    for (const manifest of birchToolManifests) {
      expect(manifest.category).toBe('birch');
      expect(manifest.executionTarget).toBe('desktop-local');
      expect(typeof manifest.loader).toBe('function');

      const loadedModule = await manifest.loader() as Record<string, unknown>;
      const exportedWorker = Object.values(loadedModule).find(val => typeof val === 'function');
      expect(exportedWorker).toBeDefined();

      const resolved = resolveToolPlacement(manifest);
      expect(resolved.placements).toEqual(['desktop']);
      expect(resolved.credential).toEqual({ integration: 'birch' });

      if (manifest.name === 'birch_call') {
        expect(resolved.sideEffect).toBe('write');
        expect(resolved.relayable).toBe(true);
        // Direct Desktop live writes require no extra approval tap; Mobile/Cloud relayed writes still require approval.
        expect(requiresApproval(resolved.sideEffect, { relayed: false })).toBe(false);
        expect(requiresApproval(resolved.sideEffect, { relayed: true })).toBe(true);
        // AC-11(a)/(c): birch_call manifest exposes timeout_ms and retry_on_rate_limit with no default on retry_on_rate_limit.
        expect(manifest.schemaDef.timeout_ms).toMatchObject({ type: 'number', optional: true });
        expect(manifest.schemaDef.retry_on_rate_limit).toMatchObject({ type: 'boolean', optional: true });
        expect('default' in manifest.schemaDef.retry_on_rate_limit).toBe(false);
      } else {
        expect(resolved.sideEffect).toBe('read');
        expect(resolved.relayable).toBe(true);
        expect(requiresApproval(resolved.sideEffect, { relayed: false })).toBe(false);
      }

      const key = toolId(manifest.category, manifest.name);
      expect(generatedTools[key]).toEqual({
        category:   manifest.category,
        name:       manifest.name,
        placements: resolved.placements,
        relayable:  resolved.relayable,
        sideEffect: resolved.sideEffect,
        credential: resolved.credential,
      });
    }

    const presenter = new ToolCardCompositionRoot().presenter;
    expect(presenter.formatToolCard('birch_call', { tool: 'list_campaigns' }).label).toBe('Birch');
    expect(presenter.formatToolCard('birch_list_accounts', {}).label).toBe('Birch');
  });
});
