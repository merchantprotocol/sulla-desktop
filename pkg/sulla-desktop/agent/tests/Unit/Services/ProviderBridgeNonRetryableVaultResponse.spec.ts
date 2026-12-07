// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ServerResponse } from 'node:http';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { VaultBrokerError } from '../../../../vault-broker/VaultBrokerError.js';
import { ProviderCliBridgeFailurePolicy, ProviderCliBridgeResponsePolicy } from '../../../../vault-broker/providerCliBridge.js';

afterEach(() => vi.restoreAllMocks());

describe('Provider CLI non-retryable Vault response failures', () => {
  it('returns a non-retryable Claude error when the Vault rejects an upstream response', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const failure = ProviderCliBridgeFailurePolicy.classifyProviderBridgeFailure(
      new VaultBrokerError('invalid_upstream_response', 'private-upstream-payload-marker', 502, 'response_uninspectable', false, undefined, true),
      'provider_request',
    );
    const writeHead = vi.fn();
    const end = vi.fn();
    const response = { headersSent: false, writeHead, end } as unknown as ServerResponse;

    expect(failure).toMatchObject({ status: 502, type: 'invalid_request_error', transient: false });
    ProviderCliBridgeResponsePolicy.sendError(response, failure.status, failure.type, { reason: failure.reason });

    expect(writeHead).toHaveBeenCalledWith(502, expect.objectContaining({ 'x-should-retry': 'false' }));
    const errorBody = String(end.mock.calls[0][0]);
    expect(errorBody).not.toContain('private-upstream-payload-marker');
    expect(JSON.parse(errorBody)).toMatchObject({
      type: 'error',
      error: { type: 'invalid_request_error', message: expect.stringMatching(/vault.*blocked.*safely/i) },
      retryable: false,
    });
  });

  it('does not echo an unallowlisted provider reason into bridge errors or logs', () => {
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const forgedReason = 'private-upstream-payload-marker';
    const failure = ProviderCliBridgeFailurePolicy.classifyProviderBridgeFailure(
      new VaultBrokerError('invalid_upstream_response', forgedReason, 502, forgedReason, false, undefined, true),
      'provider_request',
    );
    const writeHead = vi.fn();
    const end = vi.fn();
    const response = { headersSent: false, writeHead, end } as unknown as ServerResponse;

    expect(failure).toMatchObject({ status: 502, type: 'invalid_request_error', transient: false });
    expect(failure.reason).toBeUndefined();
    ProviderCliBridgeResponsePolicy.sendError(response, failure.status, failure.type, { reason: failure.reason });

    expect(String(end.mock.calls[0][0])).not.toContain(forgedReason);
    expect(String(warnings.mock.calls[0][0])).not.toContain(forgedReason);
  });
});
