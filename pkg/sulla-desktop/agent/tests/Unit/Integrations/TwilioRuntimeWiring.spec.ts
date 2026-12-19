// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import '../../Support/TestHomeEnv';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => {
  const app = { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false };
  return { default: { app }, app, ipcMain: { handle: vi.fn(), on: vi.fn() }, safeStorage: {} };
});

import { allToolManifests } from '../../../tools/allManifests';
import { ToolRegistry } from '../../../tools/registry';
import { twilioToolManifests } from '../../../tools/twilio/manifests';
import { TWILIO_DEADLINE_MS, TWILIO_EXTENDED_DEADLINE_MS } from '../../../integrations/twilio/TwilioEndpoints';
import { ConfigApiClient } from '../../../integrations/configApi/ConfigApiClient';
import { IntegrationConfigLoader } from '../../../integrations/configApi/IntegrationConfigLoader';
import { IntegrationDefinitionModel } from '../../../database/models/MarketplaceArtifactModel';
import { LocalVaultBrokerClientSupport } from '../../../../vault-broker/LocalVaultBrokerClientSupport';
import { VaultBrokerError } from '../../../../vault-broker/VaultBrokerError';
import { deriveCapabilitySigningKey, issueCapabilityToken } from '../../../../../../packages/runtime-protocol/src/capabilityToken';

import type { ToolExecutionContext } from '../../../tools/executionContext';
import type { LoadedIntegration } from '../../../integrations/configApi/types';
import type { Request, Response as ExpressResponse } from 'express';

const EXPECTED_32_TWILIO_TOOLS = [
  // Account Management (8)
  'twilio_get_config',
  'twilio_get_account',
  'twilio_get_balance',
  'twilio_list_subaccounts',
  'twilio_create_subaccount',
  'twilio_update_subaccount',
  'twilio_list_usage',
  'twilio_list_alerts',
  // Phone Numbers (6)
  'twilio_list_numbers',
  'twilio_get_number',
  'twilio_search_available_numbers',
  'twilio_buy_number',
  'twilio_update_number',
  'twilio_release_number',
  // Voice (10)
  'twilio_make_call',
  'twilio_start_voice_bridge',
  'twilio_stop_voice_bridge',
  'twilio_voice_bridge_status',
  'twilio_start_voice_call',
  'twilio_list_calls',
  'twilio_get_call',
  'twilio_update_call',
  'twilio_list_recordings',
  'twilio_download_recording',
  // Messaging (3)
  'twilio_send_message',
  'twilio_list_messages',
  'twilio_get_message',
  // TwiML & Messaging Services (4)
  'twilio_list_twiml_apps',
  'twilio_create_twiml_app',
  'twilio_update_twiml_app',
  'twilio_list_messaging_services',
  // Raw Escape Hatch (1)
  'twilio_raw_request',
] as const;

const EXTENDED_DEADLINE_TOOLS = new Set([
  'twilio_list_usage',
  'twilio_download_recording',
  'twilio_start_voice_bridge',
  'twilio_start_voice_call',
]);

const CONFIRM_CAPABLE_TWILIO_TOOLS = [
  'twilio_buy_number',
  'twilio_release_number',
  'twilio_update_subaccount',
  'twilio_update_number',
  'twilio_raw_request',
] as const;

const REPO_ROOT = resolve(import.meta.dirname, '../../../../../..');

interface ToolPlacementRecord {
  category:   string;
  name:       string;
  placements: string[];
  relayable:  boolean;
  sideEffect: string;
  credential?: { integration?: string };
}

function makeFakeExpressResponse() {
  const response = new EventEmitter() as unknown as ExpressResponse & {
    statusCode?: number;
    jsonBody?:   unknown;
    headersMap:  Record<string, string>;
  };
  const headersMap: Record<string, string> = {};
  Object.assign(response, {
    writableEnded: false,
    destroyed:     false,
    headersMap,
    status:        vi.fn((code: number) => { Object.assign(response, { statusCode: code }); return response }),
    json:          vi.fn((payload: unknown) => {
      Object.assign(response, { writableEnded: true, jsonBody: payload });
      return response;
    }),
    setHeader:     vi.fn((name: string, value: string | number) => {
      headersMap[name.toLowerCase()] = String(value);
    }),
  });
  return response;
}

