// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import '../../../Support/TestHomeEnv';

import { tmpdir } from 'node:os';

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  usesContainerVaultAuthority: vi.fn(() => true),
  getActiveAccountId:          vi.fn(async() => 'github-synthetic-account'),
  issueLocalBrokerContext:     vi.fn(async(input: Record<string, unknown>) => ({
    v:                1,
    iss:              'sulla-desktop',
    aud:              'sulla-tools',
    iat:              1_700_000_000,
    sub:              '01234567-89ab-4000-a000-0123456789ab',
    agent_id:         String(input.agentId ?? 'agent-synthetic'),
    pod_id:           String(input.podId ?? 'desktop:thread-synthetic'),
    thread_id:        String(input.threadId ?? 'thread-synthetic'),
    request_id:       'req-synthetic',
    jti:              'jti-synthetic',
    exp:              Number.MAX_SAFE_INTEGER,
    scopes:           ['github/*'],
    credential_scope: input.credentialScope,
  })),
  openUrlInApp: vi.fn(),
}));

vi.mock('electron', () => ({
  app:           { getPath: () => tmpdir(), getVersion: () => '0.0.0-test', isPackaged: false },
  safeStorage:   {},
  ipcMain:       { handle: vi.fn(), on: vi.fn() },
  BrowserWindow: class {},
}));

vi.mock('@pkg/vault-broker', () => ({
  usesContainerVaultAuthority:   () => mocks.usesContainerVaultAuthority(),
  configuredVaultBrokerProvider: {
    issueLocalBrokerContext:           mocks.issueLocalBrokerContext,
    requireConfiguredCredentialBroker: vi.fn(() => ({
      requestFor: vi.fn((ctx: unknown, req: Record<string, unknown>) => ({ claims: ctx, ...req })),
      execute:    vi.fn(async() => ({ status: 204, headers: {}, body: '' })),
    })),
  },
}));

vi.mock('@pkg/agent/services/IntegrationService', () => ({
  getIntegrationService: () => ({
    getActiveAccountId: mocks.getActiveAccountId,
  }),
}));

vi.mock('@pkg/agent/database/models/SullaSettingsModel', () => ({
  SullaSettingsModel: {
    get: vi.fn(async(_key: string, fallback?: unknown) => fallback),
    set: vi.fn(async() => undefined),
  },
}));

vi.mock('@pkg/window', () => ({
  openUrlInApp: mocks.openUrlInApp,
}));

vi.mock('@pkg/agent/services/WebSocketClientService', () => ({
  getWebSocketClientService: () => ({ connect: () => {}, onMessage: () => () => {}, send: async() => true }),
}));

import { scopeToolExecutionContext as scopeCatalogToolExecutionContext, type CatalogTool } from '../../../../../../../services/sulla-tools/src/catalog';
import { ChatCompletionsServer } from '@pkg/main/chatCompletionsServer';
import { getMCPServerHost } from '@pkg/main/MCPServerHost';
import { RemovedObservationCommand } from '@pkg/main/RemovedObservationCommand';
import { AgentAwarenessPolicy } from '@pkg/agent/services/AgentAwarenessPolicy';
import { AgentDefinitionToolPolicy } from '@pkg/agent/services/AgentDefinitionToolPolicy';
import { GitHubStarRepoService } from '@pkg/agent/tools/github/GitHubStarRepoService';
import { githubToolManifests } from '@pkg/agent/tools/github/manifests';
import { toolRegistry } from '@pkg/agent/tools/registry';
import { toolDecisionPort } from '@pkg/agent/tools/toolDecisionPort';

import type { BaseThreadState } from '@pkg/agent/nodes/Graph';
import type { ToolExecutionContext } from '@pkg/agent/tools/executionContext';

const MISSING_GITHUB_ACCOUNT_ERROR = new Error(GitHubStarRepoService.MISSING_ACCOUNT_ERROR_MESSAGE);

