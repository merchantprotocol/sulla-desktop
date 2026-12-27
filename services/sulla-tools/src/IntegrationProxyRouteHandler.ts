// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type express from 'express';

import {
  CapabilityTokenError,
  type CapabilityLifecycleLiveness,
  type CapabilityRevocationStore,
  type CapabilityTokenClaims,
} from '../../../packages/runtime-protocol/src/capabilityToken.js';
import {
  toolRequestRejectionStatus,
  type DesktopExecutor,
} from '../../../packages/runtime-protocol/src/desktopExecutor.js';
import type { ToolExecutionContext } from '../../../packages/runtime-protocol/src/executionContext.js';

export type ToolsProxySlugKind = 'generic' | 'clerk' | 'twilio' | 'sealed';

export interface ToolsProxyAuditMetadata {
  readonly requestId:  string;
  readonly subject:    string;
  readonly agentId:    string;
  readonly podId:      string;
  readonly method:     string;
  readonly slug:       string;
  readonly accountId:  string;
  /** Pathname only — query values and fragments are stripped. */
  readonly path:       string;
  readonly status:     number;
  readonly durationMs: number;
}

export interface ToolsProxyAuditRow {
  readonly requestId: string;
  readonly jti:       string;
  readonly subject:   string;
  readonly category:  string;
  readonly tool:      string;
  readonly target:    string;
  readonly status:    number;
}

export interface IntegrationProxyRouteHandlerPorts {
  readonly signingKey:         () => string | Buffer;
  readonly requestTimeoutMs:   () => number;
  readonly allowRemoteIssuers: () => boolean;
  readonly revocations:        CapabilityRevocationStore;
  /** Agent-container lifecycle allowlist; without it lifecycle-bound tokens are rejected. */
  readonly lifecycles?:        CapabilityLifecycleLiveness;
  readonly desktop:            DesktopExecutor;
  readonly verifyToken: (
    token: string | undefined,
    signingKey: string | Buffer,
    options: { category?: string; tool?: string; revocations?: CapabilityRevocationStore; lifecycles?: CapabilityLifecycleLiveness },
  ) => Promise<CapabilityTokenClaims>;
  readonly assertContainerCaller: (request: express.Request, ctx: ToolExecutionContext) => Promise<void>;
  readonly persistAudit:          (row: ToolsProxyAuditRow) => Promise<void>;
  readonly emitAuditMetadata?:    (entry: ToolsProxyAuditMetadata) => void;
  readonly now?:                  () => number;
}

export class ToolsProxyTargetError extends Error {
  constructor(
    public readonly statusCode: 400 | 403,
    public readonly code: 'invalid_proxy_target' | 'proxy_slug_sealed',
    message: string,
  ) {
    super(message);
    this.name = 'ToolsProxyTargetError';
  }
}

/**
 * Handles generic `/v1/proxy/:accountId/:slug` requests in `sulla-tools`:
 * - Single-decode slug canonicalization & accountId validation
 * - `clerk` pass-through signaling, `twilio` 501 `proxy_unavailable`, sealed slugs 403
 * - Exact `(accountId, canonicalSlug)` capability scope enforcement
 * - Container caller binding verification and Desktop executor forwarding
 * - Structural metadata-only auditing (never raw headers, query strings, or bodies)
 */
export class IntegrationProxyRouteHandler {
  private static readonly IDENTIFIER_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
  private static readonly CANONICAL_SLUG_PATTERN = /^[a-z0-9._-]{1,128}$/;
  private static readonly CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
  private static readonly DOUBLE_ENCODED_PERCENT_PATTERN = /%25/i;
  private static readonly PROXY_ROUTE_PATTERN = /^\/v1\/proxy\/([^/]+)\/([^/]+)$/;
  private static readonly VALID_METHOD_PATTERN = /^[A-Z]{1,16}$/;

