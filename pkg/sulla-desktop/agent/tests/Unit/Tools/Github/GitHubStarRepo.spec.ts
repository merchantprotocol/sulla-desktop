// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  usesContainerVaultAuthority: vi.fn(() => true),
  getActiveAccountId:          vi.fn(async() => 'github-synthetic-account'),
  getIntegrationValue:         vi.fn(async() => ({ value: 'gho_synthetic_token' })),
  brokerRequestFor:            vi.fn((ctx: unknown, req: Record<string, unknown>) => ({ claims: ctx, ...req })),
  brokerExecute:               vi.fn(async(): Promise<{ status: number; headers: Record<string, string>; body: unknown }> => ({
    status:  204,
    headers: { 'x-ratelimit-remaining': '4999' },
    body:    '',
  })),
}));

vi.mock('@pkg/vault-broker', () => ({
  usesContainerVaultAuthority:   () => mocks.usesContainerVaultAuthority(),
  configuredVaultBrokerProvider: {
    requireConfiguredCredentialBroker: () => ({
      requestFor: mocks.brokerRequestFor,
      execute:    mocks.brokerExecute,
    }),
    issueLocalBrokerContext: vi.fn(),
  },
}));

vi.mock('@pkg/agent/services/IntegrationService', () => ({
  getIntegrationService: () => ({
    getActiveAccountId:  mocks.getActiveAccountId,
    getIntegrationValue: mocks.getIntegrationValue,
  }),
}));

vi.mock('@pkg/agent/database/models/SullaSettingsModel', () => ({
  SullaSettingsModel: {
    get: vi.fn(async(_key: string, fallback?: unknown) => fallback),
    set: vi.fn(async() => undefined),
  },
}));

import { createGitHubOctokit } from '@pkg/agent/tools/github/octokit';
import { GitHubStarRepoService, type GitHubStarOctokitLike } from '@pkg/agent/tools/github/GitHubStarRepoService';
import { GitHubStarRepoWorker } from '@pkg/agent/tools/github/github_star_repo';
import { githubToolManifests } from '@pkg/agent/tools/github/manifests';
import { ToolRegistry } from '@pkg/agent/tools/registry';
import { toolDecisionPort } from '@pkg/agent/tools/toolDecisionPort';
import { requiresApproval, resolveToolPlacement } from '@pkg/agent/tools/toolPlacement';

import type { ToolExecutionContext } from '@pkg/agent/tools/executionContext';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../../..');

const SYNTHETIC_GITHUB_CTX: ToolExecutionContext = {
  v:                1,
  iss:              'sulla-desktop',
  aud:              'sulla-tools',
  iat:              1_700_000_000,
  sub:              '01234567-89ab-4000-a000-0123456789ab',
  agent_id:         'agent-synthetic',
  pod_id:           'pod-synthetic',
  thread_id:        'thread-synthetic',
  request_id:       'req-synthetic',
  jti:              'jti-synthetic',
  exp:              Number.MAX_SAFE_INTEGER,
  scopes:           ['github/*'],
  credential_scope: {
    integration_id: 'github',
    account_id:     'github-synthetic-account',
  },
};

