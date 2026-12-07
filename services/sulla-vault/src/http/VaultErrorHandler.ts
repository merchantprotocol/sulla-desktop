// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { NextFunction, Request, Response } from 'express';
import type express from 'express';

import { isTransientDbError, warnDatabaseUnavailable } from '../db.js';
import { LocalVaultError } from '../localAuthority.js';
import { UPSTREAM_RETRY_AFTER_SECONDS, describeUpstreamError, isUpstreamNetworkError, upstreamFailurePhase, upstreamFailureReason } from '../upstreamEgress.js';
import { VaultHttpError } from './VaultRequestInput.js';
import type { VaultCallInstrumentation } from '../observability/VaultCallInstrumentation.js';

const SAFE_CAPACITY_REASONS = Object.freeze(['memory_budget']);
const SAFE_NON_GUARD_REASONS = Object.freeze(['upstream_not_json']);

/**
 * The vault's last middleware: maps vault, request, unique-violation, database and upstream
 * errors to their HTTP status and JSON body; anything else is a logged 500.
 */
export class VaultErrorHandler {
  constructor(private readonly calls?: VaultCallInstrumentation) {}

  register(app: express.Express): void {
    app.use((error: unknown, request: Request, response: Response, _next: NextFunction) => {
      const timeline = this.calls?.timelineFor(request);
      if (response.headersSent || response.destroyed) {
        if (!response.writableEnded && !response.destroyed) response.destroy();
        return;
      }
      if (error instanceof LocalVaultError) {
        timeline?.fail(error);
        // Egress failures and memory-budget refusals are transient. Only an
        // interrupted response body shares invalid_upstream_response with guards.
        const guardRejection = error.code === 'invalid_upstream_response' && error.guardRejection;
        const interruptedResponse = error.code === 'invalid_upstream_response' && !guardRejection &&
          error.reason === 'upstream_response_incomplete';
        const retryable = interruptedResponse || error.code === 'upstream_failed' || error.code === 'upstream_timeout' ||
          (error.code === 'VAULT_BUSY' && error.status === 503);
        const trustedLocalReason = LocalVaultError.safeTransportReason(error.reason) ||
          (error.code === 'VAULT_BUSY' && error.status === 503 && SAFE_CAPACITY_REASONS.includes(error.reason ?? '')) ||
          (error.code === 'invalid_upstream_response' && SAFE_NON_GUARD_REASONS.includes(error.reason ?? ''));
        const responseReason = guardRejection
          ? LocalVaultError.safeGuardReason(error.reason) ? error.reason : undefined
          : trustedLocalReason ? error.reason : undefined;
        if (request.path.startsWith('/v1/broker/')) {
          response.setHeader('X-Sulla-Vault-Error', error.code);
          if (guardRejection) response.setHeader('X-Should-Retry', 'false');
          else if (retryable) response.setHeader('X-Should-Retry', 'true');
          if (error.status === 400 || error.status === 413) response.setHeader('Connection', 'close');
          if (responseReason) response.setHeader('X-Sulla-Vault-Error-Reason', responseReason);
          if (retryable && error.status !== 499) response.setHeader('Retry-After', String(error.retryAfterSeconds ?? UPSTREAM_RETRY_AFTER_SECONDS));
        }
        response.status(error.status).json({
          error: error.code,
          ...(guardRejection ? { type: 'invalid_request_error' } : {}),
          message: error.code === 'approval_required'
            ? 'Owner approval is required'
            : guardRejection
              ? 'The Vault blocked this provider response because it could not inspect it safely; it will not be retried.'
              : error.message,
          ...(error.code === 'approval_required' ? { operationId: error.message } : {}),
          ...(error.code === 'approval_required' && error.approvalContext ? { approvalContext: error.approvalContext } : {}),
          ...(responseReason ? { reason: responseReason } : {}),
          ...(guardRejection ? { retryable: false } : {}),
          ...(retryable && error.status !== 499 ? { retryable: true } : {}),
        });
        return;
      }
      if (error instanceof VaultHttpError) {
        timeline?.fail(error);
        response.status(error.status).json({ error: error.message });
        return;
      }
      if (typeof error === 'object' && error !== null && 'type' in error &&
          ['entity.parse.failed', 'entity.too.large', 'request.size.invalid'].includes(String(error.type))) {
        const tooLarge = error.type === 'entity.too.large';
        const status = tooLarge ? 413 : 400;
        const code = tooLarge ? 'request_too_large' : 'invalid_request_body';
        timeline?.fail(new LocalVaultError(code, status, tooLarge ? 'Request body is too large' : 'Request body is malformed'));
        if (request.path.startsWith('/v1/broker/')) {
          response.setHeader('X-Sulla-Vault-Error', code);
          response.setHeader('Connection', 'close');
        }
        response.status(status).json({ error: code, code });
        return;
      }
      if (typeof error === 'object' && error && 'code' in error && error.code === '23505') {
        timeline?.fail({ status: 409 });
        response.status(409).json({ error: 'already_exists' });
        return;
      }
      if (isTransientDbError(error)) {
        timeline?.fail({ status: 503 });
        warnDatabaseUnavailable(error, timeline?.callId);
        response.setHeader('Retry-After', '5');
        response.status(503).json({ error: 'database_unavailable' });
        return;
      }
      if (isUpstreamNetworkError(error)) {
        // An outbound fetch (provider, Sulla Cloud) failed; Postgres is fine. Report it as the egress failure it is.
        const detail = describeUpstreamError(error);
        const reason = upstreamFailureReason(upstreamFailurePhase(detail.code, false), detail.code);
        timeline?.setStatus(502);
        timeline?.setEndReason('upstream_error');
        if (timeline) console.warn(`[VaultCallError] ${ JSON.stringify({ callId: timeline.callId, status: 502 }) }`);
        else console.warn(`sulla-vault: upstream request failed (${ reason })`);
        response.setHeader('Retry-After', String(UPSTREAM_RETRY_AFTER_SECONDS));
        response.status(502).json({ error: 'upstream_failed', message: 'Upstream request failed', reason, retryable: true });
        return;
      }
      timeline?.fail(error);
      if (timeline) console.error(`[VaultCallError] ${ JSON.stringify({ callId: timeline.callId, status: 500 }) }`);
      else console.error(error);
      response.status(500).json({ error: 'internal_error' });
    });
  }
}