  private static readonly SEALED_SLUGS: readonly string[] = Object.freeze([
    'crypto-wallet',
    'crypto_wallet',
    'wallet',
    'sulla-cloud',
    'sulla_cloud',
    's3-backup',
    's3_backup',
    'nas-backup',
    'nas_backup',
  ]);

  private static readonly REMOTE_ISSUERS: readonly string[] = Object.freeze([
    'sulla-server',
    'sulla-cloud',
  ]);

  private readonly sealedSlugs: ReadonlySet<string>;
  private readonly remoteIssuers: ReadonlySet<string>;
  private readonly emitAuditMetadata: (entry: ToolsProxyAuditMetadata) => void;
  private readonly now: () => number;

  constructor(private readonly ports: IntegrationProxyRouteHandlerPorts) {
    this.sealedSlugs = new Set(IntegrationProxyRouteHandler.SEALED_SLUGS);
    this.remoteIssuers = new Set(IntegrationProxyRouteHandler.REMOTE_ISSUERS);
    this.emitAuditMetadata = ports.emitAuditMetadata ?? (entry => {
      console.info(`[sulla-tools] integration_proxy_audit ${ JSON.stringify(entry) }`);
    });
    this.now = ports.now ?? Date.now;
  }

  /**
   * Canonicalize and classify the requested slug once.
   * Returns `'clerk'` so `index.ts` keeps Clerk on its dedicated path.
   */
  classifySlug(rawSlug: unknown, rawRequestPath?: string): { canonicalSlug: string; kind: ToolsProxySlugKind } {
    this.assertRawPathNotDoubleEncoded(rawRequestPath);
    const canonicalSlug = this.canonicalizeSlug(rawSlug);
    if (canonicalSlug === 'clerk') return { canonicalSlug, kind: 'clerk' };
    if (canonicalSlug === 'twilio') return { canonicalSlug, kind: 'twilio' };
    if (this.sealedSlugs.has(canonicalSlug)) return { canonicalSlug, kind: 'sealed' };
    return { canonicalSlug, kind: 'generic' };
  }