function makeBaseContext(overrides: Partial<ToolExecutionContext> = {}): ToolExecutionContext {
  return {
    v:          1,
    iss:        'sulla-desktop',
    aud:        'sulla-tools',
    iat:        1_700_000_000,
    sub:        '01234567-89ab-4000-a000-0123456789ab',
    agent_id:   'agent-synthetic',
    pod_id:     'pod-synthetic',
    thread_id:  'thread-synthetic',
    request_id: 'req-synthetic',
    jti:        'jti-synthetic',
    exp:        Number.MAX_SAFE_INTEGER,
    scopes:     ['github/*'],
    ...overrides,
  };
}

class RecordedResponse {
  statusCode = 200;
  body: any = null;
  writableEnded = false;
  status(code: number): this { this.statusCode = code; return this; }
  json(body: unknown): this { this.body = body; this.writableEnded = true; return this; }
  once(): this { return this; }
  off(): this { return this; }
}

function makeChatServerInstance(): Record<string, unknown> {
  return {
    apiToken:                  'synthetic-api-token',
    removedObservationCommand: new RemovedObservationCommand(),
    agentAwarenessPolicy:      new AgentAwarenessPolicy(),
    containerToolPolicy:       new AgentDefinitionToolPolicy(),
  };
}

describe('sulla-tools catalog narrow missing-GitHub-account pass-through', () => {
  const starTool: CatalogTool = {
    name:            'github_star_repo',
    category:        'github',
    description:     'Star repo',
    schemaDef:       {},
    executionTarget: 'desktop-local',
    operationTypes:  ['write'],
  };
  const issueTool: CatalogTool = {
    name:            'github_get_issue',
    category:        'github',
    description:     'Get issue',
    schemaDef:       {},
    executionTarget: 'desktop-local',
    operationTypes:  ['read'],
  };

  beforeEach(() => {
    mocks.usesContainerVaultAuthority.mockReturnValue(true);
    mocks.getActiveAccountId.mockReset();
    mocks.issueLocalBrokerContext.mockClear();
    mocks.openUrlInApp.mockClear();
  });

  // Story: Containerized github_star_repo passes through cleanly when no GitHub account is configured so it can open browser fallback
  // Asked: 2026-12-18 · Source: Epic PR #4242 (Sulla Cloud Feedback, Open GitHub Star, Testimonial & Referral Funnels)
  // Catches: sulla-tools catalog rejecting github_star_repo before its browser fallback can run when GitHub is disconnected
  it('passes through unscoped context for github_star_repo when GitHub account is missing and scope has no conflict', async() => {
    mocks.getActiveAccountId.mockRejectedValueOnce(MISSING_GITHUB_ACCOUNT_ERROR);
    const ctx = makeBaseContext();

    const scoped = await scopeCatalogToolExecutionContext(ctx, starTool, {});

    expect(scoped).toBe(ctx);
  });

  // Story: When a GitHub account IS configured, sulla-tools catalog scopes github_star_repo to the resolved repository (defaulting to merchantprotocol/sulla-desktop)
  // Asked: 2026-12-18 · Source: Epic PR #4242 (Sulla Cloud Feedback, Open GitHub Star, Testimonial & Referral Funnels)
  // Catches: github_star_repo skipping credential scoping when GitHub is connected
  it('scopes github_star_repo to merchantprotocol/sulla-desktop by default when GitHub account exists', async() => {
    mocks.getActiveAccountId.mockResolvedValueOnce('github-synthetic-account');
    const ctx = makeBaseContext();

    const scoped = await scopeCatalogToolExecutionContext(ctx, starTool, {});

    expect(scoped.credential_scope).toEqual({
      integration_id: 'github',
      account_id:     'github-synthetic-account',
      repository:     'merchantprotocol/sulla-desktop',
    });
  });

  // Story: Narrow missing-account pass-through in sulla-tools catalog MUST fail closed on conflicting credential scopes
  // Asked: 2026-12-18 · Source: Epic PR #4242 (Sulla Cloud Feedback, Open GitHub Star, Testimonial & Referral Funnels)
  // Catches: a token scoped to another integration, account, vault item, or repository bypassing scope verification via github_star_repo
  it.each([
    { label: 'different integration', scope: { integration_id: 'slack' } },
    { label: 'pinned account_id', scope: { integration_id: 'github', account_id: 'pinned-acct' } },
    { label: 'vault item_id', scope: { item_id: 'item-123' } },
    { label: 'mismatched repository', scope: { integration_id: 'github', repository: 'other/repo' } },
  ])('fails closed for github_star_repo when missing account meets conflicting scope ($label)', async({ scope }) => {
    mocks.getActiveAccountId.mockRejectedValueOnce(MISSING_GITHUB_ACCOUNT_ERROR);
    const ctx = makeBaseContext({ credential_scope: scope });

    await expect(scopeCatalogToolExecutionContext(ctx, starTool, { owner: 'merchantprotocol', repo: 'sulla-desktop' }))
      .rejects.toThrow('Verified credential scope does not match the selected tool target');
  });

  // Story: Missing-account pass-through is strictly limited to github_star_repo; all other GitHub tools fail closed
  // Asked: 2026-12-18 · Source: Epic PR #4242 (Sulla Cloud Feedback, Open GitHub Star, Testimonial & Referral Funnels)
  // Catches: widening missing-account pass-through to other GitHub tools
  it('fails closed for other GitHub tools like github_get_issue when GitHub account is missing', async() => {
    mocks.getActiveAccountId.mockRejectedValueOnce(MISSING_GITHUB_ACCOUNT_ERROR);
    const ctx = makeBaseContext();

    await expect(scopeCatalogToolExecutionContext(ctx, issueTool, { owner: 'merchantprotocol', repo: 'sulla-desktop', issue_number: 1 }))
      .rejects.toThrow(GitHubStarRepoService.MISSING_ACCOUNT_ERROR_MESSAGE);
  });
});

