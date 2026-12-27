// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'node:crypto';

import { GraphRegistry } from '@pkg/agent/services/GraphRegistry';
import { launcherCapabilityLiveSet } from '@pkg/agent/services/LauncherCapabilityLiveSet';
import { scopeToolExecutionContextToAccount } from '@pkg/agent/tools/credentialScope';
import type { ToolExecutionContext } from '@pkg/agent/tools/executionContext';
import {
  CapabilityTokenError,
  deriveCapabilitySigningKey,
  scopeAllows,
  verifyCapabilityToken,
  type CapabilityLifecycleLiveness,
  type CapabilityTokenClaims,
} from '@pkg/runtime/capabilityToken';

import type { ToolSession } from './mcpToolSessions';
import { IntegrationProxySlugPolicy, type ValidatedIntegrationProxyTarget } from './IntegrationProxySlugPolicy';

export type IntegrationProxyCallerMode =
  | 'agent_session'
  | 'agent_capability'
  | 'local_installation_cli';

export type IntegrationProxyCallerKind =
  | IntegrationProxyCallerMode
  | 'desktop_executor'
  | 'relay';

export interface IntegrationProxyHttpRequest {
  readonly path?:    string;
  readonly headers:  Record<string, string | string[] | undefined>;
  readonly socket?:  { readonly remoteAddress?: string | undefined };
  header?(name: string): string | undefined;
}

export interface AuthenticatedIntegrationProxyCaller {
  readonly mode:              IntegrationProxyCallerMode;
  readonly callerKind:        IntegrationProxyCallerKind;
  readonly requestId:         string;
  /** Present for agent callers; strictly undefined for `local_installation_cli` (never mint synthetic agent_id claims). */
  readonly executionContext?: ToolExecutionContext;
  readonly threadId?:         string;
  readonly wsChannel:         string;
  readonly session?:          ToolSession;
}

export interface IntegrationProxyMiddlewareDecision {
  readonly matched: boolean;
  readonly allowed: boolean;
}

export interface IntegrationProxySessionStore {
  getToolSession(token: string): ToolSession | null;
}

export interface IntegrationProxyCallerAuthenticatorPorts {
  readonly sessions:          IntegrationProxySessionStore;
  readonly installationToken: () => string | null;
  readonly slugPolicy?:       IntegrationProxySlugPolicy;
  readonly scopeToAccount?:   (ctx: ToolExecutionContext, integrationId: string, accountId: string) => Promise<ToolExecutionContext>;
  readonly resolveGraphChannel?: (threadId: string) => string | undefined;
  readonly now?:              () => number;
  /** Agent-container lifecycle liveness for the default verifier (Desktop's in-process set). */
  readonly lifecycles?:       CapabilityLifecycleLiveness;
  readonly verifyCapability?: (
    token: string | undefined,
    signingKey: string | Buffer,
    options: { category?: string; tool?: string },
  ) => Promise<CapabilityTokenClaims>;
}

export class IntegrationProxyAuthError extends Error {
  constructor(
    public readonly statusCode: 401 | 403,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'IntegrationProxyAuthError';
  }
}

/**
 * Authenticates generic integration proxy callers across 3 explicit HTTP modes
 * (`agent_session`, `agent_capability`, `local_installation_cli`) with zero silent
 * fallback between them, plus verified forwarded/relayed execution contexts.
 */
export class IntegrationProxyCallerAuthenticator {
  private static readonly EXECUTION_IDENTITY_FIELDS = Object.freeze([
    'sub', 'org_id', 'agent_id', 'pod_id', 'thread_id', 'job_id', 'device_id',
  ] as const);

  private static readonly STRICT_LOOPBACK_ADDRESSES: readonly string[] = Object.freeze([
    '127.0.0.1',
    '::1',
    '::ffff:127.0.0.1',
  ]);

  private readonly slugPolicy: IntegrationProxySlugPolicy;
  private readonly scopeToAccount: (ctx: ToolExecutionContext, integrationId: string, accountId: string) => Promise<ToolExecutionContext>;
  private readonly resolveGraphChannel: (threadId: string) => string | undefined;
  private readonly now: () => number;
  private readonly verifyCapability: (
    token: string | undefined,
    signingKey: string | Buffer,
    options: { category?: string; tool?: string },
  ) => Promise<CapabilityTokenClaims>;
  private readonly loopbackAddresses: ReadonlySet<string>;

