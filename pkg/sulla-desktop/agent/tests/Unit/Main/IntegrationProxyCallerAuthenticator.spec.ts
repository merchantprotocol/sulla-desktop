// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';

// Heavy collaborators sit behind ports; the real auth rules, token signing and slug policy run unmocked.
vi.mock('@pkg/agent/services/GraphRegistry', () => ({ GraphRegistry: { get: () => undefined } }));
vi.mock('@pkg/agent/tools/credentialScope', () => ({ scopeToolExecutionContextToAccount: vi.fn() }));

import { deriveCapabilitySigningKey, issueCapabilityToken } from '@pkg/runtime/capabilityToken';

import {
  IntegrationProxyAuthError,
  IntegrationProxyCallerAuthenticator,
  type IntegrationProxyHttpRequest,
} from '../../../../main/IntegrationProxyCallerAuthenticator';

const INSTALL_TOKEN = 'synthetic-installation-token-0123456789abcdef0123456789abcdef';
const SIGNING_KEY = deriveCapabilitySigningKey(INSTALL_TOKEN);
const TARGET = { accountId: 'team-a', slug: 'slack' } as const;
const LOOPBACK = { remoteAddress: '127.0.0.1' };

const nowSeconds = () => Math.floor(Date.now() / 1000);

function containerContext(overrides: Record<string, unknown> = {}) {
  return {
    v:        1,
    iss:      'sulla-desktop',
    aud:      'sulla-tools',
    iat:      nowSeconds() - 10,
    exp:      nowSeconds() + 600,
    sub:      'synthetic-sub',
    agent_id: 'synthetic-agent',
    pod_id:   'synthetic-pod',
    thread_id: 'thread-ctx-1',
    jti:      'jti-session-1',
    scopes:   ['*'],
    ...overrides,
  };
}

function session(overrides: Record<string, unknown> = {}) {
  return {
    clerk:            'ordinary',
    id:               'session-id',
    clerkGeneration:  'gen-1',
    state:            { metadata: { threadId: 'thread-meta-1', wsChannel: 'channel-meta-1' } },
    createdAt:        Date.now(),
    lastUsedAt:       Date.now(),
    expiresAt:        Date.now() + 60_000,
    ttlMs:            60_000,
    executionContext: containerContext(),
    ...overrides,
  };
}

function capability(claims: Record<string, unknown> = {}, scopes: string[] = ['integration_proxy/request']) {
  return issueCapabilityToken({
    sub:              'synthetic-sub',
    agent_id:         'synthetic-agent',
    pod_id:           'synthetic-pod',
    thread_id:        'thread-cap-1',
    credential_scope: { integration_id: TARGET.slug, account_id: TARGET.accountId },
    scopes,
    ...claims,
  } as never, SIGNING_KEY);
}

function build(sessions: Record<string, unknown> = {}, installationToken: string | null = INSTALL_TOKEN) {
  return new IntegrationProxyCallerAuthenticator({
    sessions:          { getToolSession: token => (sessions[token] ?? null) as never },
    installationToken: () => installationToken,
    // Mirrors the real narrowing: stamps the account scope, rejects a conflicting verified scope.
    scopeToAccount:    async(ctx, integrationId, accountId) => {
      const existing = ctx.credential_scope;
      if (existing && (existing.integration_id !== integrationId || existing.account_id !== accountId)) {
        throw new Error('Verified credential scope does not match the selected tool target');
      }
      return { ...ctx, credential_scope: { integration_id: integrationId, account_id: accountId } };
    },
  });
}

function request(headers: Record<string, string | string[]>, socket: IntegrationProxyHttpRequest['socket'] = LOOPBACK): IntegrationProxyHttpRequest {
  return { path: '/v1/proxy/team-a/slack', headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])), socket };
}

const bearer = (token: string) => ({ authorization: `Bearer ${ token }` });

async function rejection(promise: Promise<unknown>): Promise<IntegrationProxyAuthError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(IntegrationProxyAuthError);
    return error as IntegrationProxyAuthError;
  }
  throw new Error('Expected the proxy caller to be rejected');
}