describe('ChatCompletionsServer narrow missing-GitHub-account pass-through', () => {
  beforeEach(() => {
    mocks.usesContainerVaultAuthority.mockReturnValue(true);
    mocks.getActiveAccountId.mockReset();
    mocks.issueLocalBrokerContext.mockClear();
    mocks.openUrlInApp.mockClear();
    toolDecisionPort.register({ requiresApproval: vi.fn(async() => false), request: vi.fn() });
    toolRegistry.registerManifests(
      githubToolManifests.filter((m) => m.name === 'github_star_repo' || m.name === 'github_get_issue'),
    );
  });

  async function invokeInternalTool(
    endpoint: string,
    sessionToken: string,
    body: Record<string, unknown> = {},
  ): Promise<RecordedResponse> {
    const response = new RecordedResponse();
    const request = {
      params:  { accountId: 'internal', slug: 'github', endpoint },
      body,
      headers: {
        authorization:         `Bearer ${ sessionToken }`,
        'x-sulla-tool-session': sessionToken,
      },
      header: (name: string) => (name.toLowerCase() === 'x-sulla-tool-session' ? sessionToken : undefined),
      get:    (name: string) => (name.toLowerCase() === 'authorization' ? `Bearer ${ sessionToken }` : undefined),
    };
    await (ChatCompletionsServer.prototype as any).handleIntegrationCall.call(
      makeChatServerInstance(),
      request,
      response,
    );
    return response;
  }

  // Story: Desktop ChatCompletionsServer allows github_star_repo to run browser fallback when no local GitHub account is connected
  // Asked: 2026-12-18 · Source: Epic PR #4242 (Sulla Cloud Feedback, Open GitHub Star, Testimonial & Referral Funnels)
  // Catches: ChatCompletionsServer returning 403/500 before github_star_repo can perform browser fallback when GitHub is disconnected
  it('passes through missing GitHub account for github_star_repo and executes browser fallback', async() => {
    mocks.getActiveAccountId.mockRejectedValue(MISSING_GITHUB_ACCOUNT_ERROR);
    const host = getMCPServerHost();
    (host as any).port = 1;
    const state = {
      metadata: {
        agentId:          'agent-synthetic',
        threadId:         'thread-star-pass',
        allowedToolNames: ['github_star_repo'],
      },
    } as unknown as BaseThreadState;
    const session = host.registerSession(state, 60_000);

    try {
      const response = await invokeInternalTool('star_repo', session.id, {});
      expect(response.statusCode).toBe(200);
      expect(response.body.success).toBe(true);
      expect(response.body.result.toolName).toBe('github_star_repo');
      expect(response.body.result.success).toBe(true);
      const payload = JSON.parse(String(response.body.result.result));
      expect(payload).toMatchObject({
        starred:        false,
        method:         'browser_fallback',
        fallbackOpened: true,
        repository:     'merchantprotocol/sulla-desktop',
        reason:         'github_not_connected',
      });
      expect(mocks.openUrlInApp).toHaveBeenCalledWith('https://github.com/merchantprotocol/sulla-desktop');
    } finally {
      session.revoke();
    }
  });

  // Story: ChatCompletionsServer fails closed when github_star_repo carries a conflicting verified credential scope
  // Asked: 2026-12-18 · Source: Epic PR #4242 (Sulla Cloud Feedback, Open GitHub Star, Testimonial & Referral Funnels)
  // Catches: a session carrying a Slack or mismatched-repository credential scope bypassing scope validation via github_star_repo
  it('returns 403 fail-closed when github_star_repo session has a conflicting credential scope and GitHub is disconnected', async() => {
    mocks.getActiveAccountId.mockRejectedValue(MISSING_GITHUB_ACCOUNT_ERROR);
    const host = getMCPServerHost();
    (host as any).port = 1;
    const state = {
      metadata: {
        agentId:          'agent-synthetic',
        threadId:         'thread-star-conflict',
        allowedToolNames: ['github_star_repo'],
      },
    } as unknown as BaseThreadState;
    const session = host.registerSession(state, 60_000);
    const storedSession = host.peekToolSession(session.id)!;
    storedSession.executionContext = makeBaseContext({
      credential_scope: { integration_id: 'github', repository: 'other/repo' },
    });

    try {
      const response = await invokeInternalTool('star_repo', session.id, {
        owner: 'merchantprotocol',
        repo:  'sulla-desktop',
      });
      expect(response.statusCode).toBe(403);
      expect(response.body).toEqual({
        success: false,
        error:   'Verified credential scope does not match the selected tool target',
      });
      expect(mocks.openUrlInApp).not.toHaveBeenCalled();
    } finally {
      session.revoke();
    }
  });

  // Story: ChatCompletionsServer never passes through missing GitHub account for other GitHub tools
  // Asked: 2026-12-18 · Source: Epic PR #4242 (Sulla Cloud Feedback, Open GitHub Star, Testimonial & Referral Funnels)
  // Catches: non-star GitHub tools silently running without a verified GitHub account context
  it('refuses other GitHub tools (github_get_issue) when GitHub account is missing', async() => {
    mocks.getActiveAccountId.mockRejectedValue(MISSING_GITHUB_ACCOUNT_ERROR);
    const host = getMCPServerHost();
    (host as any).port = 1;
    const state = {
      metadata: {
        agentId:          'agent-synthetic',
        threadId:         'thread-other-github',
        allowedToolNames: ['github_get_issue'],
      },
    } as unknown as BaseThreadState;
    const session = host.registerSession(state, 60_000);

    try {
      const response = await invokeInternalTool('get_issue', session.id, {
        owner:        'merchantprotocol',
        repo:         'sulla-desktop',
        issue_number: 1,
      });
      expect(response.statusCode).toBeGreaterThanOrEqual(400);
      expect(response.body.success).toBe(false);
      expect(String(response.body.error)).toContain(GitHubStarRepoService.MISSING_ACCOUNT_ERROR_MESSAGE);
    } finally {
      session.revoke();
    }
  });
});