  constructor(private readonly ports: IntegrationProxyCallerAuthenticatorPorts) {
    this.slugPolicy = ports.slugPolicy ?? new IntegrationProxySlugPolicy();
    this.scopeToAccount = ports.scopeToAccount ?? scopeToolExecutionContextToAccount;
    this.resolveGraphChannel = ports.resolveGraphChannel ?? (threadId => {
      const metadata = GraphRegistry.get(threadId)?.state?.metadata as { wsChannel?: unknown } | undefined;
      return typeof metadata?.wsChannel === 'string' && metadata.wsChannel.trim()
        ? metadata.wsChannel.trim()
        : undefined;
    });
    this.now = ports.now ?? Date.now;
    const lifecycles = ports.lifecycles ?? launcherCapabilityLiveSet;
    this.verifyCapability = ports.verifyCapability ?? ((token, key, options) => verifyCapabilityToken(token, key, { ...options, lifecycles }));
    this.loopbackAddresses = new Set(IntegrationProxyCallerAuthenticator.STRICT_LOOPBACK_ADDRESSES);
  }

  /**
   * Bearer middleware check for `/v1/proxy/:accountId/:slug`.
   * Allows verified `integration_proxy/request` capability tokens ONLY when
   * `canonicalSlug` is generic (never `clerk`, `twilio`, or sealed/reserved slugs).
   */
  async authorizeMiddlewareCapability(requestPath: string, token: string | undefined): Promise<IntegrationProxyMiddlewareDecision> {
    if (!IntegrationProxySlugPolicy.PROXY_ROUTE_PATTERN.test(requestPath)) {
      return { matched: false, allowed: false };
    }
    const apiToken = this.ports.installationToken();
    if (!token || !apiToken) {
      return { matched: true, allowed: false };
    }
    try {
      const parsed = this.slugPolicy.parseProxyRoutePath(requestPath);
      if (!parsed || parsed.kind !== 'generic') {
        return { matched: true, allowed: false };
      }
      await this.verifyCapability(token, deriveCapabilitySigningKey(apiToken), {
        category: 'integration_proxy',
        tool:     'request',
      });
      return { matched: true, allowed: true };
    } catch {
      return { matched: true, allowed: false };
    }
  }

  /**
   * Authenticate an HTTP `/v1/proxy/:accountId/:slug` caller into one of 3 explicit modes
   * (`agent_session`, `agent_capability`, `local_installation_cli`) with zero silent fallback.
   */
  async authenticateHttpRequest(
    req: IntegrationProxyHttpRequest,
    target: ValidatedIntegrationProxyTarget,
  ): Promise<AuthenticatedIntegrationProxyCaller> {
    const requestId = this.extractRequestId(req);
    const sessionHeaderToken = this.extractToolSessionHeader(req);
    const bearer = this.extractBearer(req);
    const matchesInstallation = Boolean(bearer && this.matchesInstallationToken(bearer));

    // Mode 1A: Explicit X-Sulla-Tool-Session header -> LOCKED into agent_session (zero fallback).
    if (sessionHeaderToken !== undefined) {
      return this.authenticateAgentSession(sessionHeaderToken, bearer, matchesInstallation, requestId, target);
    }

    // Mode 1B: Bearer-as-tool-session lookup (preserving toolSessionPolicy.ts:35).
    if (bearer && !matchesInstallation) {
      const bearerSession = this.ports.sessions.getToolSession(bearer);
      if (bearerSession) {
        return this.authenticateBearerToolSession(bearerSession, requestId, target);
      }
    }

    if (!bearer) {
      throw new IntegrationProxyAuthError(401, 'missing_bearer', 'Generic integration proxy requires an authenticated bearer token');
    }

    // Mode 3: local_installation_cli -> strictly requires all 4 invariants (zero fallback).
    if (matchesInstallation) {
      return this.authenticateLocalInstallationCli(req, requestId);
    }

    // Mode 2: agent_capability -> verified integration_proxy/request capability bound to exact (accountId, slug).
    return this.authenticateAgentCapability(bearer, requestId, target);
  }