describe('Twilio ToolRegistry, allManifests & tool-placements.json parity', () => {
  // Story: Agents discovering sulla meta/browse_tools for category "twilio" see all 32 desktop-local, relayable Twilio tools (including download_recording and Epic F voice bridge tools) with strict confirm: any schemas and 60s extended deadlines where needed
  // Asked: 2026-12-17 & 2026-12-18 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Criteria 1, 4, 9) & /mnt/sulla-files/Memory/sulla/twilio-voice-calls/BRIEF.md
  // Catches: omitting Twilio manifests from allToolManifests/ToolRegistry, hard-blocking relayable execution, wrong deadlineMs on extended-deadline tools, or allowing BaseTool boolean coercion on confirm
  it('registers all 32 Twilio tools in allToolManifests and ToolRegistry with desktop-local, relayable: true, extended deadlines, and confirm:any metadata', async() => {
    const manifestMap = new Map(
      allToolManifests.filter(m => m.category === 'twilio').map(m => [m.name, m]),
    );
    expect([...manifestMap.keys()].sort()).toEqual([...EXPECTED_32_TWILIO_TOOLS].sort());

    const registry = new ToolRegistry();
    registry.registerManifests(allToolManifests);

    const twilioCategory = registry.getCategoriesWithDescriptions().find(c => c.category === 'twilio');
    expect(twilioCategory).toBeDefined();
    expect(twilioCategory!.description.toLowerCase()).toContain('twilio');
    expect(registry.getToolNamesForCategory('twilio').sort()).toEqual([...EXPECTED_32_TWILIO_TOOLS].sort());

    for (const toolName of EXPECTED_32_TWILIO_TOOLS) {
      const manifest = manifestMap.get(toolName)!;
      const expectedDeadline = EXTENDED_DEADLINE_TOOLS.has(toolName) ? TWILIO_EXTENDED_DEADLINE_MS : TWILIO_DEADLINE_MS;
      expect(manifest.executionTarget, toolName).toBe('desktop-local');
      expect(manifest.placements, toolName).toEqual(['desktop']);
      expect(manifest.relayable, toolName).toBe(true);
      expect(manifest.credential, toolName).toEqual({ integration: 'twilio' });
      expect(manifest.deadlineMs, toolName).toBe(expectedDeadline);
      expect(registry.getExecutionTarget(toolName), toolName).toBe('desktop-local');
      expect(registry.resolveRegisteredName('twilio', toolName.replace(/^twilio_/, '')), toolName).toBe(toolName);
    }

    for (const confirmTool of CONFIRM_CAPABLE_TWILIO_TOOLS) {
      const schema = registry.getSchemaDef(confirmTool);
      expect(schema?.confirm?.type, confirmTool).toBe('any');
    }

    // Verify factory creates a real TwilioWorker exposing bindTwilioCaller.
    const worker = await registry.createTool('twilio_download_recording');
    expect(worker.name).toBe('twilio_download_recording');
    expect(worker.metadata?.category).toBe('twilio');
    expect(typeof (worker as unknown as { bindTwilioCaller?: unknown }).bindTwilioCaller).toBe('function');
  });

  // Story: resources/tool-placements.json and tool-placement-policy.json stay in exact 1:1 parity with all 32 Twilio tool manifests with relayable: true
  // Asked: 2026-12-17 & 2026-12-18 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Criteria 1, 9) & /mnt/sulla-files/Memory/sulla/twilio-voice-calls/BRIEF.md
  // Catches: drift between Twilio tool manifests, tool-placement-policy.json, and resources/tool-placements.json breaking relayability or placement checks
  it('matches resources/tool-placements.json and tool-placement-policy.json 1:1 for all 32 Twilio tools with relayable: true', () => {
    const placementsDoc = JSON.parse(
      readFileSync(resolve(REPO_ROOT, 'resources/tool-placements.json'), 'utf8'),
    ) as { tools: Record<string, ToolPlacementRecord> };
    const policyDoc = JSON.parse(
      readFileSync(resolve(REPO_ROOT, 'pkg/sulla-desktop/agent/tools/tool-placement-policy.json'), 'utf8'),
    ) as {
      families: { desktopRelay: { categories: string[]; placements: string[]; relayable: boolean } };
      notRelayable: string[];
    };

    expect(policyDoc.families.desktopRelay.categories).toContain('twilio');
    expect(policyDoc.families.desktopRelay.placements).toEqual(['desktop']);
    expect(policyDoc.families.desktopRelay.relayable).toBe(true);
    expect(policyDoc.notRelayable.filter(key => key.startsWith('twilio/'))).toEqual([]);

    const placementTwilioEntries = Object.entries(placementsDoc.tools)
      .filter(([, entry]) => entry.category === 'twilio');
    expect(placementTwilioEntries.map(([key]) => key).sort())
      .toEqual(EXPECTED_32_TWILIO_TOOLS.map(name => `twilio/${ name }`).sort());

    for (const manifest of twilioToolManifests) {
      const entry = placementsDoc.tools[`twilio/${ manifest.name }`];
      expect(entry, `missing placement for twilio/${ manifest.name }`).toBeDefined();
      expect(entry).toEqual({
        category:   'twilio',
        name:       manifest.name,
        placements: ['desktop'],
        relayable:  true,
        sideEffect: manifest.sideEffect,
        credential: manifest.credential,
      });
    }
  });
});