  /**
   * Handle non-Clerk `/v1/proxy/:accountId/:slug` calls.
   * Returns `true` once a response has been handled (or caller disconnected).
   */
  async handleNonClerk(
    request: express.Request,
    response: express.Response,
    requestId: string,
    callerGone: AbortController,
    classification: { canonicalSlug: string; kind: Exclude<ToolsProxySlugKind, 'clerk'> },
  ): Promise<void> {
    const startedAt = this.now();
    const { canonicalSlug, kind } = classification;

    if (kind === 'twilio') {
      response.status(501).json({
        success:    false,
        error:      { code: 'proxy_unavailable', message: 'Generic integration proxy is unavailable for Twilio; use sulla twilio/* tools.' },
        request_id: requestId,
      });
      return;
    }

    if (kind === 'sealed') {
      response.status(403).json({
        success:    false,
        error:      { code: 'proxy_slug_sealed', message: 'Integration is sealed and cannot be accessed through the generic proxy.' },
        request_id: requestId,
      });
      return;
    }

    let accountId: string;
    try {
      accountId = this.validateAccountId(request.params.accountId);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Proxy account identifier is invalid';
      response.status(400).json({
        success:    false,
        error:      { code: 'invalid_proxy_target', message },
        request_id: requestId,
      });
      return;
    }

    if (!request.body || typeof request.body !== 'object' || Array.isArray(request.body)) {
      response.status(400).json({
        success:    false,
        error:      { code: 'invalid_proxy_request', message: 'Proxy request must be a JSON object' },
        request_id: requestId,
      });
      return;
    }

    const bodyRecord = request.body as Record<string, unknown>;
    const method = this.extractAuditMethod(bodyRecord.method);
    const auditPath = this.extractAuditPathname(bodyRecord.path);

    const bearer = request.headers.authorization?.replace(/^Bearer\s+/i, '').trim();
    let ctx: ToolExecutionContext;
    try {
      const claims = await this.ports.verifyToken(bearer, this.ports.signingKey(), {
        category:    'integration_proxy',
        tool:        'request',
        revocations: this.ports.revocations,
        lifecycles:  this.ports.lifecycles,
      });
      const issuerAllowed =
        claims.iss === 'sulla-desktop'
        || (this.ports.allowRemoteIssuers() && this.remoteIssuers.has(claims.iss));
      if (!issuerAllowed || !claims.agent_id?.trim() || !claims.pod_id?.trim()) {
        throw new CapabilityTokenError('invalid', 'Proxy capability is missing its authenticated caller identity');
      }

      // Opus Must-Fix #4: Capability token scope MUST be bound to exact (accountId, canonicalSlug).
      const scope = claims.credential_scope;
      if (
        !scope
        || scope.integration_id !== canonicalSlug
        || scope.account_id !== accountId
        || scope.item_id !== undefined
        || scope.repository !== undefined
      ) {
        response.status(403).json({
          success:    false,
          error:      { code: 'credential_scope', message: 'Proxy capability token must be bound to the exact requested integration and account' },
          request_id: requestId,
        });
        return;
      }

      ctx = {
        ...claims,
        credential_scope: { integration_id: canonicalSlug, account_id: accountId },
        request_id:       requestId,
      };
      if (claims.iss === 'sulla-desktop') {
        await this.ports.assertContainerCaller(request, ctx);
      }
    } catch (error) {
      const auth = error instanceof CapabilityTokenError
        ? error
        : new CapabilityTokenError('invalid', 'Capability verification failed');
      response.status(auth.code === 'scope' ? 403 : 401).json({
        success:    false,
        error:      { code: auth.code, message: auth.message },
        request_id: requestId,
      });
      return;
    }

    let status = 200;
    try {
      if (callerGone.signal.aborted || response.destroyed) {
        status = 499;
        return;
      }

      const result = await this.ports.desktop.execute(
        ctx,
        'integration_proxy',
        'request',
        {
          accountId,
          slug:    canonicalSlug,
          request: request.body,
        },
        {
          deadlineMs: this.ports.requestTimeoutMs(),
          signal:     callerGone.signal,
        },
      );

      if (result.error?.code === 'caller_gone' && (callerGone.signal.aborted || response.destroyed || response.writableEnded)) {
        status = 499;
        return;
      }

      if (!result.success) {
        const details = result.error?.details && typeof result.error.details === 'object'
          ? result.error.details as Record<string, unknown>
          : {};
        const resultStatus = (result as typeof result & { status?: unknown }).status;
        status = typeof details.httpStatus === 'number' && Number.isInteger(details.httpStatus) && details.httpStatus >= 400 && details.httpStatus <= 599
          ? details.httpStatus
          : typeof resultStatus === 'number' && Number.isInteger(resultStatus) && resultStatus >= 400 && resultStatus <= 599
            ? resultStatus
            : toolRequestRejectionStatus(result.error?.code) ?? (result.error?.code === 'deadline_exceeded' ? 504 : 503);
        response.status(status).json({ ...result, request_id: requestId });
        return;
      }

      response.json({ ...result, request_id: requestId });
    } catch {
      status = 503;
      if (!response.writableEnded && !response.destroyed) {
        response.status(503).json({
          success:    false,
          error:      { code: 'desktop_unavailable', message: 'Desktop proxy dispatch is unavailable' },
          request_id: requestId,
        });
      }
    } finally {
      const durationMs = Math.max(0, this.now() - startedAt);
      this.emitAuditMetadata({
        requestId,
        subject:    ctx.sub,
        agentId:    ctx.agent_id ?? '',
        podId:      ctx.pod_id ?? '',
        method,
        slug:       canonicalSlug,
        accountId,
        path:       auditPath,
        status,
        durationMs,
      });
      await this.ports.persistAudit({
        requestId,
        jti:      ctx.jti,
        subject:  ctx.sub,
        category: 'integration_proxy',
        tool:     `${ canonicalSlug }/${ accountId }`,
        target:   'desktop-local',
        status,
      }).catch(error => console.error('[sulla-tools] integration proxy audit failed', error));
    }
  }