  /**
   * Authenticate a forwarded caller context from `/internal/desktop-executor/integration_proxy/request`
   * or `relayToolTunnel.ts`. Enforces exact `(accountId, canonicalSlug)` scope binding and derives
   * `on_server` strictly from verified transport/issuer identity.
   */
  async authenticateForwardedContext(
    rawCallerContext: unknown,
    target: ValidatedIntegrationProxyTarget,
    options: {
      readonly callerKind:         'desktop_executor' | 'relay';
      readonly transportOnServer?: boolean;
      readonly fallbackRequestId?: string;
    },
  ): Promise<AuthenticatedIntegrationProxyCaller> {
    if (!rawCallerContext || typeof rawCallerContext !== 'object' || Array.isArray(rawCallerContext)) {
      throw new IntegrationProxyAuthError(403, 'credential_scope', 'Proxy dispatch requires a verified caller context');
    }
    const caller = rawCallerContext as ToolExecutionContext;
    if (
      typeof caller.agent_id !== 'string' || !caller.agent_id.trim()
      || typeof caller.pod_id !== 'string' || !caller.pod_id.trim()
      || !Array.isArray(caller.scopes)
      || !scopeAllows(caller.scopes, 'integration_proxy', 'request')
    ) {
      throw new IntegrationProxyAuthError(403, 'credential_scope', 'Proxy dispatch requires a verified caller authorized for integration_proxy/request');
    }

    this.assertExactCredentialScope(caller.credential_scope, target);

    // Derive `on_server` strictly from verified transport / issuer identity — NEVER
    // trust or copy an unsigned `on_server` field from the request payload.
    const verifiedIssuerRemote = typeof caller.iss === 'string' && caller.iss.trim().length > 0 && caller.iss !== 'sulla-desktop';
    const verifiedOnServer = options.transportOnServer === true ? true : verifiedIssuerRemote;

    const requestId = (typeof caller.request_id === 'string' && caller.request_id.trim())
      || options.fallbackRequestId
      || crypto.randomUUID();

    const sanitizedContext: ToolExecutionContext = {
      ...caller,
      request_id: requestId,
      on_server:  verifiedOnServer,
    };

    const scopedContext = await this.narrowAccountScope(sanitizedContext, target);
    const threadId = typeof scopedContext.thread_id === 'string' && scopedContext.thread_id.trim()
      ? scopedContext.thread_id.trim()
      : undefined;
    const wsChannel = (threadId ? this.resolveGraphChannel(threadId) : undefined) ?? 'sulla-desktop';

    return {
      mode:             'agent_capability',
      callerKind:       options.callerKind,
      requestId,
      executionContext: scopedContext,
      threadId,
      wsChannel,
    };
  }

  private async authenticateAgentSession(
    sessionToken: string,
    bearer: string | undefined,
    matchesInstallation: boolean,
    requestId: string,
    target: ValidatedIntegrationProxyTarget,
  ): Promise<AuthenticatedIntegrationProxyCaller> {
    const session = this.ports.sessions.getToolSession(sessionToken);

    if (!bearer) {
      throw new IntegrationProxyAuthError(401, 'missing_bearer', 'Generic integration proxy requires an authenticated bearer token');
    }

    if (this.isHostLocalSession(session)) {
      if (!matchesInstallation && !this.timingSafeEqual(bearer, sessionToken)) {
        throw new IntegrationProxyAuthError(401, 'invalid_session_binding', 'Host-local tool sessions require the installation token or the session token');
      }
      return this.hostLocalSessionCaller(session!, requestId);
    }

    const sessionContext = this.requireLiveSessionContext(session);

    let effectiveContext: ToolExecutionContext;
    if (matchesInstallation || this.timingSafeEqual(bearer, sessionToken)) {
      effectiveContext = { ...sessionContext, request_id: requestId };
    } else {
      const apiToken = this.ports.installationToken();
      if (!apiToken) {
        throw new IntegrationProxyAuthError(401, 'invalid_capability', 'Generic integration proxy requires an authenticated caller capability');
      }
      const claims = await this.verifyProxyCapabilityToken(bearer, apiToken);
      if (
        claims.iss !== 'sulla-desktop'
        || (claims.tool_session_generation !== undefined && claims.tool_session_generation !== sessionContext.jti)
      ) {
        throw new IntegrationProxyAuthError(403, 'invalid_session_binding', 'Proxy capability is not bound to this live tool session');
      }
      const bearerContext: ToolExecutionContext = { ...claims, request_id: requestId };
      this.assertSameExecutionIdentity(sessionContext, bearerContext);
      if (sessionContext.credential_scope !== undefined) {
        this.assertExactCredentialScope(sessionContext.credential_scope, target);
      }
      if (claims.credential_scope !== undefined) {
        this.assertExactCredentialScope(claims.credential_scope, target);
      }
      effectiveContext = bearerContext;
    }

    if (effectiveContext.credential_scope !== undefined) {
      this.assertExactCredentialScope(effectiveContext.credential_scope, target);
    }

    const scopedContext = await this.narrowAccountScope(effectiveContext, target);
    const threadId = this.resolveSessionThreadId(session!, scopedContext);
    const wsChannel = this.resolveSessionWsChannel(session!, threadId);

    return {
      mode:             'agent_session',
      callerKind:       'agent_session',
      requestId,
      executionContext: scopedContext,
      threadId,
      wsChannel,
      session:          session!,
    };
  }