describe('createGitHubOctokit null-body status handling', () => {
  beforeEach(() => {
    mocks.usesContainerVaultAuthority.mockReturnValue(true);
    mocks.getActiveAccountId.mockResolvedValue('github-synthetic-account');
    mocks.brokerRequestFor.mockClear();
    mocks.brokerExecute.mockReset();
  });

  // Story: A user can star a repository through the vault broker without HTTP 204/205/304 empty responses crashing Response construction
  // Asked: 2026-12-18 · Source: Epic PR #4242 (Sulla Cloud Feedback, Open GitHub Star, Testimonial & Referral Funnels)
  // Catches: Octokit fetch adapter passing a non-null body to new Response() for HTTP 204, 205, or 304 and throwing TypeError or JSON parse error
  it.each([
    { status: 204, body: '' },
    { status: 205, body: {} },
  ])('constructs a valid null-body Response for HTTP $status even when broker body is non-null', async({ status, body }) => {
    mocks.brokerExecute.mockResolvedValueOnce({
      status,
      headers: { 'content-type': 'application/json' },
      body,
    });

    const octokit = await createGitHubOctokit(SYNTHETIC_GITHUB_CTX);
    const response = await octokit.request('PUT /user/starred/{owner}/{repo}', {
      owner: 'merchantprotocol',
      repo:  'sulla-desktop',
    });

    expect(response.status).toBe(status);
    expect(mocks.brokerExecute).toHaveBeenCalledOnce();
  });

  // Story: Conditional GitHub requests returning HTTP 304 through the vault broker construct a valid null-body Response instead of throwing TypeError
  // Asked: 2026-12-18 · Source: Epic PR #4242 (Sulla Cloud Feedback, Open GitHub Star, Testimonial & Referral Funnels)
  // Catches: new Response(JSON.stringify(...), { status: 304 }) throwing TypeError before Octokit handles the 304 status
  it('constructs a valid null-body Response for HTTP 304 without throwing Response TypeError or JSON parse errors', async() => {
    mocks.brokerExecute.mockResolvedValueOnce({
      status:  304,
      headers: { etag: '"synthetic-etag"' },
      body:    { ignored: true },
    });

    const octokit = await createGitHubOctokit(SYNTHETIC_GITHUB_CTX);
    let caught: unknown;
    try {
      await octokit.request('GET /repos/{owner}/{repo}', {
        owner: 'merchantprotocol',
        repo:  'sulla-desktop',
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).not.toBeInstanceOf(TypeError);
    expect(caught).not.toBeInstanceOf(SyntaxError);
    expect((caught as { status?: number })?.status).toBe(304);
  });

  // Story: A user can star merchantprotocol/sulla-desktop end-to-end through createGitHubOctokit and GitHubStarRepoService
  // Asked: 2026-12-18 · Source: Epic PR #4242 (Sulla Cloud Feedback, Open GitHub Star, Testimonial & Referral Funnels)
  // Catches: starRepoForAuthenticatedUser failing when GitHub returns 204 No Content via the vault broker
  it('completes starRepoForAuthenticatedUser cleanly on brokered 204 and fetches stargazers count on 200', async() => {
    mocks.brokerExecute
      .mockResolvedValueOnce({ status: 204, headers: {}, body: '' })
      .mockResolvedValueOnce({
        status:  200,
        headers: { 'content-type': 'application/json' },
        body:    { stargazers_count: 1337 },
      });

    const service = new GitHubStarRepoService({
      createOctokit: (ctx) => createGitHubOctokit(ctx),
    });
    const result = await service.starDefault(SYNTHETIC_GITHUB_CTX);

    expect(result).toEqual({
      starred:         true,
      method:          'github_api',
      repository:      'merchantprotocol/sulla-desktop',
      url:             'https://github.com/merchantprotocol/sulla-desktop',
      stargazersCount: 1337,
    });
  });
});

describe('GitHubStarRepoService & GitHubStarRepoWorker', () => {
  // Story: A user can star the default Sulla Desktop repository or a custom owner/repo via github_star_repo
  // Asked: 2026-12-18 · Source: Epic PR #4242 (Sulla Cloud Feedback, Open GitHub Star, Testimonial & Referral Funnels)
  // Catches: wrong default repository target, dropped custom owner/repo parameters, or failed JSON response formatting
  it('stars default merchantprotocol/sulla-desktop and custom owner/repo through the service and tool worker', async() => {
    const starRepoForAuthenticatedUser = vi.fn(async() => ({ status: 204 }));
    const getRepo = vi.fn(async({ owner, repo }: { owner: string; repo: string }) => ({
      data: { stargazers_count: owner === 'merchantprotocol' && repo === 'sulla-desktop' ? 42 : 99 },
    }));
    const fakeOctokit: GitHubStarOctokitLike = {
      activity: { starRepoForAuthenticatedUser },
      repos:    { get: getRepo },
    };
    const service = new GitHubStarRepoService({ createOctokit: async() => fakeOctokit });
    const worker = new GitHubStarRepoWorker(service);
    const manifest = githubToolManifests.find((m) => m.name === 'github_star_repo')!;
    worker.schemaDef = manifest.schemaDef;
    toolDecisionPort.register({ requiresApproval: vi.fn(async() => false), request: vi.fn() });

    const defaultCall = await worker.call({});
    expect(defaultCall.success).toBe(true);
    expect(JSON.parse(String(defaultCall.result))).toEqual({
      starred:         true,
      method:          'github_api',
      repository:      'merchantprotocol/sulla-desktop',
      url:             'https://github.com/merchantprotocol/sulla-desktop',
      stargazersCount: 42,
    });
    expect(starRepoForAuthenticatedUser).toHaveBeenCalledWith({
      owner: 'merchantprotocol',
      repo:  'sulla-desktop',
    });

    const customCall = await worker.call({ owner: 'acme-org', repo: 'widget.js' });
    expect(customCall.success).toBe(true);
    expect(JSON.parse(String(customCall.result))).toEqual({
      starred:         true,
      method:          'github_api',
      repository:      'acme-org/widget.js',
      url:             'https://github.com/acme-org/widget.js',
      stargazersCount: 99,
    });
    expect(starRepoForAuthenticatedUser).toHaveBeenLastCalledWith({
      owner: 'acme-org',
      repo:  'widget.js',
    });
  });

  // Story: A user still receives a successful star result even when fetching the updated stargazers_count fails
  // Asked: 2026-12-18 · Source: Epic PR #4242 (Sulla Cloud Feedback, Open GitHub Star, Testimonial & Referral Funnels)
  // Catches: non-critical repos.get error turning a completed star action into a false failure
  it('succeeds with undefined stargazersCount when repos.get throws after starring', async() => {
    const service = new GitHubStarRepoService({
      createOctokit: async() => ({
        activity: { starRepoForAuthenticatedUser: vi.fn(async() => undefined) },
        repos:    { get: vi.fn(async() => { throw new Error('rate limit on count'); }) },
      }),
    });

    const result = await service.starDefault();
    expect(result).toEqual({
      starred:         true,
      method:          'github_api',
      repository:      'merchantprotocol/sulla-desktop',
      url:             'https://github.com/merchantprotocol/sulla-desktop',
      stargazersCount: undefined,
    });
  });

  // Story: Malformed repository owner/repo segments are rejected before making GitHub API calls or opening a URL
  // Asked: 2026-12-18 · Source: Epic PR #4242 (Sulla Cloud Feedback, Open GitHub Star, Testimonial & Referral Funnels)
  // Catches: path traversal or URL injection via owner/repo inputs
  it.each([
    { owner: '../evil', repo: 'repo' },
    { owner: 'merchantprotocol', repo: 'a/b' },
    { owner: '  ', repo: 'sulla-desktop' },
    { owner: '.', repo: 'sulla-desktop' },
    { owner: '..', repo: 'sulla-desktop' },
    { owner: 'merchantprotocol', repo: 'repo?foo=1' },
  ])('rejects invalid repository segments $owner / $repo without calling octokit or openUrl', async(input) => {
    const createOctokit = vi.fn();
    const openUrl = vi.fn();
    const service = new GitHubStarRepoService({ createOctokit, openUrl });

    await expect(service.starRepo(input)).rejects.toThrow(/Invalid GitHub (owner|repo)/);
    expect(createOctokit).not.toHaveBeenCalled();
    expect(openUrl).not.toHaveBeenCalled();
  });

  // Story: A user without GitHub connected or with an under-scoped token falls back cleanly to opening the repo page
  // Asked: 2026-12-18 · Source: Epic PR #4242 (Sulla Cloud Feedback, Open GitHub Star, Testimonial & Referral Funnels)
  // Catches: crashing instead of falling back to browser when GitHub account is missing or token gets 403/404
  it('falls back to opening the repository URL when GitHub is not connected or token lacks star scope', async() => {
    const openUrl = vi.fn(async() => undefined);

    const disconnectedService = new GitHubStarRepoService({
      createOctokit: async() => {
        throw new Error(GitHubStarRepoService.MISSING_ACCOUNT_ERROR_MESSAGE);
      },
      openUrl,
    });
    const disconnectedResult = await disconnectedService.starDefault();
    expect(disconnectedResult).toEqual({
      starred:        false,
      method:         'browser_fallback',
      fallbackOpened: true,
      repository:     'merchantprotocol/sulla-desktop',
      url:            'https://github.com/merchantprotocol/sulla-desktop',
      reason:         'github_not_connected',
      hint:           GitHubStarRepoService.FALLBACK_HINT,
    });
    expect(openUrl).toHaveBeenCalledWith('https://github.com/merchantprotocol/sulla-desktop');

    // HTTP 403 and 404 from starRepoForAuthenticatedUser fall back with github_token_missing_star_scope.
    for (const status of [403, 404]) {
      openUrl.mockClear();
      const missingScopeService = new GitHubStarRepoService({
        createOctokit: async() => ({
          activity: {
            starRepoForAuthenticatedUser: async() => {
              throw Object.assign(new Error('Resource not accessible'), { status });
            },
          },
        }),
        openUrl,
      });
      const res = await missingScopeService.starRepo({ owner: 'acme', repo: 'demo' });
      expect(res).toMatchObject({
        starred:        false,
        method:         'browser_fallback',
        fallbackOpened: true,
        repository:     'acme/demo',
        url:            'https://github.com/acme/demo',
        reason:         'github_token_missing_star_scope',
      });
      expect(openUrl).toHaveBeenCalledWith('https://github.com/acme/demo');
    }

    // openFallback: false suppresses browser launch while still reporting fallback metadata.
    openUrl.mockClear();
    const quietResult = await disconnectedService.starRepo({ openFallback: false });
    expect(quietResult).toMatchObject({
      starred:        false,
      method:         'browser_fallback',
      fallbackOpened: false,
      reason:         'github_not_connected',
    });
    expect(openUrl).not.toHaveBeenCalled();

    // openUrl failure is absorbed into fallbackOpened: false rather than throwing.
    const failingOpenService = new GitHubStarRepoService({
      createOctokit: async() => { throw new Error('GitHub is not connected in the vault'); },
      openUrl:       async() => { throw new Error('window unavailable'); },
    });
    const failedOpenResult = await failingOpenService.starDefault();
    expect(failedOpenResult).toMatchObject({
      starred:        false,
      method:         'browser_fallback',
      fallbackOpened: false,
      reason:         'github_not_connected',
    });
  });

  // Story: Verified credential scope mismatches and unexpected server errors fail closed instead of silently falling back to browser
  // Asked: 2026-12-18 · Source: Epic PR #4242 (Sulla Cloud Feedback, Open GitHub Star, Testimonial & Referral Funnels)
  // Catches: security scope violations or 500 outages being masked as benign browser fallbacks
  it('fails closed on credential scope mismatch errors and 500 API errors without opening the browser', async() => {
    const openUrl = vi.fn();
    const scopeMismatchMessages = [
      'Verified credential scope does not match the selected tool target',
      'GitHub vault routing requires a signed credential scope for the active account',
      'GitHub vault routing requires a verified tool execution context',
    ];

    for (const message of scopeMismatchMessages) {
      const service = new GitHubStarRepoService({
        createOctokit: async() => { throw new Error(message); },
        openUrl,
      });
      await expect(service.starDefault()).rejects.toThrow(message);
    }

    const serverErrorService = new GitHubStarRepoService({
      createOctokit: async() => ({
        activity: {
          starRepoForAuthenticatedUser: async() => {
            throw Object.assign(new Error('Internal Server Error'), { status: 500 });
          },
        },
      }),
      openUrl,
    });
    const worker = new GitHubStarRepoWorker(serverErrorService);
    toolDecisionPort.register({ requiresApproval: vi.fn(async() => false), request: vi.fn() });
    const workerResult = await worker.call({});

    expect(workerResult.success).toBe(false);
    expect(String(workerResult.result)).toContain('Internal Server Error');
    expect(openUrl).not.toHaveBeenCalled();
  });

  // Story: github_star_repo has zero local consent gate (sideEffect: 'write', local requiresApproval false) and matches resources/tool-placements.json
  // Asked: 2026-12-18 · Source: Epic PR #4242 (Sulla Cloud Feedback, Open GitHub Star, Testimonial & Referral Funnels)
  // Catches: github_star_repo accidentally requiring a local human approval modal or drifting from tool-placements.json
  it('registers github_star_repo with sideEffect write, zero local consent gate, and placement catalog parity', async() => {
    const manifest = githubToolManifests.find((m) => m.name === 'github_star_repo');
    expect(manifest).toBeDefined();

    const placement = resolveToolPlacement(manifest!);
    expect(placement).toEqual({
      placements: ['desktop', 'cloud', 'mobile'],
      relayable:  true,
      sideEffect: 'write',
      credential: { integration: 'github' },
    });
    expect(requiresApproval(placement.sideEffect)).toBe(false);
    expect(requiresApproval(placement.sideEffect, { relayed: true })).toBe(true);

    const catalogJson = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, 'resources/tool-placements.json'), 'utf8'),
    ) as { tools: Record<string, unknown> };
    expect(catalogJson.tools['github/github_star_repo']).toEqual({
      category:   'github',
      name:       'github_star_repo',
      placements: ['desktop', 'cloud', 'mobile'],
      relayable:  true,
      sideEffect: 'write',
      credential: { integration: 'github' },
    });

    const registry = new ToolRegistry();
    registry.registerManifests([manifest!]);
    const tool = await registry.createToolForCategory('github', 'star_repo');
    expect(tool.name).toBe('github_star_repo');
  });
});
