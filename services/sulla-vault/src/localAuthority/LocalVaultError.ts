// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** The local authority's typed failure: a stable code, the HTTP status, and an optional non-secret reason. */
export class LocalVaultError extends Error {
  private static readonly SAFE_GUARD_REASONS = Object.freeze([
    'response_uninspectable',
    'upstream_echoed_credential',
    'upstream_compressed',
    'upstream_charset_unsupported',
    'upstream_media_type_unsupported',
    'upstream_not_json',
  ]);
  private static readonly SAFE_TRANSPORT_REASONS = Object.freeze(['upstream_response_incomplete']);

  constructor(
    public readonly code: string,
    public readonly status: number,
    message: string,
    /** Non-secret diagnostic reason (e.g. `connect_ECONNREFUSED`) surfaced to broker callers. */
    public readonly reason?: string,
    /** Safe, operation-specific approval display data. Never contains credentials or request bodies. */
    public readonly approvalContext?: {
      selectedEnvironment: 'staging' | 'production';
      effectiveEnvironment: 'staging' | 'production';
      instanceId: string;
      method: string;
      path: string;
      query: string;
      options: Record<string, string | boolean>;
      requesterAgentId: string;
      jobId: string | null;
      threadId: string | null;
      action: string;
      changes: Record<string, string>;
    },
    public readonly retryAfterSeconds?: number,
    /** Stable validator/check identifier; never includes response or credential content. */
    public readonly checkName?: string,
    /** True only when the credential response guard rejected an uninspectable or echoed response. */
    public readonly guardRejection = false,
  ) {
    super(message);
    this.name = 'LocalVaultError';
  }

  static safeGuardReason(reason: unknown): reason is string {
    return typeof reason === 'string' && this.SAFE_GUARD_REASONS.includes(reason);
  }

  static safeTransportReason(reason: unknown): reason is string {
    return typeof reason === 'string' && (
      this.SAFE_TRANSPORT_REASONS.includes(reason) ||
      /^(?:dns|connect|tls|socket)_[A-Za-z0-9_.:-]{1,48}$/.test(reason)
    );
  }

  static asGuardRejection(error: unknown): Error {
    if (!(error instanceof LocalVaultError) || error.code !== 'invalid_upstream_response' || error.guardRejection) {
      return error instanceof Error ? error : new Error('Credential response inspection failed');
    }
    return new LocalVaultError(
      error.code, error.status, error.message, error.reason, error.approvalContext,
      error.retryAfterSeconds, error.checkName, true,
    );
  }
}