  private async authenticateBearerToolSession(
    session: ToolSession,
    requestId: string,
    target: ValidatedIntegrationProxyTarget,
  ): Promise<AuthenticatedIntegrationProxyCaller> {
    if (this.isHostLocalSession(session)) {
      return this.hostLocalSessionCaller(session, requestId);
    }
    const sessionContext = this.requireLiveSessionContext(session);
    if (sessionContext.credential_scope !== undefined) {
      this.assertExactCredentialScope(sessionContext.credential_scope, target);
    }
    const scopedContext = await this.narrowAccountScope({ ...sessionContext, request_id: requestId }, target);
    const threadId = this.resolveSessionThreadId(session, scopedContext);
    const wsChannel = this.resolveSessionWsChannel(session, threadId);

    return {
      mode:             'agent_session',
      callerKind:       'agent_session',
      requestId,
      executionContext: scopedContext,
      threadId,
      wsChannel,
      session,
    };
  }

  private async authenticateAgentCapability(
    bearer: string,
    requestId: string,
    target: ValidatedIntegrationProxyTarget,
  ): Promise<AuthenticatedIntegrationProxyCaller> {
    const apiToken = this.ports.installationToken();
    if (!apiToken) {
      throw new IntegrationProxyAuthError(401, 'invalid_capability', 'Generic integration proxy requires an authenticated caller capability');
    }
    const claims = await this.verifyProxyCapabilityToken(bearer, apiToken);
    if (
      claims.iss !== 'sulla-desktop'
      || typeof claims.agent_id !== 'string' || !claims.agent_id.trim()
      || typeof claims.pod_id !== 'string' || !claims.pod_id.trim()
    ) {
      throw new IntegrationProxyAuthError(403, 'invalid_caller_identity', 'Proxy capability is missing verified caller identity');
    }

    // Opus Must-Fix #4: Capability tokens MUST be bound to the exact requested (accountId, canonicalSlug).
    this.assertExactCredentialScope(claims.credential_scope, target);

    const scopedContext = await this.narrowAccountScope({ ...claims, request_id: requestId }, target);
    const threadId = typeof scopedContext.thread_id === 'string' && scopedContext.thread_id.trim()
      ? scopedContext.thread_id.trim()
      : undefined;
    const wsChannel = (threadId ? this.resolveGraphChannel(threadId) : undefined) ?? 'sulla-desktop';

    return {
      mode:             'agent_capability',
      callerKind:       'agent_capability',
      requestId,
      executionContext: scopedContext,
      threadId,
      wsChannel,
    };
  }

  private authenticateLocalInstallationCli(
    req: IntegrationProxyHttpRequest,
    requestId: string,
  ): AuthenticatedIntegrationProxyCaller {
    // Condition 3: Reject if ANY agent identity header (or any x-sulla-* identity header) is present.
    for (const [rawKey, rawValue] of Object.entries(req.headers ?? {})) {
      if (rawValue === undefined) continue;
      const lowerKey = rawKey.toLowerCase();
      if (!lowerKey.startsWith('x-sulla-')) continue;
      if (lowerKey === 'x-sulla-request-id') continue;
      if (lowerKey === 'x-sulla-tool-session') {
        const values = Array.isArray(rawValue) ? rawValue : [rawValue];
        if (values.every(value => value.trim().length === 0)) continue;
      }
      throw new IntegrationProxyAuthError(
        403,
        'local_cli_identity_headers_forbidden',
        'Local installation CLI proxy calls cannot include agent identity headers',
      );
    }

    // Condition 4: Socket remoteAddress must be strictly loopback.
    const remoteAddress = typeof req.socket?.remoteAddress === 'string' ? req.socket.remoteAddress.trim() : '';
    if (!this.loopbackAddresses.has(remoteAddress)) {
      throw new IntegrationProxyAuthError(
        403,
        'local_cli_loopback_required',
        'Local installation CLI proxy calls are permitted only from loopback',
      );
    }

    return {
      mode:       'local_installation_cli',
      callerKind: 'local_installation_cli',
      requestId,
      wsChannel:  'sulla-desktop',
    };
  }

