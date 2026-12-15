// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Thrown inside the managed model-credential load when the decrypted account
 * cannot be served from the cache (endpoint not bound to the target, wrong
 * integration, or a requested field is missing). The managed fill rejects, so
 * nothing is cached, and the broker retries the request on the legacy path,
 * which produces the exact legacy result or error. Carries no secret data.
 */
export class ModelCredentialNotCacheable extends Error {
  constructor(readonly reason: 'endpoint_unbound' | 'integration_mismatch' | 'field_missing') {
    super('Model credential is not cacheable for this route');
    this.name = 'ModelCredentialNotCacheable';
  }
}