describe('ConfigApiClient & IntegrationConfigLoader refusals for native guarded Twilio', () => {
  // Story: Generic ConfigApiClient and IntegrationConfigLoader refuse/skip "twilio" alongside "clerk" so Twilio traffic can never bypass Vault authority
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Criterion 3)
  // Catches: editable REST integration definitions hijacking Twilio or ConfigApiClient executing raw Twilio calls outside TwilioAuthority
  it('refuses direct ConfigApiClient calls for twilio/clerk and skips both in IntegrationConfigLoader.loadAll', async() => {
    expect(ConfigApiClient.isNativeGuardedSlug('twilio')).toBe(true);
    expect(ConfigApiClient.isNativeGuardedSlug('clerk')).toBe(true);
    expect(ConfigApiClient.isNativeGuardedSlug('custom_rest_app')).toBe(false);

    const syntheticIntegration: LoadedIntegration = {
      name:      'Twilio',
      dir:       'database:integration_definitions/twilio',
      auth:      { api: { name: 'Twilio', base_url: 'https://api.twilio.com' } } as LoadedIntegration['auth'],
      endpoints: new Map([['get_account', { endpoint: { name: 'get_account', path: '/2010-04-01/Accounts.json', method: 'GET' } } as any]]),
    };
    const twilioConfigClient = new ConfigApiClient(syntheticIntegration, 'twilio');
    await expect(twilioConfigClient.call('get_account', {}))
      .rejects.toThrow('Use the native guarded Twilio integration.');

    const clerkConfigClient = new ConfigApiClient({ ...syntheticIntegration, name: 'Clerk' }, 'clerk');
    await expect(clerkConfigClient.call('get_account', {}))
      .rejects.toThrow('Use the native guarded Clerk integration.');

    const authYaml = 'api:\n  name: Synthetic\n  base_url: https://example.invalid\n';
    const endpointYaml = 'endpoint:\n  name: ping\n  path: /ping\n  method: GET\n';
    const listSpy = vi.spyOn(IntegrationDefinitionModel, 'list').mockResolvedValue([
      { slug: 'twilio', files: { 'twilio.v1-auth.yaml': authYaml, 'ping.yaml': endpointYaml } },
      { slug: 'clerk', files: { 'clerk.v1-auth.yaml': authYaml, 'ping.yaml': endpointYaml } },
      { slug: 'synthetic_rest', files: { 'synthetic.v1-auth.yaml': authYaml, 'ping.yaml': endpointYaml } },
    ] as any);

    try {
      const loader = new IntegrationConfigLoader();
      await loader.loadAll();
      expect(loader.getClient('twilio')).toBeUndefined();
      expect(loader.getIntegration('twilio')).toBeUndefined();
      expect(loader.getClient('clerk')).toBeUndefined();
      expect(loader.getClient('synthetic_rest')).toBeDefined();
      expect(loader.getAvailableIntegrations()).toEqual(['synthetic_rest']);
    } finally {
      listSpy.mockRestore();
    }
  });
});