  /**
   * A live desktop-root (`clerk === 'local'`) session with no container binding: host graphs whose
   * Codex/Claude Code runs outside an agent container. Same authority ClerkToolSessionResolver honours.
   * Container (`ordinary`) sessions never take this path and stay on the strict context check.
   */
  private isHostLocalSession(session: ToolSession | null): boolean {
    return Boolean(
      session
      && session.clerk === 'local'
      && !session.executionContext
      && session.expiresAt > this.now(),
    );
  }

  /**
   * Host-local session caller: no executionContext, so the broker issues the local default identity
   * (never a synthetic agent_id). Ask-first routing comes from the session's own graph metadata.
   */
  private hostLocalSessionCaller(session: ToolSession, requestId: string): AuthenticatedIntegrationProxyCaller {
    const metadata = session.state?.metadata as { threadId?: unknown } | undefined;
    const threadId = typeof metadata?.threadId === 'string' && metadata.threadId.trim()
      ? metadata.threadId.trim()
      : undefined;
    return {
      mode:       'agent_session',
      callerKind: 'agent_session',
      requestId,
      threadId,
      wsChannel:  this.resolveSessionWsChannel(session, threadId),
      session,
    };
  }

  private requireLiveSessionContext(session: ToolSession | null): ToolExecutionContext {
    const now = this.now();
    const sessionContext = session?.executionContext;
    if (
      !session
      || !sessionContext
      || session.expiresAt <= now
      || !Number.isFinite(sessionContext.exp)
      || sessionContext.exp * 1_000 <= now
    ) {
      throw new IntegrationProxyAuthError(401, 'expired_tool_session', 'Generic integration proxy requires a live authenticated tool session');
    }
    if (!Array.isArray(sessionContext.scopes) || !scopeAllows(sessionContext.scopes, 'integration_proxy', 'request')) {
      throw new IntegrationProxyAuthError(403, 'scope', 'This tool session is not authorized for generic integration proxy calls');
    }
    if (
      typeof sessionContext.agent_id !== 'string' || !sessionContext.agent_id.trim()
      || typeof sessionContext.pod_id !== 'string' || !sessionContext.pod_id.trim()
    ) {
      throw new IntegrationProxyAuthError(403, 'invalid_caller_identity', 'Tool session is missing verified agent identity');
    }
    return sessionContext;
  }

  private async verifyProxyCapabilityToken(token: string, apiToken: string): Promise<CapabilityTokenClaims> {
    try {
      return await this.verifyCapability(token, deriveCapabilitySigningKey(apiToken), {
        category: 'integration_proxy',
        tool:     'request',
      });
    } catch (error) {
      if (error instanceof CapabilityTokenError) {
        throw new IntegrationProxyAuthError(error.code === 'scope' ? 403 : 401, error.code, error.message);
      }
      throw new IntegrationProxyAuthError(401, 'invalid', 'Capability verification failed');
    }
  }

  private assertExactCredentialScope(
    scope: ToolExecutionContext['credential_scope'],
    target: ValidatedIntegrationProxyTarget,
  ): void {
    if (
      !scope
      || scope.integration_id !== target.slug
      || scope.account_id !== target.accountId
      || scope.item_id !== undefined
      || scope.repository !== undefined
    ) {
      throw new IntegrationProxyAuthError(
        403,
        'credential_scope',
        'Proxy target is outside the authenticated caller credential scope',
      );
    }
  }