// Story: An agent call to the generic Vault proxy is attributed to the live agent session that made it, so approvals and audit name the right agent and thread
// Asked: 2026-12-21 · Source: Vault proxy/redaction epic #4355 brief (agent_session mode)
// Catches: a session caller being treated as anonymous, or as a different thread/agent
describe('integration proxy caller: agent_session mode', () => {
  it('accepts a tool session sent in X-Sulla-Tool-Session with the installation token as bearer', async() => {
    const auth = build({ 'tool-session-token': session() });
    const caller = await auth.authenticateHttpRequest(
      request({ 'X-Sulla-Tool-Session': 'tool-session-token', ...bearer(INSTALL_TOKEN) }),
      TARGET,
    );
    expect(caller).toMatchObject({ mode: 'agent_session', threadId: 'thread-ctx-1', wsChannel: 'channel-meta-1' });
    expect(caller.executionContext).toMatchObject({ agent_id: 'synthetic-agent', pod_id: 'synthetic-pod', credential_scope: { integration_id: 'slack', account_id: 'team-a' } });
  });

  it('accepts a tool session used directly as the bearer token', async() => {
    const auth = build({ 'tool-session-token': session() });
    const caller = await auth.authenticateHttpRequest(request(bearer('tool-session-token')), TARGET);
    expect(caller).toMatchObject({ mode: 'agent_session', threadId: 'thread-ctx-1' });
  });

  it('rejects a session header paired with a bearer that is neither the installation token, the session token, nor a valid capability', async() => {
    const auth = build({ 'tool-session-token': session() });
    const error = await rejection(auth.authenticateHttpRequest(
      request({ 'X-Sulla-Tool-Session': 'tool-session-token', ...bearer('someone-elses-bearer') }),
      TARGET,
    ));
    expect(error.statusCode).toBe(401);
  });

  it('rejects a session header whose capability bearer belongs to a different agent', async() => {
    const auth = build({ 'tool-session-token': session() });
    const otherAgent = capability({ agent_id: 'another-agent', jti: 'jti-session-1' });
    const error = await rejection(auth.authenticateHttpRequest(
      request({ 'X-Sulla-Tool-Session': 'tool-session-token', ...bearer(otherAgent) }),
      TARGET,
    ));
    expect(error).toMatchObject({ statusCode: 403, code: 'identity_mismatch' });
  });

  it('never falls back to another mode when an explicit session header names an unknown session', async() => {
    const auth = build({});
    const error = await rejection(auth.authenticateHttpRequest(
      request({ 'X-Sulla-Tool-Session': 'unknown', ...bearer(INSTALL_TOKEN) }),
      TARGET,
    ));
    expect(error).toMatchObject({ statusCode: 401, code: 'expired_tool_session' });
  });

  it('rejects duplicate X-Sulla-Tool-Session headers', async() => {
    const auth = build({ a: session(), b: session() });
    const error = await rejection(auth.authenticateHttpRequest(
      request({ 'X-Sulla-Tool-Session': ['a', 'b'], ...bearer(INSTALL_TOKEN) }),
      TARGET,
    ));
    expect(error).toMatchObject({ statusCode: 401, code: 'invalid_tool_session' });
  });

  it('rejects an ordinary (container) session that carries no verified execution context', async() => {
    const auth = build({ 'tool-session-token': session({ executionContext: undefined }) });
    const error = await rejection(auth.authenticateHttpRequest(request(bearer('tool-session-token')), TARGET));
    expect(error).toMatchObject({ statusCode: 401, code: 'expired_tool_session' });
  });

  it('rejects an expired session and a session whose verified context has expired', async() => {
    const auth = build({
      stale: session({ expiresAt: Date.now() - 1 }),
      pastExp: session({ executionContext: containerContext({ exp: nowSeconds() - 5 }) }),
    });
    expect((await rejection(auth.authenticateHttpRequest(request(bearer('stale')), TARGET))).statusCode).toBe(401);
    expect((await rejection(auth.authenticateHttpRequest(request(bearer('pastExp')), TARGET))).statusCode).toBe(401);
  });

  it('rejects a session that is not allowed to call integration_proxy/request', async() => {
    const auth = build({ narrow: session({ executionContext: containerContext({ scopes: ['slack/*'] }) }) });
    const error = await rejection(auth.authenticateHttpRequest(request(bearer('narrow')), TARGET));
    expect(error).toMatchObject({ statusCode: 403, code: 'scope' });
  });

  it('rejects a session pinned to a different account than the requested target', async() => {
    const auth = build({ other: session({ executionContext: containerContext({ credential_scope: { integration_id: 'slack', account_id: 'team-b' } }) }) });
    const error = await rejection(auth.authenticateHttpRequest(request(bearer('other')), TARGET));
    expect(error).toMatchObject({ statusCode: 403, code: 'credential_scope' });
  });
});