describe('LocalVaultBrokerClientSupport.agentMetadataRequest Twilio scope binding', () => {
  const baseCtx: ToolExecutionContext = {
    v:          1,
    iss:        'sulla-desktop',
    aud:        'sulla-tools',
    iat:        1_700_000_000,
    exp:        Number.MAX_SAFE_INTEGER,
    sub:        '01234567-89ab-4000-a000-0123456789ab',
    agent_id:   'synthetic-agent',
    pod_id:     'desktop-main',
    thread_id:  'synthetic-thread',
    jti:        'synthetic-jti',
    request_id: 'synthetic-req',
    scopes:     ['twilio/*'],
  };

  // Story: LocalVaultBrokerClientSupport binds unbound credential_scope for "twilio" (with optional accountId) while refusing invalid refs and preserving foreign scopes for Vault enforcement
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Criteria 2, 3, 5)
  // Catches: failing to bind twilio agent-metadata scope for multi-account lookups or overwriting an already-bound foreign integration scope
  it('binds unbound credential_scope for twilio with or without accountId and leaves foreign scopes untouched', () => {
    const noAccount = LocalVaultBrokerClientSupport.agentMetadataRequest({ ...baseCtx, credential_scope: undefined }, 'twilio');
    expect(noAccount.path).toBe('/v1/broker/integrations/twilio/agent-metadata');
    expect(noAccount.input.accountId).toBeUndefined();
    expect(noAccount.input.claims.credential_scope).toEqual({ integration_id: 'twilio' });

    const withAccount = LocalVaultBrokerClientSupport.agentMetadataRequest({ ...baseCtx, credential_scope: {} as any }, 'twilio', 'beta');
    expect(withAccount.input.accountId).toBe('beta');
    expect(withAccount.input.claims.credential_scope).toEqual({ integration_id: 'twilio', account_id: 'beta' });

    // Existing account_id on an unbound scope takes precedence as the boundary.
    const preBoundAccount = LocalVaultBrokerClientSupport.agentMetadataRequest(
      { ...baseCtx, credential_scope: { account_id: 'alpha' } as any },
      'twilio',
      'beta',
    );
    expect(preBoundAccount.input.claims.credential_scope).toEqual({ integration_id: 'twilio', account_id: 'alpha' });

    // Foreign integration scope is never silently rewritten to twilio.
    const foreignScope = LocalVaultBrokerClientSupport.agentMetadataRequest(
      { ...baseCtx, credential_scope: { integration_id: 'github', account_id: 'default' } },
      'twilio',
      'alpha',
    );
    expect(foreignScope.input.claims.credential_scope).toEqual({ integration_id: 'github', account_id: 'default' });

    // Invalid accountId pattern throws VaultBrokerError 400.
    expect(() => LocalVaultBrokerClientSupport.agentMetadataRequest(baseCtx, 'twilio', '../evil'))
      .toThrowError(VaultBrokerError);
  });
});