  private assertSameExecutionIdentity(left: ToolExecutionContext, right: ToolExecutionContext): void {
    for (const field of IntegrationProxyCallerAuthenticator.EXECUTION_IDENTITY_FIELDS) {
      if (left[field] !== right[field]) {
        throw new IntegrationProxyAuthError(403, 'identity_mismatch', 'Tool session identity does not match bearer capability');
      }
    }
    const leftScope = left.credential_scope;
    const rightScope = right.credential_scope;
    if (leftScope && rightScope && (
      leftScope.integration_id !== rightScope.integration_id
      || leftScope.account_id !== rightScope.account_id
      || leftScope.item_id !== rightScope.item_id
      || (leftScope.repository !== undefined && rightScope.repository !== undefined && leftScope.repository !== rightScope.repository)
    )) {
      throw new IntegrationProxyAuthError(403, 'identity_mismatch', 'Tool session credential scope does not match bearer capability');
    }
  }

  private async narrowAccountScope(
    ctx: ToolExecutionContext,
    target: ValidatedIntegrationProxyTarget,
  ): Promise<ToolExecutionContext> {
    try {
      return await this.scopeToAccount(ctx, target.slug, target.accountId);
    } catch (error) {
      throw new IntegrationProxyAuthError(
        403,
        'credential_scope',
        error instanceof Error ? error.message : 'Proxy target is outside the authenticated caller credential scope',
      );
    }
  }

  private resolveSessionThreadId(session: ToolSession, ctx: ToolExecutionContext): string | undefined {
    if (typeof ctx.thread_id === 'string' && ctx.thread_id.trim()) {
      return ctx.thread_id.trim();
    }
    const metadata = session.state?.metadata as { threadId?: unknown } | undefined;
    return typeof metadata?.threadId === 'string' && metadata.threadId.trim()
      ? metadata.threadId.trim()
      : undefined;
  }

  private resolveSessionWsChannel(session: ToolSession, threadId: string | undefined): string {
    const metadata = session.state?.metadata as { wsChannel?: unknown } | undefined;
    if (typeof metadata?.wsChannel === 'string' && metadata.wsChannel.trim()) {
      return metadata.wsChannel.trim();
    }
    if (threadId) {
      const fromGraph = this.resolveGraphChannel(threadId);
      if (fromGraph) return fromGraph;
    }
    return 'sulla-desktop';
  }

  private extractToolSessionHeader(req: IntegrationProxyHttpRequest): string | undefined {
    const raw = req.headers?.['x-sulla-tool-session'] ?? req.header?.('X-Sulla-Tool-Session');
    if (Array.isArray(raw)) {
      const nonEmpty = raw.map(item => item.trim()).filter(Boolean);
      if (nonEmpty.length > 1) {
        throw new IntegrationProxyAuthError(401, 'invalid_tool_session', 'Duplicate X-Sulla-Tool-Session headers are not allowed');
      }
      return nonEmpty[0];
    }
    if (typeof raw !== 'string') return undefined;
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }

  private extractBearer(req: IntegrationProxyHttpRequest): string | undefined {
    const raw = req.headers?.authorization ?? req.header?.('Authorization');
    if (typeof raw !== 'string') return undefined;
    const match = /^Bearer\s+(.+)$/i.exec(raw.trim());
    const token = match?.[1]?.trim();
    return token && token.length > 0 ? token : undefined;
  }

  private extractRequestId(req: IntegrationProxyHttpRequest): string {
    const first = this.readSingleHeader(req, 'x-request-id') ?? this.readSingleHeader(req, 'x-sulla-request-id');
    return first || crypto.randomUUID();
  }

  private readSingleHeader(req: IntegrationProxyHttpRequest, lowerName: string): string | undefined {
    const raw = req.headers?.[lowerName] ?? req.header?.(lowerName);
    if (typeof raw === 'string' && raw.trim()) return raw.trim();
    return undefined;
  }

  private matchesInstallationToken(candidate: string): boolean {
    const expected = this.ports.installationToken();
    return Boolean(expected && this.timingSafeEqual(candidate, expected));
  }

  private timingSafeEqual(left: string, right: string): boolean {
    const leftBuf = Buffer.from(left, 'utf8');
    const rightBuf = Buffer.from(right, 'utf8');
    if (leftBuf.length === 0 || leftBuf.length !== rightBuf.length) return false;
    return crypto.timingSafeEqual(leftBuf, rightBuf);
  }
}