// Story: Claude Code running on this Mac (a host-local session, no container identity) can still use the Vault proxy, and gets the local default identity instead of an invented agent
// Asked: 2026-12-21 · Source: Vault proxy/redaction epic #4355 brief (host-local tool sessions accepted as agent_session)
// Catches: host-local sessions bounced with 401, or being handed a synthetic agent_id/executionContext
describe('integration proxy caller: host-local sessions', () => {
  const hostLocal = () => session({ clerk: 'local', executionContext: undefined });

  it('accepts a local session without container context via bearer, with thread and channel from session metadata and no execution context', async() => {
    const auth = build({ 'local-token': hostLocal() });
    const caller = await auth.authenticateHttpRequest(request(bearer('local-token')), TARGET);
    expect(caller).toMatchObject({ mode: 'agent_session', threadId: 'thread-meta-1', wsChannel: 'channel-meta-1' });
    expect(caller.executionContext).toBeUndefined();
  });

  it('accepts it through X-Sulla-Tool-Session when the bearer is the installation token or the session token', async() => {
    const auth = build({ 'local-token': hostLocal() });
    for (const token of [INSTALL_TOKEN, 'local-token']) {
      const caller = await auth.authenticateHttpRequest(
        request({ 'X-Sulla-Tool-Session': 'local-token', ...bearer(token) }),
        TARGET,
      );
      expect(caller.mode).toBe('agent_session');
      expect(caller.executionContext).toBeUndefined();
    }
  });

  it('rejects a local session header paired with an unrelated bearer', async() => {
    const auth = build({ 'local-token': hostLocal() });
    const error = await rejection(auth.authenticateHttpRequest(
      request({ 'X-Sulla-Tool-Session': 'local-token', ...bearer(capability()) }),
      TARGET,
    ));
    expect(error).toMatchObject({ statusCode: 401, code: 'invalid_session_binding' });
  });

  it('rejects an expired local session', async() => {
    const auth = build({ 'local-token': session({ clerk: 'local', executionContext: undefined, expiresAt: Date.now() - 1 }) });
    const error = await rejection(auth.authenticateHttpRequest(request(bearer('local-token')), TARGET));
    expect(error.statusCode).toBe(401);
  });
});

// Story: An agent with a capability token can reach exactly the one integration account the token was issued for, and nothing else
// Asked: 2026-12-21 · Source: Vault proxy/redaction epic #4355 brief (agent_capability exact scope)
// Catches: a capability for one account (or any account) being accepted for another account or integration
describe('integration proxy caller: agent_capability mode', () => {
  it('accepts a capability bound to the exact (account, slug) and attributes the call to its agent and thread', async() => {
    const caller = await build().authenticateHttpRequest(request(bearer(capability())), TARGET);
    expect(caller).toMatchObject({ mode: 'agent_capability', threadId: 'thread-cap-1' });
    expect(caller.executionContext).toMatchObject({ agent_id: 'synthetic-agent', pod_id: 'synthetic-pod' });
  });

  it('rejects a capability bound to a different account of the same integration', async() => {
    const token = capability({ credential_scope: { integration_id: 'slack', account_id: 'team-b' } });
    const error = await rejection(build().authenticateHttpRequest(request(bearer(token)), TARGET));
    expect(error).toMatchObject({ statusCode: 403, code: 'credential_scope' });
  });

  it('rejects a capability bound to a different integration with the same account id', async() => {
    const token = capability({ credential_scope: { integration_id: 'github', account_id: 'team-a' } });
    const error = await rejection(build().authenticateHttpRequest(request(bearer(token)), TARGET));
    expect(error).toMatchObject({ statusCode: 403, code: 'credential_scope' });
  });

  it('rejects an unscoped capability and one narrowed to a single item or repository', async() => {
    const unscoped = capability({ credential_scope: undefined });
    const itemScoped = capability({ credential_scope: { integration_id: 'slack', account_id: 'team-a', item_id: 'item-1' } });
    const repoScoped = capability({ credential_scope: { integration_id: 'slack', account_id: 'team-a', repository: 'o/r' } });
    for (const token of [unscoped, itemScoped, repoScoped]) {
      const error = await rejection(build().authenticateHttpRequest(request(bearer(token)), TARGET));
      expect(error).toMatchObject({ statusCode: 403, code: 'credential_scope' });
    }
  });

  it('rejects a capability that lacks integration_proxy/request, a tampered one, and one signed by another installation', async() => {
    const wrongScope = capability({}, ['slack/*']);
    const foreign = issueCapabilityToken({
      sub: 's', agent_id: 'a', pod_id: 'p', scopes: ['integration_proxy/request'],
      credential_scope: { integration_id: 'slack', account_id: 'team-a' },
    } as never, deriveCapabilitySigningKey('another-installation-token-0123456789abcdef0123456789'));
    const valid = capability();
    const at = valid.length - 8; // mid-signature char: the final base64url char can carry unused padding bits
    const tampered = valid.slice(0, at) + (valid[at] === 'A' ? 'B' : 'A') + valid.slice(at + 1);

    expect((await rejection(build().authenticateHttpRequest(request(bearer(wrongScope)), TARGET))).statusCode).toBe(403);
    expect((await rejection(build().authenticateHttpRequest(request(bearer(foreign)), TARGET))).statusCode).toBe(401);
    expect((await rejection(build().authenticateHttpRequest(request(bearer(tampered)), TARGET))).statusCode).toBe(401);
  });

  it('rejects a capability without a verified agent and pod identity', async() => {
    const error = await rejection(build().authenticateHttpRequest(request(bearer(capability({ agent_id: undefined }))), TARGET));
    expect(error).toMatchObject({ statusCode: 403, code: 'invalid_caller_identity' });
  });

  it('rejects every non-session caller when no installation token is configured', async() => {
    const error = await rejection(build({}, null).authenticateHttpRequest(request(bearer(capability())), TARGET));
    expect(error.statusCode).toBe(401);
  });
});