describe('services/sulla-tools Twilio proxy 501, Idempotency-Key reservation, envelope refusal, and status propagation', () => {
  // Story: services/sulla-tools refuses generic /v1/proxy/:accountId/twilio with 501, preserves Idempotency-Key deduplication for twilio tool calls, refuses wrapped raw_request envelopes, and forwards X-Sulla-Tool-Session + 429 Retry-After
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Criteria 3, 6, 8)
  // Catches: exposing generic proxy for twilio, disabling Idempotency-Key protection on Twilio writes, or losing X-Sulla-Tool-Session / 429 Retry-After forwarding
  it('returns 501 on generic twilio proxy, enforces Idempotency-Key deduplication, rejects wrapped raw_request, and propagates 429 Retry-After', async() => {
    const signingKey = deriveCapabilitySigningKey('synthetic-sulla-tools-twilio-test-secret');
    const capturedApps: Array<{ router: { stack: Array<{ route?: { path?: string; stack: Array<{ handle: (req: Request, res: ExpressResponse, next: () => void) => Promise<unknown> }> } }> } }> = [];
    const seenIdempotencyKeys = new Set<string>();
    const desktopExecute = vi.fn(async(..._args: unknown[]) => ({ success: true, result: { sid: 'SM11111111111111111111111111111111' } }));

    vi.resetModules();
    try {
      vi.doMock('express', async(importOriginal) => {
        const real = await importOriginal<typeof import('express')>();
        const realExpress = (
          'default' in real && typeof (real as { default?: unknown }).default === 'function'
            ? (real as unknown as { default: typeof real }).default
            : real
        );
        const wrapped: any = (...args: Parameters<typeof realExpress>) => {
          const app = realExpress(...args);
          capturedApps.push(app as any);
          return app;
        };
        Object.assign(wrapped, realExpress);
        return { ...real, default: wrapped };
      });
      vi.doMock('ioredis', () => ({
        default: class FakeRedis {
          on() { return this }
          async exists() { return 0 }
          async set(key: string, _val: string, _ex?: string, _ttl?: number, nx?: string) {
            if (nx === 'NX') {
              if (seenIdempotencyKeys.has(key)) return null;
              seenIdempotencyKeys.add(key);
              return 'OK';
            }
            return 'OK';
          }
          async quit() {}
          disconnect() {}
        },
      }));
      vi.doMock('pg', () => ({
        Pool: class FakePool {
          on() { return this }
          async query() { return { rows: [] } }
          async end() {}
        },
      }));
      vi.doMock('../../../../../../services/sulla-tools/src/StartupDatabaseWait.js', () => ({
        StartupDatabaseWait: class FakeStartupDatabaseWait {
          until() { return new Promise(() => {}) }
        },
      }));
      vi.doMock('../../../../../../services/sulla-tools/src/ProcessGuard.js', () => ({
        ProcessGuard: class FakeProcessGuard {
          catchCrashes() { return this }
          handleSignals() {}
          fatal() {}
        },
      }));
      vi.doMock('../../../../../../services/sulla-tools/src/config.js', () => ({
        config: {
          port:                 3000,
          databaseUrl:          'postgres://synthetic:synthetic@127.0.0.1:5432/synthetic',
          redisUrl:             'redis://127.0.0.1:6379',
          signingKey,
          desktopExecutorUrl:   'http://desktop.invalid',
          desktopExecutorToken: 'synthetic-executor-token',
          relayUrl:             '',
          relayToken:           '',
          relayDeviceId:        '',
          requestTimeoutMs:     30_000,
        },
        validateConfig: () => {},
      }));
      vi.doMock('../../../../../../services/sulla-tools/src/catalog.js', () => ({
        initializeCatalog:        async() => {},
        listTools:                () => [],
        resolveTool:              (category: string, requested: string) => (
          category === 'twilio'
            ? {
                name:            requested.startsWith('twilio_') ? requested : `twilio_${ requested }`,
                category:        'twilio',
                description:     'Synthetic Twilio tool',
                schemaDef:       {},
                executionTarget: 'desktop-local',
                operationTypes:  ['execute'],
                deadlineMs:      TWILIO_DEADLINE_MS,
              }
            : undefined
        ),
        scopeToolExecutionContext: async(ctx: ToolExecutionContext) => ctx,
        executeCatalogTool:        async() => ({}),
      }));
      vi.doMock('../../../../../../packages/runtime-protocol/src/desktopExecutor.js', async(importOriginal) => {
        const real = await importOriginal<typeof import('../../../../../../packages/runtime-protocol/src/desktopExecutor')>();
        return {
          ...real,
          HttpDesktopExecutor: class FakeHttpDesktopExecutor {
            execute = desktopExecute;
          },
        };
      });

      await import('../../../../../../services/sulla-tools/src/index');
      const app = capturedApps[0];
      expect(app).toBeDefined();

      const proxyHandler = app.router.stack.find(layer => layer.route?.path === '/v1/proxy/:accountId/:slug')?.route?.stack[0]?.handle;
      const toolHandler = app.router.stack.find(layer => layer.route?.path === '/v1/tools/internal/:category/:tool/call')?.route?.stack[0]?.handle;
      expect(proxyHandler).toBeDefined();
      expect(toolHandler).toBeDefined();

      const makeReq = (params: Record<string, string>, body: unknown, headers: Record<string, string> = {}): Request => ({
        params,
        body,
        headers,
        header: (name: string) => headers[name.toLowerCase()],
        socket: { remoteAddress: '127.0.0.1' },
      } as unknown as Request);

      // 1. Generic proxy for twilio stays disabled with 501.
      const proxyRes = makeFakeExpressResponse();
      await proxyHandler!(makeReq({ accountId: 'alpha', slug: 'twilio' }, { path: '/2010-04-01/Accounts.json' }), proxyRes, () => {});
      expect(proxyRes.statusCode).toBe(501);
      expect(proxyRes.jsonBody).toMatchObject({ success: false, error: { code: 'proxy_unavailable' } });

      // 2. Twilio internal tool call preserves Idempotency-Key reservation (1st succeeds & forwards twilioToolSession; 2nd returns 409).
      const bearerToken = issueCapabilityToken({
        sub:    'synthetic-user',
        scopes: ['twilio/*'],
      }, signingKey);
      const commonHeaders = {
        authorization:         `Bearer ${ bearerToken }`,
        'x-sulla-tool-session': 'twilio-session-token-1',
        'idempotency-key':      'idem-send-msg-001',
      };

      const firstRes = makeFakeExpressResponse();
      await toolHandler!(
        makeReq({ category: 'twilio', tool: 'send_message' }, { to: '+15550001111', body: 'hi', accountId: 'alpha' }, commonHeaders),
        firstRes,
        () => {},
      );
      expect(firstRes.statusCode).toBe(200);
      expect(desktopExecute).toHaveBeenCalledTimes(1);
      expect(desktopExecute.mock.calls[0]?.[4]).toMatchObject({ twilioToolSession: 'twilio-session-token-1' });

      const duplicateRes = makeFakeExpressResponse();
      await toolHandler!(
        makeReq({ category: 'twilio', tool: 'send_message' }, { to: '+15550001111', body: 'hi', accountId: 'alpha' }, commonHeaders),
        duplicateRes,
        () => {},
      );
      expect(duplicateRes.statusCode).toBe(409);
      expect(duplicateRes.jsonBody).toMatchObject({ success: false, error: { code: 'duplicate_request' } });
      expect(desktopExecute).toHaveBeenCalledTimes(1);

      // 3. Wrapped { params: ... } on twilio/raw_request returns 400 invalid_twilio_envelope before forwarding.
      const wrappedRawRes = makeFakeExpressResponse();
      await toolHandler!(
        makeReq({ category: 'twilio', tool: 'raw_request' }, { params: { path: '/2010-04-01/Accounts.json' } }, {
          authorization:         `Bearer ${ bearerToken }`,
          'x-sulla-tool-session': 'twilio-session-token-1',
        }),
        wrappedRawRes,
        () => {},
      );
      expect(wrappedRawRes.statusCode).toBe(400);
      expect(wrappedRawRes.jsonBody).toMatchObject({ success: false, error: { code: 'invalid_twilio_envelope' } });
      expect(desktopExecute).toHaveBeenCalledTimes(1);

      // 4. Upstream 429 + Retry-After from desktop.execute is preserved for category 'twilio'.
      desktopExecute.mockResolvedValueOnce({
        success: false,
        error:   { code: 'twilio_rate_limited', message: 'rate limited', details: { httpStatus: 429, retryAfter: '27' } },
      } as any);
      const rateLimitRes = makeFakeExpressResponse();
      await toolHandler!(
        makeReq({ category: 'twilio', tool: 'list_numbers' }, { accountId: 'alpha' }, {
          authorization:         `Bearer ${ bearerToken }`,
          'x-sulla-tool-session': 'twilio-session-token-1',
        }),
        rateLimitRes,
        () => {},
      );
      expect(rateLimitRes.statusCode).toBe(429);
      expect(rateLimitRes.headersMap['retry-after']).toBe('27');
    } finally {
      vi.resetModules();
      vi.doUnmock('express');
      vi.doUnmock('ioredis');
      vi.doUnmock('pg');
      vi.doUnmock('../../../../../../services/sulla-tools/src/StartupDatabaseWait.js');
      vi.doUnmock('../../../../../../services/sulla-tools/src/ProcessGuard.js');
      vi.doUnmock('../../../../../../services/sulla-tools/src/config.js');
      vi.doUnmock('../../../../../../services/sulla-tools/src/catalog.js');
      vi.doUnmock('../../../../../../packages/runtime-protocol/src/desktopExecutor.js');
    }
  });
});