  private assertRawPathNotDoubleEncoded(rawPath: string | undefined): void {
    if (typeof rawPath !== 'string') return;
    const match = IntegrationProxyRouteHandler.PROXY_ROUTE_PATTERN.exec(rawPath);
    if (!match) return;
    if (
      IntegrationProxyRouteHandler.DOUBLE_ENCODED_PERCENT_PATTERN.test(match[1])
      || IntegrationProxyRouteHandler.DOUBLE_ENCODED_PERCENT_PATTERN.test(match[2])
    ) {
      throw new ToolsProxyTargetError(400, 'invalid_proxy_target', 'Proxy target must not be double-encoded');
    }
  }

  private canonicalizeSlug(rawSlug: unknown): string {
    if (typeof rawSlug !== 'string' || rawSlug.length === 0) {
      throw new ToolsProxyTargetError(400, 'invalid_proxy_target', 'Proxy integration slug is invalid');
    }
    if (IntegrationProxyRouteHandler.CONTROL_CHAR_PATTERN.test(rawSlug)) {
      throw new ToolsProxyTargetError(400, 'invalid_proxy_target', 'Proxy integration slug contains control characters');
    }
    if (IntegrationProxyRouteHandler.DOUBLE_ENCODED_PERCENT_PATTERN.test(rawSlug)) {
      throw new ToolsProxyTargetError(400, 'invalid_proxy_target', 'Proxy integration slug must not be double-encoded');
    }

    let decoded: string;
    try {
      decoded = decodeURIComponent(rawSlug);
    } catch {
      throw new ToolsProxyTargetError(400, 'invalid_proxy_target', 'Proxy integration slug has malformed percent-encoding');
    }

    if (
      decoded.includes('/')
      || decoded.includes('\\')
      || decoded.includes('%')
      || IntegrationProxyRouteHandler.CONTROL_CHAR_PATTERN.test(decoded)
    ) {
      throw new ToolsProxyTargetError(400, 'invalid_proxy_target', 'Proxy integration slug contains disallowed characters');
    }

    const canonical = decoded.trim().toLowerCase();
    if (
      canonical === '.'
      || canonical === '..'
      || !IntegrationProxyRouteHandler.CANONICAL_SLUG_PATTERN.test(canonical)
    ) {
      throw new ToolsProxyTargetError(400, 'invalid_proxy_target', 'Proxy integration slug is invalid');
    }
    return canonical;
  }

  private validateAccountId(rawAccountId: unknown): string {
    if (
      typeof rawAccountId !== 'string'
      || rawAccountId.length === 0
      || rawAccountId.includes('/')
      || rawAccountId.includes('\\')
      || rawAccountId.includes('%')
      || rawAccountId === '.'
      || rawAccountId === '..'
      || IntegrationProxyRouteHandler.CONTROL_CHAR_PATTERN.test(rawAccountId)
      || !IntegrationProxyRouteHandler.IDENTIFIER_PATTERN.test(rawAccountId)
    ) {
      throw new ToolsProxyTargetError(400, 'invalid_proxy_target', 'Proxy account identifier is invalid');
    }
    return rawAccountId;
  }

  private extractAuditMethod(rawMethod: unknown): string {
    if (typeof rawMethod !== 'string') return 'GET';
    const upper = rawMethod.trim().toUpperCase();
    return IntegrationProxyRouteHandler.VALID_METHOD_PATTERN.test(upper) ? upper : 'INVALID';
  }

  private extractAuditPathname(rawPath: unknown): string {
    if (typeof rawPath !== 'string' || !rawPath.trim()) return '';
    const queryIndex = rawPath.indexOf('?');
    const withoutQuery = queryIndex === -1 ? rawPath : rawPath.slice(0, queryIndex);
    const hashIndex = withoutQuery.indexOf('#');
    return hashIndex === -1 ? withoutQuery : withoutQuery.slice(0, hashIndex);
  }
}