// Story: The Sulla CLI on this machine can use the Vault proxy with the installation token, but a remote or agent-impersonating caller cannot reuse it
// Asked: 2026-12-21 · Source: Vault proxy/redaction epic #4355 brief (local_installation_cli: loopback only, no x-sulla-* identity headers)
// Catches: the installation token being accepted from a non-loopback peer or alongside forged agent identity headers
describe('integration proxy caller: local_installation_cli mode', () => {
  it('accepts the installation token from loopback with no agent identity, never minting one', async() => {
    for (const remoteAddress of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
      const caller = await build().authenticateHttpRequest(request(bearer(INSTALL_TOKEN), { remoteAddress }), TARGET);
      expect(caller.mode).toBe('local_installation_cli');
      expect(caller.executionContext).toBeUndefined();
      expect(caller.threadId).toBeUndefined();
    }
  });

  it('rejects the installation token from a non-loopback or unknown peer', async() => {
    for (const socket of [{ remoteAddress: '10.0.0.5' }, { remoteAddress: '192.168.1.20' }, { remoteAddress: undefined }, null]) {
      const req = socket === null ? { ...request(bearer(INSTALL_TOKEN)), socket: undefined } : request(bearer(INSTALL_TOKEN), socket);
      const error = await rejection(build().authenticateHttpRequest(req, TARGET));
      expect(error).toMatchObject({ statusCode: 403, code: 'local_cli_loopback_required' });
    }
  });

  it('rejects the installation token when any x-sulla-* identity header is present', async() => {
    for (const header of ['X-Sulla-Agent-Id', 'X-Sulla-Thread-Id', 'X-Sulla-Channel', 'X-Sulla-Pod-Id']) {
      const error = await rejection(build().authenticateHttpRequest(
        request({ ...bearer(INSTALL_TOKEN), [header]: 'forged' }),
        TARGET,
      ));
      expect(error).toMatchObject({ statusCode: 403, code: 'local_cli_identity_headers_forbidden' });
    }
  });

  it('still accepts a request id header and an empty session header from the CLI', async() => {
    const caller = await build().authenticateHttpRequest(
      request({ ...bearer(INSTALL_TOKEN), 'X-Sulla-Request-Id': 'req-1', 'X-Sulla-Tool-Session': '  ' }),
      TARGET,
    );
    expect(caller).toMatchObject({ mode: 'local_installation_cli', requestId: 'req-1' });
  });

  it('rejects a request with no bearer token at all', async() => {
    const error = await rejection(build().authenticateHttpRequest(request({}), TARGET));
    expect(error).toMatchObject({ statusCode: 401, code: 'missing_bearer' });
  });
});

// Story: A capability token can only open the generic proxy for ordinary integrations, never for Clerk, Twilio or sealed wallet/cloud slugs
// Asked: 2026-12-21 · Source: Vault proxy/redaction epic #4355 brief (slug policy at the bearer middleware)
// Catches: the bearer middleware letting a proxy capability through to a dedicated-route or sealed integration
describe('integration proxy bearer middleware', () => {
  it('lets a valid proxy capability through for a generic slug only', async() => {
    const auth = build();
    const token = capability();
    expect(await auth.authorizeMiddlewareCapability('/v1/proxy/team-a/slack', token)).toEqual({ matched: true, allowed: true });
    for (const slug of ['clerk', 'twilio', 'wallet', 'sulla-cloud']) {
      expect(await auth.authorizeMiddlewareCapability(`/v1/proxy/team-a/${ slug }`, token)).toEqual({ matched: true, allowed: false });
    }
    expect(await auth.authorizeMiddlewareCapability('/v1/proxy/team-a/slack', 'garbage')).toEqual({ matched: true, allowed: false });
  });

  it('does not claim unrelated routes', async() => {
    expect(await build().authorizeMiddlewareCapability('/v1/chat/completions', capability())).toEqual({ matched: false, allowed: false });
  });
});
